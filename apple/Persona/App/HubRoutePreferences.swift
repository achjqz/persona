import Foundation
import os

extension HubRoute {
    enum Transport: String, Hashable, Sendable, CaseIterable {
        case wifi, cellular, wired, other
    }

    /// Bounded persistence of the last-connected route URL per `(group, transport)` so cold starts probe the last
    /// working address first instead of starting from an unreachable candidate. Purely an ordering hint: every dial
    /// still verifies the candidate against the current registry and `/api/v1/health`.
    nonisolated final class PreferenceStore: @unchecked Sendable {
        static let shared = PreferenceStore()
        static let storageKey = "hub.route.preferred.v1"
        private static let maxGroups = 32

        private let defaults: UserDefaults
        private let key: String
        private let lock = OSAllocatedUnfairLock(initialState: ())

        init(defaults: UserDefaults = .standard, key: String = storageKey) {
            self.defaults = defaults
            self.key = key
        }

        func load(group: String) -> [Transport: String] {
            lock.withLock {
                guard let all = readAll()[group] else { return [:] }
                var out: [Transport: String] = [:]
                for (rawTransport, urlKey) in all {
                    if let transport = Transport(rawValue: rawTransport), !urlKey.isEmpty {
                        out[transport] = urlKey
                    }
                }
                return out
            }
        }

        func save(_ urlKey: String?, group: String, transport: Transport) {
            lock.withLock {
                var all = readAll()
                var perTransport = all[group] ?? [:]
                let next = urlKey?.isEmpty == false ? urlKey : nil
                guard perTransport[transport.rawValue] != next else { return }
                perTransport[transport.rawValue] = next
                if perTransport.isEmpty {
                    all.removeValue(forKey: group)
                } else {
                    all[group] = perTransport
                    if all.count > Self.maxGroups {
                        for drop in all.keys.sorted().prefix(all.count - Self.maxGroups) where drop != group {
                            all.removeValue(forKey: drop)
                        }
                    }
                }
                if let data = try? JSONEncoder().encode(all) {
                    defaults.set(data, forKey: key)
                }
            }
        }

        private func readAll() -> [String: [String: String]] {
            guard let data = defaults.data(forKey: key),
                  let decoded = try? JSONDecoder().decode([String: [String: String]].self, from: data) else { return [:] }
            return decoded
        }
    }

    /// Verified RTT hints belong to one hub link; only the last-connected URL per transport is persisted as a cold-start
    /// ordering hint when backed by a `PreferenceStore`.
    struct Preferences {
        private struct Sample {
            var rtt: Duration
            var measured: ContinuousClock.Instant
            var deferredUntil: ContinuousClock.Instant?
        }

        private struct History {
            var samples: [String: Sample] = [:]
            var preferred: String?
        }

        private enum Reason: Equatable { case faster, activeFailed }

        private struct Challenge: Equatable {
            var active: Candidate
            var alternative: Candidate
            var transport: Transport
            var reason: Reason
        }

        private var histories: [Transport: History] = [:]
        private var previous: Challenge?
        private let persistedGroup: String?
        private let store: PreferenceStore?

        init(group: String? = nil, store: PreferenceStore? = nil) {
            self.persistedGroup = group
            self.store = store
            if let group, let store {
                for (transport, urlKey) in store.load(group: group) {
                    histories[transport] = History(preferred: urlKey)
                }
            }
        }

        func order(_ candidates: [Candidate], on transport: Transport) -> [Candidate] {
            guard candidates.count > 1, !HubRoute.usesManualOrder(candidates), let history = histories[transport] else {
                return candidates
            }
            let now = ContinuousClock.now
            let indexed = candidates.enumerated().map { index, candidate -> (index: Int, candidate: Candidate, preferred: Bool, rtt: Duration?) in
                let key = HubRoute.key(candidate.url)
                let sample = history.samples[key]
                let freshRTT = sample.flatMap { now - $0.measured < .seconds(1800) ? $0.rtt : nil }
                let deferred = sample?.deferredUntil.map { now < $0 } ?? false
                let isPreferred = key == history.preferred && !deferred
                return (index, candidate, isPreferred, freshRTT)
            }
            return indexed.sorted { a, b in
                if a.preferred != b.preferred { return a.preferred }
                switch (a.rtt, b.rtt) {
                case (let aRTT?, let bRTT?):
                    if aRTT != bRTT { return aRTT < bRTT }
                    return a.index < b.index
                case (.some, .none):
                    return true
                case (.none, .some):
                    return false
                case (.none, .none):
                    return a.index < b.index
                }
            }.map(\.candidate)
        }

        func isDeferred(_ candidate: Candidate, on transport: Transport) -> Bool {
            guard let until = histories[transport]?.samples[HubRoute.key(candidate.url)]?.deferredUntil else { return false }
            return ContinuousClock.now < until
        }

        mutating func socketResult(_ candidate: Candidate, outcome: HubOutcome, on transport: Transport) {
            guard outcome != .unknown else { return }
            let key = HubRoute.key(candidate.url)
            if outcome == .answers {
                var history = histories[transport] ?? History()
                history.samples[key]?.deferredUntil = nil
                history.preferred = key
                histories[transport] = history
                persist(preferred: key, on: transport)
            } else {
                guard histories[transport]?.samples[key] != nil || histories[transport]?.preferred == key else { return }
                histories[transport]?.samples[key]?.deferredUntil = ContinuousClock.now.advanced(by: .seconds(900))
                if histories[transport]?.preferred == key {
                    histories[transport]?.preferred = nil
                    persist(preferred: nil, on: transport)
                }
            }
        }

        mutating func record(_ tried: [Tried], winner: Candidate?, on transport: Transport) {
            let now = ContinuousClock.now
            var history = histories[transport] ?? History()
            history.samples = history.samples.filter { now - $0.value.measured < .seconds(1800) }
            for attempt in tried where attempt.outcome == .answers {
                guard let rtt = attempt.rtt else { continue }
                let key = HubRoute.key(attempt.candidate.url)
                let old = history.samples[key]
                let average = old.map { ($0.rtt + rtt) / 2 } ?? rtt
                history.samples[key] = Sample(rtt: average, measured: now, deferredUntil: old?.deferredUntil)
            }
            if let winner, tried.contains(where: { $0.candidate == winner && $0.outcome == .answers && $0.rtt != nil }) {
                let winnerKey = HubRoute.key(winner.url)
                history.preferred = winnerKey
                persist(preferred: winnerKey, on: transport)
            }
            let overflow = history.samples.count - 32
            if overflow > 0 {
                for (key, _) in history.samples.sorted(by: { $0.value.measured < $1.value.measured }).prefix(overflow) {
                    history.samples[key] = nil
                }
            }
            histories[transport] = history
        }

        private func persist(preferred: String?, on transport: Transport) {
            guard let persistedGroup, let store else { return }
            store.save(preferred, group: persistedGroup, transport: transport)
        }

        mutating func resetRecheck() { previous = nil }

        mutating func challenger(_ tried: [Tried], active: Candidate, on transport: Transport) -> Candidate? {
            record(tried, winner: nil, on: transport)
            let last = previous
            previous = nil
            guard let current = tried.first(where: { $0.candidate == active }), current.outcome != .unknown,
                  let history = histories[transport] else { return nil }
            let reason: Reason = current.outcome == .answers ? .faster : .activeFailed
            let activeAverage = history.samples[HubRoute.key(active.url)]?.rtt
            var best: (candidate: Candidate, average: Duration)?
            for sample in tried where sample.candidate != active && sample.outcome == .answers {
                guard !isDeferred(sample.candidate, on: transport), let rtt = sample.rtt,
                      let average = history.samples[HubRoute.key(sample.candidate.url)]?.rtt else { continue }
                if reason == .faster {
                    guard let currentRTT = current.rtt, let activeAverage,
                          Self.faster(rtt, than: currentRTT), Self.faster(average, than: activeAverage) else { continue }
                }
                if best.map({ average < $0.average }) ?? true { best = (sample.candidate, average) }
            }
            guard let best else { return nil }
            let next = Challenge(active: active, alternative: best.candidate, transport: transport, reason: reason)
            previous = next
            return next == last ? best.candidate : nil
        }

        private static func faster(_ alternative: Duration, than active: Duration) -> Bool {
            let gain = active - alternative
            return gain >= .milliseconds(50) && gain >= active / 4
        }
    }
}

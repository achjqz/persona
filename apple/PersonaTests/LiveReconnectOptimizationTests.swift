import Foundation
import Network
import os
import Testing
import UIKit
@testable import Persona
import PersonaWire

/// Verifies the reconnect and stability improvements:
/// 1. Each WebSocket attempt gets its own ephemeral `URLSession` (invalidated on close/replace) and starts `receive`
///    only after `didOpenWithProtocol`, while still reporting pre-open handshake failures once.
/// 2. `probe(replaceAfter:)` replaces a silently stalled socket promptly instead of waiting for `deadAfter`, while
///    keeping responsive sockets alive.
/// 3. `HubRoute.PreferenceStore` persists the last-connected route per `(group, transport)` across cold starts while
///    still honoring manual order and ignoring offline/removed endpoints.
/// 4. `BackgroundSuspendController` keeps sockets alive across brief app switches and guarantees `suspendLinks()` on
///    grace expiry, OS task expiration, or denied background task.
@MainActor
@Suite(.timeLimit(.minutes(1)))
struct LiveReconnectOptimizationTests {
    private let first = HubRoute.Candidate(config: ServerConfig(url: URL(string: "https://primary.invalid")!, token: "t"), center: true)
    private let second = HubRoute.Candidate(config: ServerConfig(url: URL(string: "https://backup.invalid")!, token: "t"), address: 1)

    @Test func eachSocketAttemptCreatesADistinctEphemeralSession() throws {
        let live = LiveConnection()
        var sessions: [URLSession] = []
        live.onSocketSessionCreatedForTests = { sessions.append($0) }
        defer { live.disconnect() }

        let config = ServerConfig(url: URL(string: "http://127.0.0.1:9")!, token: "t")
        live.connect(config)
        #expect(sessions.count == 1)
        #expect(sessions[0].configuration.urlCache == nil)
        #expect(sessions[0].configuration.httpCookieStorage != URLSessionConfiguration.default.httpCookieStorage)

        live.reconnectNow()
        #expect(sessions.count == 2)
        #expect(sessions[0] !== sessions[1])
    }

    @Test func handshakeFailureBeforeOpenStillReportsOnceAndSchedulesReconnect() async throws {
        let live = LiveConnection()
        var attempts: [(ServerConfig, HubOutcome)] = []
        live.onAttempt = { cfg, outcome, _ in attempts.append((cfg, outcome)) }
        defer { live.disconnect() }

        // Port 9 (discard) refuses connection immediately on loopback: `didOpenWithProtocol` never fires, so
        // `didCompleteWithError` must surface the failure exactly once.
        let config = ServerConfig(url: URL(string: "http://127.0.0.1:9")!, token: "t")
        live.connect(config)
        try await waitUntil {
            if case .failed = live.state { return true }
            return false
        }
        #expect(attempts.count == 1)
        #expect(live.nextTry != nil)
    }

    @Test func fastProbeReplacesSilentSocketAndKeepsResponsiveSocket() async throws {
        let server = try LoopbackWebSocketServer()
        defer { server.stop() }

        let live = LiveConnection()
        defer { live.disconnect() }
        let config = ServerConfig(url: URL(string: "http://127.0.0.1:\(server.port)")!, token: "t")
        live.connect(config)
        try await waitUntil { live.state == .connected }

        let initialGen = live.generation
        // Responsive server replies with pong: fast probe keeps the connection intact.
        server.answerPings = true
        live.probe(replaceAfter: .milliseconds(250))
        try await Task.sleep(for: .milliseconds(350))
        #expect(live.generation == initialGen)
        #expect(live.state == .connected)

        // Blackholed server drops pings without closing TCP: fast probe replaces the socket promptly.
        server.answerPings = false
        live.probe(replaceAfter: .milliseconds(200))
        try await waitUntil { live.generation > initialGen && live.state == .connected }
        #expect(live.generation == initialGen + 1)
    }

    @Test func persistedPreferredRouteLeadsColdStartOrderPerTransport() throws {
        let suiteName = "LiveReconnectOptimizationTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = HubRoute.PreferenceStore(defaults: defaults, key: "test.preferred")
        var warm = HubRoute.Preferences(group: "g1", store: store)
        warm.socketResult(second, outcome: .answers, on: .cellular)

        // Simulate cold start with a brand-new Preferences instance backed by the same store.
        let cold = HubRoute.Preferences(group: "g1", store: store)
        #expect(cold.order([first, second], on: .cellular) == [second, first])
        #expect(cold.order([first, second], on: .wifi) == [first, second])

        // Manual ordering still takes priority over persisted hints.
        var manualFirst = first
        manualFirst.manualOrder = true
        #expect(cold.order([manualFirst, second], on: .cellular) == [manualFirst, second])

        // Failure clears the persisted preference so subsequent launches do not retry a broken route first.
        var afterFailure = cold
        afterFailure.socketResult(second, outcome: .unreachable, on: .cellular)
        let reloaded = HubRoute.Preferences(group: "g1", store: store)
        #expect(reloaded.order([first, second], on: .cellular) == [first, second])
    }

    @Test func backgroundSuspendGraceKeepsLinksAliveOnQuickReturnAndSuspendsOnExpiry() async throws {
        var suspends = 0
        var ended: [UIBackgroundTaskIdentifier] = []
        var expireHandler: (@MainActor () -> Void)?
        var nextID = 10

        let controller = BackgroundSuspendController(
            grace: .milliseconds(250),
            beginTask: { onExpire in
                expireHandler = onExpire
                nextID += 1
                return UIBackgroundTaskIdentifier(rawValue: nextID)
            },
            endTask: { ended.append($0) }
        )

        // Quick return within grace: never suspends, becameActive() reports false.
        controller.enteredBackground { suspends += 1 }
        try await Task.sleep(for: .milliseconds(50))
        #expect(!controller.becameActive())
        #expect(suspends == 0)
        #expect(ended.count == 1)

        // Staying past grace: suspends once and becameActive() reports true.
        controller.enteredBackground { suspends += 1 }
        try await waitUntil { suspends == 1 }
        #expect(controller.becameActive())
        #expect(ended.count == 2)

        // OS expiration fires before grace timer: suspends immediately once.
        controller.enteredBackground { suspends += 1 }
        expireHandler?()
        #expect(suspends == 2)
        #expect(controller.becameActive())
        #expect(ended.count == 3)

        // Refused background task (.invalid): suspends synchronously.
        let immediate = BackgroundSuspendController(
            grace: .seconds(10),
            beginTask: { _ in .invalid },
            endTask: { _ in }
        )
        immediate.enteredBackground { suspends += 1 }
        #expect(suspends == 3)
        #expect(immediate.becameActive())
    }

    private func waitUntil(_ condition: @escaping @MainActor () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while !condition(), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(condition())
    }
}

/// Minimal loopback WebSocket server (`NWListener`) that replies with a valid `hello` frame and optionally drops pings
/// to exercise half-open socket replacement deterministically without external processes.
private nonisolated final class LoopbackWebSocketServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "test.loopback.ws")
    private let state = OSAllocatedUnfairLock(initialState: (answerPings: true, connections: [NWConnection]()))
    private(set) var port: UInt16 = 0

    var answerPings: Bool {
        get { state.withLock { $0.answerPings } }
        set { state.withLock { $0.answerPings = newValue } }
    }

    init() throws {
        let wsOptions = NWProtocolWebSocket.Options()
        wsOptions.autoReplyPing = false
        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)
        listener = try NWListener(using: params, on: .any)

        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { newState in
            if case .ready = newState { ready.signal() }
        }
        listener.newConnectionHandler = { [weak self] conn in
            self?.accept(conn)
        }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 5) == .success, let bound = listener.port?.rawValue else {
            listener.cancel()
            throw URLError(.cannotOpenFile)
        }
        self.port = bound
    }

    func stop() {
        listener.cancel()
        let conns = state.withLock { s -> [NWConnection] in
            let list = s.connections
            s.connections.removeAll()
            return list
        }
        for c in conns { c.cancel() }
    }

    private func accept(_ conn: NWConnection) {
        state.withLock { $0.connections.append(conn) }
        conn.stateUpdateHandler = { [weak self] newState in
            if case .ready = newState {
                self?.sendHello(on: conn)
                self?.readLoop(on: conn)
            }
        }
        conn.start(queue: queue)
    }

    private func sendHello(on conn: NWConnection) {
        let payload = Data(#"{"type":"hello","hub_id":"test-hub","hub_name":"Test","features":[],"event_stream":"s1","event_seq":1,"resumed":false}"#.utf8)
        let meta = NWProtocolWebSocket.Metadata(opcode: .text)
        let context = NWConnection.ContentContext(identifier: "hello", metadata: [meta])
        conn.send(content: payload, contentContext: context, isComplete: true, completion: .idempotent)
    }

    private func readLoop(on conn: NWConnection) {
        conn.receiveMessage { [weak self] data, context, _, error in
            guard let self, error == nil else { return }
            if let wsMeta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata,
               wsMeta.opcode == .ping {
                if self.answerPings {
                    let pongMeta = NWProtocolWebSocket.Metadata(opcode: .pong)
                    let pongContext = NWConnection.ContentContext(identifier: "pong", metadata: [pongMeta])
                    conn.send(content: data ?? Data(), contentContext: pongContext, isComplete: true, completion: .idempotent)
                }
            }
            self.readLoop(on: conn)
        }
    }
}

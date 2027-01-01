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

    @Test func persistedPreferredRouteLeadsColdStartOrderPerTransport() async throws {
        let folder = FileManager.default.temporaryDirectory
            .appending(path: "LiveReconnectOptimizationTests-\(UUID().uuidString)", directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: folder) }

        let store = HubRoute.PreferenceStore(cacheName: "test-preferred", folder: folder)
        await store.waitUntilLoaded()
        var warm = HubRoute.Preferences(group: "g1", store: store)
        warm.socketResult(second, outcome: .answers, on: .cellular)
        await CacheWrites.drain()

        // Simulate cold start with a brand-new PreferenceStore reading from the same StateCache folder off-main.
        let coldStore = HubRoute.PreferenceStore(cacheName: "test-preferred", folder: folder)
        let cold = HubRoute.Preferences(group: "g1", store: coldStore)
        await cold.warmPersistedHints()
        #expect(cold.order([first, second], on: .cellular) == [second, first])
        #expect(cold.order([first, second], on: .wifi) == [first, second])

        // Manual ordering still takes priority over persisted hints.
        var manualFirst = first
        manualFirst.manualOrder = true
        #expect(cold.order([manualFirst, second], on: .cellular) == [manualFirst, second])

        // Failure clears the persisted preference even before any runtime RTT sample exists for that transport.
        var afterFailure = cold
        afterFailure.socketResult(second, outcome: .unreachable, on: .cellular)
        #expect(afterFailure.order([first, second], on: .cellular) == [first, second])
        await CacheWrites.drain()

        let reloadedStore = HubRoute.PreferenceStore(cacheName: "test-preferred", folder: folder)
        let reloaded = HubRoute.Preferences(group: "g1", store: reloadedStore)
        await reloaded.warmPersistedHints()
        #expect(reloaded.order([first, second], on: .cellular) == [first, second])
    }

    @Test func backgroundSuspendGraceKeepsLinksAliveOnQuickReturnAndSuspendsOnExpiry() async throws {
        var events: [String] = []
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
            endTask: {
                ended.append($0)
                events.append("end:\($0.rawValue)")
            }
        )

        // Quick return within grace: never suspends, becameActive() reports false.
        controller.enteredBackground {
            suspends += 1
            events.append("suspend:\(suspends)")
        }
        try await Task.sleep(for: .milliseconds(50))
        #expect(!controller.becameActive())
        #expect(suspends == 0)
        #expect(ended.count == 1)

        // Staying past grace: suspends once before ending the background task, and becameActive() reports true.
        events.removeAll()
        controller.enteredBackground {
            suspends += 1
            events.append("suspend:\(suspends)")
        }
        try await waitUntil { suspends == 1 }
        #expect(events == ["suspend:1", "end:12"])
        #expect(controller.becameActive())
        #expect(ended.count == 2)

        // OS expiration fires before grace timer: suspends synchronously before ending the background task.
        events.removeAll()
        controller.enteredBackground {
            suspends += 1
            events.append("suspend:\(suspends)")
        }
        expireHandler?()
        #expect(suspends == 2)
        #expect(events == ["suspend:2", "end:13"])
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

    @Test func backgroundWakeLeaseSuspensionTriggersFullResumeAndClearsBookkeeping() async throws {
        let stateFolder = FileManager.default.temporaryDirectory
            .appending(path: "LiveReconnectOptimizationTests-wake-\(UUID().uuidString)", directoryHint: .isDirectory)
        let suiteName = "LiveReconnectOptimizationTests.wake.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer {
            try? FileManager.default.removeItem(at: stateFolder)
            defaults.removePersistentDomain(forName: suiteName)
        }

        let hub = PairedHub(
            id: "wake-hub",
            config: ServerConfig(url: URL(string: "https://wake-hub.invalid")!, token: "t"),
            group: "",
            hubID: "wake-hub"
        )
        let model = AppModel(
            stateFolder: stateFolder,
            readHubRegistry: { .registry(HubRegistry()) },
            hubSelectionDefaults: defaults
        )
        model.saveRegistryForTests = { _ in }
        model.linkHooksForTests = (transport: { _ in Data() }, socket: { SyncSocket() })
        model.registry = HubRegistry(hubs: [hub])
        model.hubGroup = ""
        model.buildLinks()
        let link = try #require(model.hub)

        let controller = BackgroundSuspendController(
            grace: .seconds(10),
            beginTask: { _ in UIBackgroundTaskIdentifier(rawValue: 99) },
            endTask: { _ in }
        )
        // Enter background (grace timer pending, controller has not suspended yet).
        controller.enteredBackground { [model] in model.suspendLinks() }
        #expect(!controller.didSuspendLinks)

        // A background wake lease finishes while still in background and suspends links directly.
        let wakeLease = model.beginBackgroundWake(group: "")
        model.endBackgroundWake(wakeLease, isBackground: { true })
        #expect(model.areLinksSuspended)
        #expect(model.linksSuspendedAt != nil)
        #expect(link.live.suspended)

        // Returning to foreground before grace expiry still detects link suspension via `areLinksSuspended`
        // (and even a direct `resumeLinksQuick()` delegates to `resumeLinks()` and requests a refresh).
        let wasSuspended = controller.becameActive() || model.areLinksSuspended
        #expect(wasSuspended)
        #expect(!model.resumeLinksQuick())
        #expect(model.linksSuspendedAt == nil)
        #expect(!model.areLinksSuspended)
        #expect(!link.live.suspended)
    }

    @Test func refreshTranslationSwitchesReconcilesDisabledToEnabledWithoutFullRefresh() async throws {
        let stateFolder = FileManager.default.temporaryDirectory
            .appending(path: "LiveReconnectOptimizationTests-tr-\(UUID().uuidString)", directoryHint: .isDirectory)
        let suiteName = "LiveReconnectOptimizationTests.tr.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        let group = "tr-reconcile-\(UUID().uuidString)"
        defer {
            TranslationSwitch.shared.note(group, off: false)
            try? FileManager.default.removeItem(at: stateFolder)
            defaults.removePersistentDomain(forName: suiteName)
        }

        let hub = PairedHub(
            id: "tr-hub",
            config: ServerConfig(url: URL(string: "https://tr-hub.invalid")!, token: "t"),
            group: group,
            hubID: "tr-hub"
        )
        let model = AppModel(
            stateFolder: stateFolder,
            readHubRegistry: { .registry(HubRegistry()) },
            hubSelectionDefaults: defaults
        )
        model.saveRegistryForTests = { _ in }
        model.linkHooksForTests = (
            transport: { req in
                if req.path == "/api/v1/model-config/purposes/translate" {
                    return Data(#"{"purpose":{"id":"translate","name":"Translate","group":"core","kind":"api","override":{},"effective":{},"revision":1,"disabled":false},"providers":[]}"#.utf8)
                }
                return Data()
            },
            socket: { SyncSocket() }
        )
        model.registry = HubRegistry(hubs: [hub])
        model.hubGroup = group
        model.buildLinks()

        // Previously disabled on this device; owner re-enabled translation on another device during a brief switch.
        TranslationSwitch.shared.note(group, off: true)
        #expect(TranslationSwitch.shared.isOff(group))

        model.refreshTranslationSwitches()
        try await waitUntil { !TranslationSwitch.shared.isOff(group) }
        #expect(!TranslationSwitch.shared.isOff(group))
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

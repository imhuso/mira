import Foundation

public enum MiraConnectionPhase: Sendable, Equatable {
    case unpaired
    case connecting
    case connected
    case reconnecting(attempt: Int)
    case revoked(reason: String)
}

public enum MiraRpcClientError: Error, LocalizedError, Equatable {
    case notConnected
    case pairingFailed(String)
    case unauthorized
    case rpcError(JsonRpcErrorObject)
    case invalidResponse
    case timeout(method: String)

    public var errorDescription: String? {
        switch self {
        case .notConnected:
            return "Not connected to Mira Core."
        case .pairingFailed(let msg):
            return msg
        case .unauthorized:
            return "Device token was revoked or rejected (401)."
        case .rpcError(let obj):
            return obj.message
        case .invalidResponse:
            return "Received malformed JSON-RPC response."
        case .timeout(let method):
            return "Request \"\(method)\" timed out."
        }
    }
}

public actor MiraRpcClient {
    public static func computeBackoffNanoseconds(attempt: Int) -> UInt64 {
        let clamped = max(0, min(attempt, 6))
        let baseSeconds = min(15.0, 0.5 * pow(2.0, Double(clamped)))
        return UInt64(baseSeconds * 1_000_000_000)
    }

    public static func isRevokedDisconnect(closeCode: URLSessionWebSocketTask.CloseCode?, httpStatus: Int?) -> Bool {
        if httpStatus == 401 {
            return true
        }
        if let closeCode, closeCode.rawValue == 4001 {
            return true
        }
        return false
    }

    private let session: URLSession
    private var profile: PairedCoreProfile?
    private var webSocketTask: URLSessionWebSocketTask?
    private var receiveLoopTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?
    private var nextRequestId: Int = 1
    private var pendingCalls: [Int: CheckedContinuation<Data, Error>] = [:]
    private var pendingTimeoutTasks: [Int: Task<Void, Never>] = [:]
    private var manualStop = false
    private var reconnectAttempt = 0

    private var onPhaseChange: (@Sendable (MiraConnectionPhase) -> Void)?
    private var onEvent: (@Sendable (UiEventEnvelope) -> Void)?

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public func setCallbacks(
        onPhaseChange: @escaping @Sendable (MiraConnectionPhase) -> Void,
        onEvent: @escaping @Sendable (UiEventEnvelope) -> Void
    ) {
        self.onPhaseChange = onPhaseChange
        self.onEvent = onEvent
    }

    /// Exchanges a scanned `mira-pair://` URI for a long-lived device bearer token via `POST /pair`.
    public static func pairWithCore(
        parsedUri: ParsedPairUri,
        deviceName: String,
        platform: DevicePlatform = .ios,
        pushToken: String? = nil,
        apnsEnv: ApnsEnvironment? = nil,
        urlSession: URLSession = .shared
    ) async throws -> DevicePairCompleteResult {
        guard let baseURL = parsedUri.httpBaseURL else {
            throw MiraRpcClientError.pairingFailed("Invalid pairing host URL")
        }
        let pairURL = baseURL.appendingPathComponent("pair")
        var req = URLRequest(url: pairURL)
        req.httpMethod = "POST"
        req.timeoutInterval = 12
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")

        var body: [String: String] = [
            "code": parsedUri.code,
            "name": deviceName,
            "platform": platform.rawValue,
        ]
        if let pushToken, !pushToken.isEmpty {
            body["pushToken"] = pushToken
        }
        if let apnsEnv {
            body["apnsEnv"] = apnsEnv.rawValue
        }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, response) = try await urlSession.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let msg = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
                ?? "Pairing failed (HTTP \(status))"
            throw MiraRpcClientError.pairingFailed(msg)
        }
        let completed = try JSONDecoder().decode(DevicePairCompleteResult.self, from: data)
        guard completed.fingerprint.lowercased() == parsedUri.fingerprint.lowercased() else {
            throw MiraRpcClientError.pairingFailed("Core fingerprint mismatch")
        }
        return completed
    }

    /// Executes a one-shot background JSON-RPC command (used by lock-screen push notification actions).
    public static func performOneShotCommand(
        profile: PairedCoreProfile,
        method: String,
        params: [String: JSONValue],
        urlSession: URLSession = .shared
    ) async throws {
        var req = URLRequest(url: profile.wsURL)
        req.timeoutInterval = 10
        req.setValue("Bearer \(profile.token)", forHTTPHeaderField: "Authorization")

        let task = urlSession.webSocketTask(with: req)
        task.resume()
        defer {
            task.cancel(with: .normalClosure, reason: nil)
        }

        let envelope = JsonRpcRequestEnvelope(id: 1, method: method, params: params)
        let payload = String(decoding: try JSONEncoder().encode(envelope), as: UTF8.self)
        try await task.send(.string(payload))

        let message = try await task.receive()
        let rawData: Data
        switch message {
        case .string(let text): rawData = Data(text.utf8)
        case .data(let d): rawData = d
        @unknown default: throw MiraRpcClientError.invalidResponse
        }

        if let errCheck = try? JSONDecoder().decode(ErrorOnlyEnvelope.self, from: rawData),
           let err = errCheck.error {
            throw MiraRpcClientError.rpcError(err)
        }
    }

    public func connect(profile: PairedCoreProfile) {
        self.profile = profile
        self.manualStop = false
        self.reconnectAttempt = 0
        reconnectTask?.cancel()
        openSocket(isReconnect: false)
    }

    public func reconnectNow() {
        guard profile != nil, !manualStop else { return }
        reconnectAttempt = 0
        reconnectTask?.cancel()
        openSocket(isReconnect: true)
    }

    public func disconnect() {
        manualStop = true
        reconnectTask?.cancel()
        pingTask?.cancel()
        receiveLoopTask?.cancel()
        let active = webSocketTask
        webSocketTask = nil
        active?.cancel(with: .normalClosure, reason: nil)
        failAllPending(with: MiraRpcClientError.notConnected)
    }

    public func call<Result: Decodable>(
        method: String,
        params: [String: JSONValue]? = nil,
        timeoutSeconds: Double = 30
    ) async throws -> Result {
        guard let ws = webSocketTask else {
            throw MiraRpcClientError.notConnected
        }
        let id = nextRequestId
        nextRequestId += 1

        let req = JsonRpcRequestEnvelope(id: id, method: method, params: params)
        let encoded = String(decoding: try JSONEncoder().encode(req), as: UTF8.self)

        let rawResponseData: Data = try await withCheckedThrowingContinuation { continuation in
            pendingCalls[id] = continuation

            Task { [weak self] in
                do {
                    try await ws.send(.string(encoded))
                } catch {
                    if let cont = await self?.removePending(id: id) {
                        cont.resume(throwing: error)
                    }
                }
            }

            pendingTimeoutTasks[id] = Task { [weak self] in
                let nanos = UInt64(max(1.0, timeoutSeconds) * 1_000_000_000)
                do {
                    try await Task.sleep(nanoseconds: nanos)
                } catch {
                    return
                }
                guard !Task.isCancelled, let self else { return }
                if let cont = await self.removePending(id: id) {
                    cont.resume(throwing: MiraRpcClientError.timeout(method: method))
                }
            }
        }

        let decoder = JSONDecoder()
        let resultEnvelope = try decoder.decode(ResultEnvelope<Result>.self, from: rawResponseData)
        if let rpcErr = resultEnvelope.error {
            throw MiraRpcClientError.rpcError(rpcErr)
        }
        guard let value = resultEnvelope.result else {
            throw MiraRpcClientError.invalidResponse
        }
        return value
    }

    public func callVoid(
        method: String,
        params: [String: JSONValue]? = nil,
        timeoutSeconds: Double = 30
    ) async throws {
        let _: JSONValue = try await call(method: method, params: params, timeoutSeconds: timeoutSeconds)
    }

    private func removePending(id: Int) -> CheckedContinuation<Data, Error>? {
        pendingTimeoutTasks.removeValue(forKey: id)?.cancel()
        return pendingCalls.removeValue(forKey: id)
    }

    private func failAllPending(with error: Error) {
        let timeouts = pendingTimeoutTasks.values
        pendingTimeoutTasks.removeAll()
        for timeoutTask in timeouts {
            timeoutTask.cancel()
        }
        let all = pendingCalls.values
        pendingCalls.removeAll()
        for cont in all {
            cont.resume(throwing: error)
        }
    }

    private func openSocket(isReconnect: Bool) {
        guard let profile else { return }
        pingTask?.cancel()
        receiveLoopTask?.cancel()
        webSocketTask?.cancel(with: .goingAway, reason: nil)

        onPhaseChange?(isReconnect ? .reconnecting(attempt: max(1, reconnectAttempt)) : .connecting)

        var request = URLRequest(url: profile.wsURL)
        request.timeoutInterval = 15
        request.setValue("Bearer \(profile.token)", forHTTPHeaderField: "Authorization")

        let task = session.webSocketTask(with: request)
        self.webSocketTask = task
        task.resume()

        startPingLoop(for: task)
        receiveLoopTask = Task { [weak self] in
            await self?.runReceiveLoop(task: task)
        }
    }

    private static let pingTimeoutSeconds: Double = 10

    private static func sendPingWithTimeout(
        task: URLSessionWebSocketTask,
        timeoutSeconds: Double = pingTimeoutSeconds
    ) async -> Error? {
        await withCheckedContinuation { continuation in
            let gate = PingContinuationGate(continuation: continuation)
            let timer = Task {
                let nanos = UInt64(max(1.0, timeoutSeconds) * 1_000_000_000)
                do {
                    try await Task.sleep(nanoseconds: nanos)
                } catch {
                    return
                }
                guard !Task.isCancelled else { return }
                gate.finish(with: MiraRpcClientError.timeout(method: "ws.ping"))
            }
            gate.setTimeoutTask(timer)

            task.sendPing { err in
                gate.finish(with: err)
            }
        }
    }

    private func startPingLoop(for task: URLSessionWebSocketTask) {
        pingTask = Task { [weak self] in
            // Initial ping confirms the HTTP 101 WebSocket handshake completed cleanly.
            let handshakeError = await Self.sendPingWithTimeout(task: task)
            guard let self else { return }
            if let handshakeError {
                await self.handleSocketFailure(task: task, error: handshakeError)
                return
            }
            await self.markHandshakeConnected(for: task)

            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 20_000_000_000)
                if Task.isCancelled { break }
                let pingErr = await Self.sendPingWithTimeout(task: task)
                if let pingErr {
                    await self.handleSocketFailure(task: task, error: pingErr)
                    break
                }
            }
        }
    }

    private func markHandshakeConnected(for task: URLSessionWebSocketTask) {
        guard task === webSocketTask else { return }
        reconnectAttempt = 0
        onPhaseChange?(.connected)
    }

    private func runReceiveLoop(task: URLSessionWebSocketTask) async {
        while !Task.isCancelled {
            do {
                let message = try await task.receive()
                let data: Data
                switch message {
                case .string(let text):
                    data = Data(text.utf8)
                case .data(let raw):
                    data = raw
                @unknown default:
                    continue
                }
                handleIncomingFrame(data)
            } catch {
                handleSocketFailure(task: task, error: error)
                break
            }
        }
    }

    private func handleIncomingFrame(_ data: Data) {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return
        }
        if let id = obj["id"] as? Int {
            if let cont = removePending(id: id) {
                cont.resume(returning: data)
            }
            return
        }
        if let method = obj["method"] as? String, method == "event",
           let paramsObj = obj["params"],
           let paramsData = try? JSONSerialization.data(withJSONObject: paramsObj),
           let event = try? JSONDecoder().decode(UiEventEnvelope.self, from: paramsData) {
            onEvent?(event)
        }
    }

    private func handleSocketFailure(task: URLSessionWebSocketTask, error: Error) {
        guard task === webSocketTask else { return }
        webSocketTask = nil
        pingTask?.cancel()
        failAllPending(with: error)

        if manualStop {
            return
        }

        let httpStatus = (task.response as? HTTPURLResponse)?.statusCode
        let closeCode = task.closeCode
        // A ping timeout leaves the socket half-open; close it so it cannot deliver late frames.
        task.cancel(with: .goingAway, reason: nil)
        if Self.isRevokedDisconnect(closeCode: closeCode, httpStatus: httpStatus) {
            manualStop = true
            onPhaseChange?(.revoked(reason: "This device's access token was revoked on Mac."))
            return
        }

        scheduleReconnect()
    }

    private func scheduleReconnect() {
        guard !manualStop, profile != nil else { return }
        let attempt = reconnectAttempt
        reconnectAttempt += 1
        onPhaseChange?(.reconnecting(attempt: attempt + 1))

        let delay = Self.computeBackoffNanoseconds(attempt: attempt)
        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delay)
            guard !Task.isCancelled else { return }
            await self?.openSocket(isReconnect: true)
        }
    }
}

private struct ResultEnvelope<T: Decodable>: Decodable {
    let id: Int?
    let result: T?
    let error: JsonRpcErrorObject?
}

private struct ErrorOnlyEnvelope: Decodable {
    let error: JsonRpcErrorObject?
}

private final class PingContinuationGate: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Error?, Never>?
    private var timeoutTask: Task<Void, Never>?

    init(continuation: CheckedContinuation<Error?, Never>) {
        self.continuation = continuation
    }

    func setTimeoutTask(_ task: Task<Void, Never>) {
        lock.lock()
        if continuation == nil {
            lock.unlock()
            task.cancel()
            return
        }
        timeoutTask = task
        lock.unlock()
    }

    func finish(with error: Error?) {
        lock.lock()
        guard let cont = continuation else {
            lock.unlock()
            return
        }
        continuation = nil
        let pendingTimeout = timeoutTask
        timeoutTask = nil
        lock.unlock()
        pendingTimeout?.cancel()
        cont.resume(returning: error)
    }
}

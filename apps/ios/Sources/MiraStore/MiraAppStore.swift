import Foundation
import Network
import Observation
import MiraProtocol

public enum MiraNativeEvent: Sendable, Equatable {
    case navigate(route: String)
    case connection(state: String)
    case tokenRevoked
}

@Observable
@MainActor
public final class MiraAppStore {
    private let credentialStore: CredentialStoring
    public let client: MiraRpcClient

    public private(set) var profiles: [PairedCoreProfile] = []
    public private(set) var activeProfileId: String?
    public private(set) var connectionPhase: MiraConnectionPhase = .unpaired
    public private(set) var isNetworkAvailable: Bool = true
    public var lastBannerError: String?
    public var isPresentingPairing: Bool = false
    public private(set) var pendingWebRoute: String?

    /// Registered by `MiraShell` once the WKWebView is ready to receive native→Web events.
    public var onNativeEvent: ((MiraNativeEvent) -> Void)?

    // APNs pending registration
    private var pendingPushTokenHex: String?
    private var pendingApnsEnv: ApnsEnvironment?

    // Network reachability monitor (shell detects network changes ahead of WebView)
    private let pathMonitor = NWPathMonitor()
    private let pathMonitorQueue = DispatchQueue(label: "app.mira.ios.network-monitor")
    private var hasStarted = false

    public init(
        credentialStore: CredentialStoring = KeychainCredentialStore(),
        client: MiraRpcClient = MiraRpcClient()
    ) {
        self.credentialStore = credentialStore
        self.client = client
        loadStoredProfiles()
    }

    deinit {
        pathMonitor.cancel()
    }

    public var activeProfile: PairedCoreProfile? {
        guard let activeProfileId else { return profiles.first }
        return profiles.first(where: { $0.id == activeProfileId }) ?? profiles.first
    }

    public var isPairedAndAuthorized: Bool {
        guard activeProfile != nil else { return false }
        if case .revoked = connectionPhase { return false }
        return true
    }

    private func loadStoredProfiles() {
        let stored = (try? credentialStore.load()) ?? StoredCredentialsEnvelope()
        self.profiles = stored.profiles
        self.activeProfileId = stored.activeProfileId ?? stored.profiles.first?.id
        self.connectionPhase = activeProfile == nil ? .unpaired : .connecting
    }

    private func persistProfiles() {
        let env = StoredCredentialsEnvelope(activeProfileId: activeProfileId, profiles: profiles)
        try? credentialStore.save(env)
    }

    public func start() async {
        guard !hasStarted else { return }
        hasStarted = true

        startNetworkMonitor()

        await client.setCallbacks(
            onPhaseChange: { [weak self] phase in
                Task { @MainActor [weak self] in
                    await self?.handlePhaseChange(phase)
                }
            },
            onEvent: { _ in
                // Content events are handled directly by the Web frontend inside MiraShell.
            }
        )

        if let profile = activeProfile {
            await client.connect(profile: profile)
        } else {
            connectionPhase = .unpaired
        }
    }

    private func startNetworkMonitor() {
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self else { return }
                let changed = self.isNetworkAvailable != online
                self.isNetworkAvailable = online
                if changed {
                    self.emitNativeEvent(.connection(state: online ? "online" : "offline"))
                    if online, self.activeProfile != nil, self.connectionPhase != .connected {
                        await self.client.reconnectNow()
                    }
                }
            }
        }
        pathMonitor.start(queue: pathMonitorQueue)
    }

    public func handleSceneDidBecomeActive() async {
        if activeProfile != nil {
            emitNativeEvent(.connection(state: isNetworkAvailable ? "online" : "offline"))
            if connectionPhase != .connected {
                await client.reconnectNow()
            }
        }
    }

    private func handlePhaseChange(_ phase: MiraConnectionPhase) async {
        self.connectionPhase = phase
        switch phase {
        case .connected:
            lastBannerError = nil
            emitNativeEvent(.connection(state: "connected"))
            if let hex = pendingPushTokenHex, let env = pendingApnsEnv {
                await sendPushRegistrationToCore(hex: hex, environment: env)
            }
        case .reconnecting:
            emitNativeEvent(.connection(state: "reconnecting"))
        case .revoked(let reason):
            await handleTokenRevoked(reason: reason)
        default:
            break
        }
    }

    public func handleTokenRevoked(reason: String = "此设备的访问令牌已在 Mac 上被吊销，请重新配对。") async {
        emitNativeEvent(.tokenRevoked)
        lastBannerError = reason
        if let currentId = activeProfile?.id {
            profiles.removeAll { $0.id == currentId }
            activeProfileId = profiles.first?.id
            persistProfiles()
            if let fallback = activeProfile {
                await client.connect(profile: fallback)
            } else {
                await client.disconnect()
                connectionPhase = .unpaired
            }
        } else {
            await client.disconnect()
            connectionPhase = .unpaired
        }
    }

    // MARK: - Multi-Mac Pairing & Switching

    public func pairNewMac(
        pairUriString: String,
        coreDisplayName: String,
        deviceName: String
    ) async throws {
        let parsed = try PairUriParser.parse(pairUriString)
        let result = try await MiraRpcClient.pairWithCore(
            parsedUri: parsed,
            deviceName: deviceName,
            platform: .ios,
            pushToken: pendingPushTokenHex,
            apnsEnv: pendingApnsEnv
        )
        let profile = PairedCoreProfile(
            name: coreDisplayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? "Mac (\(parsed.host))"
                : coreDisplayName,
            host: parsed.host,
            port: parsed.port,
            fingerprint: result.fingerprint,
            deviceId: result.device.id,
            token: result.token
        )
        profiles.removeAll { $0.id == profile.id }
        profiles.insert(profile, at: 0)
        activeProfileId = profile.id
        lastBannerError = nil
        isPresentingPairing = false
        persistProfiles()
        await client.connect(profile: profile)
    }

    public func switchActiveMac(profileId: String) async {
        guard profiles.contains(where: { $0.id == profileId }) else { return }
        activeProfileId = profileId
        lastBannerError = nil
        isPresentingPairing = false
        persistProfiles()
        if let profile = activeProfile {
            await client.connect(profile: profile)
        }
    }

    public func removeProfile(profileId: String) async {
        profiles.removeAll { $0.id == profileId }
        if activeProfileId == profileId {
            activeProfileId = profiles.first?.id
        }
        persistProfiles()
        if let next = activeProfile {
            await client.connect(profile: next)
        } else {
            await client.disconnect()
            connectionPhase = .unpaired
        }
    }

    // MARK: - APNs Push Registration & Deep Link Navigation

    public func registerApnsToken(hex: String, environment: ApnsEnvironment) async {
        self.pendingPushTokenHex = hex
        self.pendingApnsEnv = environment
        if connectionPhase == .connected {
            await sendPushRegistrationToCore(hex: hex, environment: environment)
        }
    }

    private func sendPushRegistrationToCore(hex: String, environment: ApnsEnvironment) async {
        try? await client.callVoid(
            method: "device.registerPush",
            params: [
                "pushToken": .string(hex),
                "apnsEnv": .string(environment.rawValue),
            ]
        )
    }

    public func handleDeepLink(_ rawUrl: String) async {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let webRoute: String?
        if trimmed.hasPrefix("/") {
            webRoute = trimmed
        } else if let parsed = MiraDeepLinkParser.parse(trimmed) {
            webRoute = parsed.webRoute
        } else {
            webRoute = nil
        }

        guard let route = webRoute else { return }
        if let handler = onNativeEvent {
            pendingWebRoute = nil
            handler(.navigate(route: route))
        } else {
            pendingWebRoute = route
        }
    }

    public func consumePendingWebRoute() -> String? {
        defer { pendingWebRoute = nil }
        return pendingWebRoute
    }

    private func emitNativeEvent(_ event: MiraNativeEvent) {
        onNativeEvent?(event)
    }
}

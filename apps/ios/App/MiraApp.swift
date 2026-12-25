#if os(iOS)
import SwiftUI
import UIKit
import UserNotifications
import MiraProtocol
import MiraStore
import MiraUI

public enum MiraNotificationIdentifiers {
    public static let approvalCategory = "MIRA_APPROVAL"
    public static let highRiskCategory = "MIRA_HIGH_RISK"
    public static let allowOnceAction = "ALLOW_ONCE"
    public static let denyAction = "DENY"
    public static let openInAppAction = "OPEN_IN_APP"
}

@MainActor
final class MiraAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    var store: MiraAppStore?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        registerNotificationCategories(on: center)

        Task {
            let granted = (try? await center.requestAuthorization(options: [.alert, .badge, .sound])) ?? false
            if granted {
                application.registerForRemoteNotifications()
            }
        }
        return true
    }

    private func registerNotificationCategories(on center: UNUserNotificationCenter) {
        let allowOnce = UNNotificationAction(
            identifier: MiraNotificationIdentifiers.allowOnceAction,
            title: "允许一次",
            options: [.authenticationRequired]
        )
        let deny = UNNotificationAction(
            identifier: MiraNotificationIdentifiers.denyAction,
            title: "拒绝",
            options: [.destructive, .authenticationRequired]
        )
        let approvalCategory = UNNotificationCategory(
            identifier: MiraNotificationIdentifiers.approvalCategory,
            actions: [allowOnce, deny],
            intentIdentifiers: [],
            options: []
        )

        // High-risk operations never allow one-tap background approval from the lock screen.
        let openInApp = UNNotificationAction(
            identifier: MiraNotificationIdentifiers.openInAppAction,
            title: "在 App 中查看",
            options: [.foreground]
        )
        let highRiskCategory = UNNotificationCategory(
            identifier: MiraNotificationIdentifiers.highRiskCategory,
            actions: [openInApp],
            intentIdentifiers: [],
            options: []
        )

        center.setNotificationCategories([approvalCategory, highRiskCategory])
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        #if DEBUG
        let apnsEnv: ApnsEnvironment = .sandbox
        #else
        let apnsEnv: ApnsEnvironment = .production
        #endif

        Task { @MainActor in
            await store?.registerApnsToken(hex: hex, environment: apnsEnv)
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        // Simulator or unsigned builds without APNs entitlement still work over WebSocket.
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound, .badge]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let userInfo = response.notification.request.content.userInfo
        let miraDict = userInfo["mira"] as? [String: Any] ?? [:]
        let sessionId = miraDict["sessionId"] as? String
        let requestId = miraDict["requestId"] as? String
        let riskLevel = miraDict["riskLevel"] as? String
        let deepLink = (miraDict["deepLink"] as? String)
            ?? (sessionId.map { "mira://session/\($0)" } ?? "mira://inbox")

        switch response.actionIdentifier {
        case MiraNotificationIdentifiers.allowOnceAction where riskLevel != "high":
            guard let sessionId, let requestId else { return }
            await performBackgroundApprovalDecision(
                sessionId: sessionId,
                requestId: requestId,
                allow: true
            )

        case MiraNotificationIdentifiers.denyAction:
            guard let sessionId, let requestId else { return }
            await performBackgroundApprovalDecision(
                sessionId: sessionId,
                requestId: requestId,
                allow: false
            )

        case UNNotificationDefaultActionIdentifier,
             MiraNotificationIdentifiers.openInAppAction:
            await MainActor.run {
                Task { @MainActor in
                    await self.store?.handleDeepLink(deepLink)
                }
            }

        default:
            break
        }
    }

    nonisolated private func performBackgroundApprovalDecision(
        sessionId: String,
        requestId: String,
        allow: Bool
    ) async {
        let keychain = KeychainCredentialStore()
        guard let stored = try? keychain.load() else { return }
        let profile = stored.profiles.first(where: { $0.id == stored.activeProfileId })
            ?? stored.profiles.first
        guard let profile else { return }

        var params: [String: JSONValue] = [
            "sessionId": .string(sessionId),
            "requestId": .string(requestId),
            "kind": .string(allow ? "allow" : "deny"),
        ]
        if allow {
            params["scope"] = .string("once")
        }

        try? await MiraRpcClient.performOneShotCommand(
            profile: profile,
            method: "session.respond",
            params: params
        )
    }
}

@main
struct MiraIOSApp: App {
    @UIApplicationDelegateAdaptor(MiraAppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var store = MiraAppStore()

    var body: some Scene {
        WindowGroup {
            MiraRootView(store: store)
                .task {
                    appDelegate.store = store
                    await store.start()
                }
                .onOpenURL { url in
                    Task {
                        if url.scheme?.lowercased() == "mira-pair" {
                            try? await store.pairNewMac(
                                pairUriString: url.absoluteString,
                                coreDisplayName: "",
                                deviceName: UIDevice.current.name
                            )
                        } else {
                            await store.handleDeepLink(url.absoluteString)
                        }
                    }
                }
                .onChange(of: scenePhase) { _, newPhase in
                    if newPhase == .active {
                        Task {
                            await store.handleSceneDidBecomeActive()
                        }
                    }
                }
        }
    }
}
#endif

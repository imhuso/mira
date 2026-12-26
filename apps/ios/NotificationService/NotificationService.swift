#if os(iOS)
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttemptContent: UNMutableNotificationContent?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        self.contentHandler = contentHandler
        guard let mutable = (request.content.mutableCopy() as? UNMutableNotificationContent) else {
            contentHandler(request.content)
            return
        }
        self.bestAttemptContent = mutable

        if let mira = mutable.userInfo["mira"] as? [String: Any] {
            if let sessionId = mira["sessionId"] as? String, !sessionId.isEmpty {
                mutable.threadIdentifier = "mira.session.\(sessionId)"
            } else if let kind = mira["kind"] as? String, !kind.isEmpty {
                mutable.threadIdentifier = "mira.kind.\(kind)"
            }

            if let riskLevel = mira["riskLevel"] as? String, riskLevel == "high" {
                if !mutable.title.hasPrefix("【高风险】") {
                    mutable.title = "【高风险】\(mutable.title)"
                }
                mutable.interruptionLevel = .timeSensitive
            }
        }

        contentHandler(mutable)
    }

    override func serviceExtensionTimeWillExpire() {
        if let contentHandler, let bestAttemptContent {
            contentHandler(bestAttemptContent)
        }
    }
}
#endif

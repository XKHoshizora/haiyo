import os
import UserNotifications

/// Turns a message's push into a communication notification with the sender's avatar (the shared
/// `CommunicationIntent`), or leaves it exactly as the service wrote it. Nothing of a push is stored, and the log holds
/// only which way it went, never a name, a text or a link.
final class NotificationService: UNNotificationServiceExtension {
    private static let log = Logger(subsystem: "org.haiyo.app.notification-service", category: "service")

    private let lock = NSLock()
    private var handler: ((UNNotificationContent) -> Void)?
    private var original: UNNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        lock.withLock {
            handler = contentHandler
            original = request.content
        }
        guard let host = Bundle.main.object(forInfoDictionaryKey: "HaiyoHost") as? String,
              let identity = NotificationIdentity.parse(request.content.userInfo, host: host)
        else {
            finish(request.content, outcome: "plain")
            return
        }
        let fetch = AvatarFetch(session: AvatarFetch.makeSession())
        Task {
            if let updated = await CommunicationIntent.content(request.content, identity: identity, fetch: fetch) {
                finish(updated, outcome: "communication")
            } else {
                finish(request.content, outcome: "kept")
            }
        }
    }

    /// The system's time is nearly up: the notification shows as the service wrote it.
    override func serviceExtensionTimeWillExpire() {
        if let original = lock.withLock({ original }) { finish(original, outcome: "expired") }
    }

    /// Hands the content over once; a later call does nothing.
    private func finish(_ content: UNNotificationContent, outcome: StaticString) {
        guard let handler = lock.withLock({ () -> ((UNNotificationContent) -> Void)? in
            defer { self.handler = nil }
            return self.handler
        }) else { return }
        Self.log.notice("push \(outcome, privacy: .public)")
        handler(content)
    }
}

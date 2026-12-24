import Intents
import UserNotifications

/// The message intent a communication notification is made from (Apple, "Implementing communication notifications"):
/// the sender with their avatar, the conversation, and in a group its name, picture and size. The message text is
/// never put into it, so the system's donation holds who wrote, never what.
enum CommunicationIntent {
    static func make(_ identity: NotificationIdentity, senderImage: Data?, groupImage: Data?) -> INSendMessageIntent {
        let sender = INPerson(personHandle: INPersonHandle(value: identity.sender.id, type: .unknown),
                              nameComponents: nil, displayName: identity.sender.name,
                              image: senderImage.map { INImage(imageData: $0) },
                              contactIdentifier: nil, customIdentifier: identity.sender.id)
        let intent = INSendMessageIntent(recipients: nil, outgoingMessageType: .outgoingMessageText, content: nil,
                                         speakableGroupName: identity.group.map { INSpeakableString(spokenPhrase: $0.name) },
                                         conversationIdentifier: identity.conversation, serviceName: nil, sender: sender,
                                         attachments: nil)
        if identity.group != nil || identity.mention {
            let metadata = INSendMessageIntentDonationMetadata()
            if let group = identity.group {
                // The others besides the sender and the person (the system adds the person itself); at least one, so
                // that a group people have left still shows as a group.
                metadata.recipientCount = max(group.members - 2, 1)
            }
            metadata.mentionsCurrentUser = identity.mention
            intent.donationMetadata = metadata
        }
        // A group's notification shows the group's picture, or the app's icon when there is none (a real push, 2026-12-06):
        // without a picture of its own the sender's avatar stands in, so it still shows who wrote.
        if identity.group != nil, let picture = groupImage ?? senderImage {
            intent.setImage(INImage(imageData: picture), forParameterNamed: \.speakableGroupName)
        }
        return intent
    }

    /// Without a picture the notification keeps the system's own style (the app's icon): a direct message needs the
    /// sender's avatar, a group either avatar.
    static func shouldUse(_ identity: NotificationIdentity, senderImage: Data?, groupImage: Data?) -> Bool {
        identity.group == nil ? senderImage != nil : (senderImage != nil || groupImage != nil)
    }

    /// The service writes a group message's body as 「{name}：…」 (full-width colon), the name exactly the sender's. A
    /// communication notification shows the sender itself, so that prefix is taken off; nothing else is changed.
    static func body(_ body: String, for identity: NotificationIdentity) -> String {
        let prefix = identity.sender.name + "："
        guard identity.group != nil, body.hasPrefix(prefix), body.count > prefix.count else { return body }
        return String(body.dropFirst(prefix.count))
    }

    /// The notification as a communication notification, or nil to show it as the service wrote it: the avatars are
    /// fetched, the interaction donated (incoming), and the content updated from the intent.
    static func content(_ original: UNNotificationContent, identity: NotificationIdentity, fetch: AvatarFetch) async -> UNNotificationContent? {
        async let senderFetch = fetch.png(from: identity.sender.avatar)
        async let groupFetch = fetch.png(from: identity.group?.avatar)
        let (senderImage, groupImage) = await (senderFetch, groupFetch)
        guard shouldUse(identity, senderImage: senderImage, groupImage: groupImage) else { return nil }
        let intent = make(identity, senderImage: senderImage, groupImage: groupImage)
        let interaction = INInteraction(intent: intent, response: nil)
        interaction.direction = .incoming
        do {
            try await interaction.donate()
            return try rewrite(original, identity: identity, intent: intent)
        } catch {
            return nil
        }
    }

    /// The service's notification with the intent's sender and avatars: a group's body without the sender's name in
    /// front (`body`), everything else as the service wrote it.
    static func rewrite(_ original: UNNotificationContent, identity: NotificationIdentity, intent: INSendMessageIntent) throws -> UNNotificationContent {
        var base = original
        if identity.group != nil, let mutable = original.mutableCopy() as? UNMutableNotificationContent {
            mutable.body = body(original.body, for: identity)
            base = mutable
        }
        return try base.updating(from: intent)
    }
}

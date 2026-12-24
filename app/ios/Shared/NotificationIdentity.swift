import Foundation

/// Who a pushed message is from, as the service writes it into the push for the "full" and "sender" notification
/// settings (agreed 2026-12-06): `from { id, name, avatar? }`; in a group chat also `group { name, avatar?, members }`;
/// `mention: true` when the message @-mentions the person; next to `c`, the conversation, and `aps.mutable-content: 1`.
/// The "none" setting, requests and system cards carry none of it. Anything malformed reads as no identity, and the
/// notification then shows exactly as the service wrote it. Compiled into the app and into the notification service
/// extension.
struct NotificationIdentity: Equatable {
    struct Person: Equatable {
        /// The sender's stable id (the service's principal id: people and Agents alike).
        let id: String
        /// The name as the person sees it in the app now; the alert's title is the same name.
        let name: String
        let avatar: URL?
    }

    struct Group: Equatable {
        let name: String
        let avatar: URL?
        /// Everyone in the group now, the sender, the person and Agents included; under 3 once people have left.
        let members: Int
    }

    let conversation: String
    let sender: Person
    let group: Group?
    let mention: Bool

    static let maxNameLength = 64
    static let maxGroupNameLength = 100
    static let membersRange = 1...100_000
    private static let idCharacters = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_:-")

    /// `userInfo` of a notification; `host`, the app's own site: avatars come from there only.
    static func parse(_ userInfo: [AnyHashable: Any], host: String) -> NotificationIdentity? {
        guard let c = userInfo["c"] as? String, let uuid = UUID(uuidString: c),
              let from = userInfo["from"] as? [String: Any],
              let id = from["id"] as? String, (1...64).contains(id.count),
              id.unicodeScalars.allSatisfy(idCharacters.contains),
              let name = name(from["name"], max: maxNameLength),
              case let .success(avatar) = avatarURL(from["avatar"], host: host)
        else { return nil }
        var group: Group?
        if let raw = userInfo["group"] {
            guard let object = raw as? [String: Any],
                  let groupName = self.name(object["name"], max: maxGroupNameLength),
                  let members = integer(object["members"]), membersRange.contains(members),
                  case let .success(groupAvatar) = avatarURL(object["avatar"], host: host)
            else { return nil }
            group = Group(name: groupName, avatar: groupAvatar, members: members)
        }
        let mention = (userInfo["mention"] as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() && $0.boolValue } ?? false
        return NotificationIdentity(conversation: uuid.uuidString.lowercased(), sender: Person(id: id, name: name, avatar: avatar),
                                    group: group, mention: mention)
    }

    /// A name shown as it is: not empty or blank, no line breaks or other control characters, at most `max` characters
    /// as a person counts them.
    private static func name(_ value: Any?, max: Int) -> String? {
        guard let name = value as? String, (1...max).contains(name.count),
              !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
        else { return nil }
        return name
    }

    private enum Malformed: Error { case avatar }

    /// No avatar (absent or null) is fine; one that is not `https://<host>/…` (default port, no user) makes the push
    /// malformed.
    private static func avatarURL(_ value: Any?, host: String) -> Result<URL?, Malformed> {
        switch value {
        case nil, is NSNull: return .success(nil)
        case let raw as String:
            guard let components = URLComponents(string: raw), components.scheme == "https",
                  components.host?.lowercased() == host.lowercased(), components.user == nil, components.password == nil,
                  components.port == nil || components.port == 443, let url = components.url
            else { return .failure(.avatar) }
            return .success(url)
        default: return .failure(.avatar)
        }
    }

    /// A JSON number that is a whole number (not a boolean, which also arrives as NSNumber).
    private static func integer(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let d = number.doubleValue
        guard d.isFinite, d.rounded() == d, abs(d) < 1e9 else { return nil }
        return Int(d)
    }
}

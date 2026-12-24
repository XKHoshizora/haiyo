import ImageIO
import Intents
import UniformTypeIdentifiers
import UserNotifications
import XCTest
@testable import Haiyo

/// Sender avatars in notifications (the owner's request, 2026-12-06; fields agreed with the service the same day): the
/// service adds `from`, `group` and `mention` to a message's push for the "full" and "sender" settings, and the
/// notification service extension turns it into a communication notification. Anything malformed reads as no identity:
/// the notification then shows exactly as the service wrote it.
final class NotificationIdentityTests: XCTestCase {
    private let host = "test.haiyo.org"
    private let c = "da30b5f4-e926-4af1-979d-16983d7977ae"
    private let senderID = "6f1c0d2e-8b7a-4c55-9e0f-1a2b3c4d5e6f"

    private func payload(from: Any? = nil, group: Any? = nil, mention: Any? = nil, c: Any? = nil) -> [AnyHashable: Any] {
        var info: [AnyHashable: Any] = [
            "aps": ["alert": ["title": "t", "body": "b"], "mutable-content": 1, "thread-id": self.c],
            "c": c ?? self.c,
        ]
        info["from"] = from ?? ["id": senderID, "name": "阿哲", "avatar": "https://test.haiyo.org/api/avatars/p/x?sig=1"]
        if let group { info["group"] = group }
        if let mention { info["mention"] = mention }
        return info
    }

    // MARK: reading the push

    func testADirectMessage() throws {
        let identity = try XCTUnwrap(NotificationIdentity.parse(payload(), host: host))
        XCTAssertEqual(identity.conversation, c)
        XCTAssertEqual(identity.sender, .init(id: senderID, name: "阿哲", avatar: URL(string: "https://test.haiyo.org/api/avatars/p/x?sig=1")))
        XCTAssertNil(identity.group)
        XCTAssertFalse(identity.mention)
    }

    func testAGroupMessageThatMentionsThePerson() throws {
        let info = payload(group: ["name": "周末出游计划", "avatar": "https://TEST.haiyo.org/api/avatars/g/y?sig=2", "members": 12], mention: true)
        let identity = try XCTUnwrap(NotificationIdentity.parse(info, host: host))
        XCTAssertEqual(identity.group, .init(name: "周末出游计划", avatar: URL(string: "https://TEST.haiyo.org/api/avatars/g/y?sig=2"), members: 12))
        XCTAssertTrue(identity.mention)
    }

    func testAvatarsAreOptional() throws {
        let info = payload(from: ["id": senderID, "name": "阿哲"], group: ["name": "群", "members": 3, "avatar": NSNull()])
        let identity = try XCTUnwrap(NotificationIdentity.parse(info, host: host))
        XCTAssertNil(identity.sender.avatar)
        XCTAssertNil(identity.group?.avatar)
    }

    /// The "none" setting, requests and system cards carry no `from`: nothing changes.
    func testNoSenderIsNoIdentity() {
        var info = payload()
        info["from"] = nil
        XCTAssertNil(NotificationIdentity.parse(info, host: host))
        XCTAssertNil(NotificationIdentity.parse(["aps": ["alert": ["title": "Haiyo", "body": "你有新的申请"], "thread-id": "requests"]], host: host))
    }

    func testAMalformedPushIsNoIdentity() {
        let bad: [[AnyHashable: Any]] = [
            payload(c: "not-a-uuid"),
            payload(c: 42),
            payload(from: "阿哲"),
            payload(from: ["name": "阿哲"]),
            payload(from: ["id": "", "name": "阿哲"]),
            payload(from: ["id": "a/b", "name": "阿哲"]),
            payload(from: ["id": String(repeating: "a", count: 65), "name": "阿哲"]),
            payload(from: ["id": senderID, "name": ""]),
            payload(from: ["id": senderID, "name": "  "]),
            payload(from: ["id": senderID, "name": "阿\n哲"]),
            payload(from: ["id": senderID, "name": String(repeating: "字", count: 65)]),
            payload(from: ["id": senderID, "name": "阿哲", "avatar": 7]),
            payload(group: "群"),
            payload(group: ["name": "群", "members": 0]),
            payload(group: ["name": "群", "members": -3]),
            payload(group: ["name": "群", "members": "12"]),
            payload(group: ["name": "群", "members": NSNumber(value: true)]),
            payload(group: ["name": "群"]),
            payload(group: ["name": String(repeating: "群", count: 101), "members": 5]),
        ]
        for info in bad {
            XCTAssertNil(NotificationIdentity.parse(info, host: host), "\(info)")
        }
    }

    /// A group keeps its count after people left: it can be under 3 (the service, 2026-12-06), and it is still a group.
    func testAGroupThatPeopleLeftIsStillAGroup() throws {
        for members in [1, 2] {
            let identity = try XCTUnwrap(NotificationIdentity.parse(payload(group: ["name": "群", "members": members]), host: host))
            XCTAssertEqual(identity.group?.members, members)
            let intent = CommunicationIntent.make(identity, senderImage: Data([1]), groupImage: nil)
            XCTAssertEqual((intent.donationMetadata as? INSendMessageIntentDonationMetadata)?.recipientCount, 1)
            XCTAssertEqual(intent.speakableGroupName?.spokenPhrase, "群")
        }
    }

    /// The service's own samples (2026-12-06), their host made this build's.
    func testTheServicesSamples() throws {
        let direct = #"{"aps":{"alert":{"title":"Lin Xiaoyu","body":"晚上七点 楼下见 别迟到"},"sound":"default","thread-id":"b8e0c7d2-41f6-4a3e-8c95-2d6f0e1a7b34","mutable-content":1},"c":"b8e0c7d2-41f6-4a3e-8c95-2d6f0e1a7b34","from":{"id":"3f2b6c1e-8d4a-4c2b-9e51-0a7d3c9b1f21","name":"Lin Xiaoyu","avatar":"https://haiyo.example/api/push/avatar/p/3f2b6c1e-8d4a-4c2b-9e51-0a7d3c9b1f21/1796774400/2RZZhAyNdwP8Sr9-bfDIqinVFXYLiXFp566vLBYXuyY"}}"#
        let group = #"{"aps":{"alert":{"title":"周末爬山","body":"Zhou Ming：@Wang Fang 六点出发，你来吗"},"sound":"default","thread-id":"e2d94b17-6a3c-4e58-b0f1-c8a7d6e5f403","mutable-content":1},"c":"e2d94b17-6a3c-4e58-b0f1-c8a7d6e5f403","from":{"id":"7c41a9e3-2b5d-4f80-a6c7-91e2d3b4f5a6","name":"Zhou Ming","avatar":"https://haiyo.example/api/push/avatar/p/7c41a9e3-2b5d-4f80-a6c7-91e2d3b4f5a6/1796774400/4JML_8GL4A0FaSTwANKfnjuNQYJNe_zAgKHVpSl-HiA"},"group":{"name":"周末爬山","avatar":"https://haiyo.example/api/push/avatar/g/e2d94b17-6a3c-4e58-b0f1-c8a7d6e5f403/1796774400/a_S-UOGtpUkiWb-kP3iPYLA0rUhau8KsDqVnCIG4Tus","members":12},"mention":true}"#
        func info(_ json: String) throws -> [AnyHashable: Any] {
            let text = json.replacingOccurrences(of: "haiyo.example", with: host)
            return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [AnyHashable: Any])
        }
        let one = try XCTUnwrap(NotificationIdentity.parse(info(direct), host: host))
        XCTAssertEqual(one.sender.name, "Lin Xiaoyu")
        XCTAssertEqual(one.sender.avatar?.host, host)
        XCTAssertNil(one.group)
        XCTAssertFalse(one.mention)
        let many = try XCTUnwrap(NotificationIdentity.parse(info(group), host: host))
        XCTAssertEqual(many.group?.name, "周末爬山")
        XCTAssertEqual(many.group?.members, 12)
        XCTAssertNotNil(many.group?.avatar)
        XCTAssertTrue(many.mention)
        XCTAssertEqual(CommunicationIntent.body("Zhou Ming：@Wang Fang 六点出发，你来吗", for: many), "@Wang Fang 六点出发，你来吗")
        // As sent, with the samples' own host, nothing is fetched from it: no identity.
        XCTAssertNil(NotificationIdentity.parse(try XCTUnwrap(JSONSerialization.jsonObject(with: Data(direct.utf8)) as? [AnyHashable: Any]), host: host))
    }

    /// An avatar is fetched only from the app's own site, over https, with nothing but a path and a query.
    func testAvatarsComeOnlyFromTheOwnSite() {
        let refused = [
            "http://test.haiyo.org/a.png",
            "https://example.com/a.png",
            "https://test.haiyo.org.example.com/a.png",
            "https://user:pw@test.haiyo.org/a.png",
            "https://test.haiyo.org:8443/a.png",
            "/api/avatars/p/x",
            "data:image/png;base64,AAAA",
            "file:///etc/passwd",
        ]
        for avatar in refused {
            XCTAssertNil(NotificationIdentity.parse(payload(from: ["id": senderID, "name": "阿哲", "avatar": avatar]), host: host), avatar)
            let group = ["name": "群", "members": 3, "avatar": avatar] as [String: Any]
            XCTAssertNil(NotificationIdentity.parse(payload(group: group), host: host), avatar)
        }
        XCTAssertNotNil(NotificationIdentity.parse(payload(from: ["id": senderID, "name": "阿哲", "avatar": "https://test.haiyo.org:443/a.png"]), host: host))
    }

    /// Only `true` mentions: anything else is no mention (not a malformed push).
    func testOnlyTrueMentions() throws {
        for value in [false, "true", 1] as [Any] {
            XCTAssertEqual(try XCTUnwrap(NotificationIdentity.parse(payload(mention: value), host: host)).mention, false, "\(value)")
        }
    }

    // MARK: the intent

    private func identity(group: NotificationIdentity.Group? = nil, mention: Bool = false) -> NotificationIdentity {
        NotificationIdentity(conversation: c, sender: .init(id: senderID, name: "阿哲", avatar: nil), group: group, mention: mention)
    }

    func testADirectMessageIntent() throws {
        let intent = CommunicationIntent.make(identity(), senderImage: Data([1]), groupImage: nil)
        XCTAssertEqual(intent.conversationIdentifier, c)
        XCTAssertEqual(intent.sender?.displayName, "阿哲")
        XCTAssertEqual(intent.sender?.personHandle?.value, senderID)
        XCTAssertNotNil(intent.sender?.image)
        XCTAssertNil(intent.speakableGroupName)
        XCTAssertNil(intent.recipients)
        XCTAssertNil(intent.content, "the message text is never donated")
        XCTAssertNil(intent.donationMetadata)
    }

    func testAGroupIntent() throws {
        let group = NotificationIdentity.Group(name: "周末出游计划", avatar: nil, members: 12)
        let intent = CommunicationIntent.make(identity(group: group, mention: true), senderImage: nil, groupImage: Data([2]))
        XCTAssertEqual(intent.speakableGroupName?.spokenPhrase, "周末出游计划")
        XCTAssertNotNil(intent.image(forParameterNamed: \.speakableGroupName))
        let metadata = try XCTUnwrap(intent.donationMetadata as? INSendMessageIntentDonationMetadata)
        // The others besides the sender and the person (the system adds the person itself).
        XCTAssertEqual(metadata.recipientCount, 10)
        XCTAssertTrue(metadata.mentionsCurrentUser)
        XCTAssertNil(intent.sender?.image)
    }

    /// A group without a picture of its own would show the app's icon (measured with a real push, 2026-12-06): the
    /// sender's avatar stands in for it, so the notification still shows who wrote.
    func testAGroupWithoutAPictureShowsTheSender() throws {
        let group = NotificationIdentity.Group(name: "周末出游计划", avatar: nil, members: 3)
        let sender = Data([7])
        let intent = CommunicationIntent.make(identity(group: group), senderImage: sender, groupImage: nil)
        XCTAssertNotNil(intent.image(forParameterNamed: \.speakableGroupName))
        XCTAssertNil(CommunicationIntent.make(identity(group: group), senderImage: nil, groupImage: nil).image(forParameterNamed: \.speakableGroupName))
    }

    func testAMentionInADirectMessage() throws {
        let metadata = try XCTUnwrap(CommunicationIntent.make(identity(mention: true), senderImage: nil, groupImage: nil).donationMetadata as? INSendMessageIntentDonationMetadata)
        XCTAssertTrue(metadata.mentionsCurrentUser)
    }

    /// Without a picture the system's own style (the app's icon) stays: a direct message needs the sender's avatar, a
    /// group either avatar.
    func testTheCommunicationStyleNeedsAnAvatar() {
        let group = NotificationIdentity.Group(name: "群", avatar: nil, members: 3)
        XCTAssertTrue(CommunicationIntent.shouldUse(identity(), senderImage: Data([1]), groupImage: nil))
        XCTAssertFalse(CommunicationIntent.shouldUse(identity(), senderImage: nil, groupImage: nil))
        XCTAssertTrue(CommunicationIntent.shouldUse(identity(group: group), senderImage: nil, groupImage: Data([1])))
        XCTAssertTrue(CommunicationIntent.shouldUse(identity(group: group), senderImage: Data([1]), groupImage: nil))
        XCTAssertFalse(CommunicationIntent.shouldUse(identity(group: group), senderImage: nil, groupImage: nil))
    }

    /// In a group the system shows who sent it: the service's 「{name}：」 in front of the body is taken off, exactly.
    func testTheSenderIsNotShownTwiceInAGroup() {
        let group = NotificationIdentity.Group(name: "群", avatar: nil, members: 3)
        XCTAssertEqual(CommunicationIntent.body("阿哲：明天几点出发？", for: identity(group: group)), "明天几点出发？")
        XCTAssertEqual(CommunicationIntent.body("阿哲：", for: identity(group: group)), "阿哲：")
        XCTAssertEqual(CommunicationIntent.body("阿哲:明天", for: identity(group: group)), "阿哲:明天")
        XCTAssertEqual(CommunicationIntent.body("小林：明天", for: identity(group: group)), "小林：明天")
        XCTAssertEqual(CommunicationIntent.body("阿哲：明天几点出发？", for: identity()), "阿哲：明天几点出发？")
    }

    /// The icon's number rides on the alert (`aps.badge`, the service's unread total): the rewritten notification keeps
    /// it exactly, 0 included, and a push without one stays without one (the icon is then left as it is).
    func testTheRewrittenNotificationKeepsTheIconsNumber() throws {
        let group = NotificationIdentity.Group(name: "群", avatar: nil, members: 3)
        for who in [identity(), identity(group: group)] {
            for badge: NSNumber? in [3, 0, 120, nil] {
                let original = UNMutableNotificationContent()
                original.title = "Haiyo"
                original.body = "阿哲：你有新消息"
                original.badge = badge
                let intent = CommunicationIntent.make(who, senderImage: Data([1]), groupImage: Data([2]))
                let rewritten = try CommunicationIntent.rewrite(original, identity: who, intent: intent)
                XCTAssertEqual(rewritten.badge, badge, "group: \(who.group != nil), badge: \(String(describing: badge))")
            }
        }
    }

    // MARK: the avatar

    private func picture(width: Int, height: Int, orientation: Int) throws -> Data {
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(CGColor(red: 0.9, green: 0.1, blue: 0.1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let data = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil))
        let properties: [CFString: Any] = [
            kCGImagePropertyOrientation: orientation,
            kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 35.6, kCGImagePropertyGPSLatitudeRef: "N"],
        ]
        CGImageDestinationAddImage(destination, try XCTUnwrap(context.makeImage()), properties as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        return data as Data
    }

    func testAnAvatarIsRedrawnSmallUprightAndBare() throws {
        let png = try XCTUnwrap(AvatarImage.png(from: picture(width: 1000, height: 600, orientation: 6)))
        let source = try XCTUnwrap(CGImageSourceCreateWithData(png as CFData, nil))
        XCTAssertEqual(CGImageSourceGetType(source) as String?, UTType.png.identifier)
        let properties = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
        XCTAssertEqual(properties[kCGImagePropertyPixelHeight] as? Int, 256)
        XCTAssertEqual(properties[kCGImagePropertyPixelWidth] as? Int ?? 0, 154, accuracy: 1)
        XCTAssertNil(properties[kCGImagePropertyGPSDictionary])
        XCTAssertNil(AvatarImage.png(from: Data("<html>".utf8)))
    }

    // MARK: fetching

    private func fetch(status: Int = 200, type: String? = "image/jpeg", body: Data? = nil, redirect: String? = nil) async throws -> (Data?, URLRequest?) {
        let jpeg = try body ?? picture(width: 300, height: 300, orientation: 1)
        StubProtocol.respond = { request in (status, type.map { ["Content-Type": $0] } ?? [:], jpeg, redirect) }
        StubProtocol.seen = nil
        let session = AvatarFetch.makeSession(protocolClasses: [StubProtocol.self])
        let data = await AvatarFetch(session: session).png(from: URL(string: "https://test.haiyo.org/api/avatars/p/x?sig=1"))
        return (data, StubProtocol.seen)
    }

    func testAnAvatarIsFetchedWithoutCookies() async throws {
        HTTPCookieStorage.shared.setCookie(try XCTUnwrap(HTTPCookie(properties: [.domain: "test.haiyo.org", .path: "/", .name: "sid", .value: "secret", .secure: "TRUE"])))
        defer { HTTPCookieStorage.shared.cookies(for: URL(string: "https://test.haiyo.org/")!)?.forEach(HTTPCookieStorage.shared.deleteCookie) }
        let (data, request) = try await fetch()
        XCTAssertNotNil(data)
        XCTAssertNil(request?.value(forHTTPHeaderField: "Cookie"))
    }

    func testAnythingButAPictureIsNoAvatar() async throws {
        let cases: [(Int, String?, Data?, String?)] = [
            (404, "image/jpeg", nil, nil),
            (200, "text/html", Data("<html>".utf8), nil),
            (200, nil, nil, nil),
            (200, "image/png", Data(repeating: 0, count: AvatarImage.maxBytes + 1), nil),
            (302, nil, Data(), "https://example.com/a.png"),
        ]
        for (status, type, body, redirect) in cases {
            let (data, _) = try await fetch(status: status, type: type, body: body, redirect: redirect)
            XCTAssertNil(data, "\(status) \(type ?? "-") \(redirect ?? "")")
        }
        let none = await AvatarFetch(session: AvatarFetch.makeSession()).png(from: nil)
        XCTAssertNil(none)
    }
}

/// Answers every request of a session made with it: status, headers, body, and a redirect if asked.
final class StubProtocol: URLProtocol {
    static var respond: ((URLRequest) -> (Int, [String: String], Data, String?))?
    static var seen: URLRequest?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.seen = request
        guard let url = request.url, let (status, headers, body, redirect) = Self.respond?(request) else { return }
        if let redirect, let target = URL(string: redirect),
           let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Location": redirect]) {
            client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: target), redirectResponse: response)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

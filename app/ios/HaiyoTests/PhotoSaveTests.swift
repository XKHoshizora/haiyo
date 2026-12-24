import ImageIO
import Photos
import UniformTypeIdentifiers
import XCTest
@testable import Haiyo

private let id = "0b6e1c2a-3f4d-4e5f-8a9b-0c1d2e3f4a5b"
private let attachment = "https://test.haiyo.org/api/attachments/\(id)"
private let original = "https://test.haiyo.org/api/pictures/\(id)/original"

/// `photo.save` (docs/design/2026-12-13-photo-save-bridge.md): the viewer's 保存图片 / 下载原图 put the picture straight
/// into Photos. The shell checks the address against its own origin, fetches it with the web view's cookies only,
/// never follows a redirect, checks the file is the picture it claims to be, and answers exactly once.
final class PhotoSaveTests: XCTestCase {
    // MARK: What the page may send

    func testOnlyTheTwoPictureFilesOnTheOwnOriginMayBeFetched() throws {
        XCTAssertEqual(PhotoSave.address(attachment, config: testConfig)?.absoluteString, attachment)
        XCTAssertEqual(PhotoSave.address(original, config: testConfig)?.absoluteString, original)
        let upper = "https://test.haiyo.org/api/attachments/\(id.uppercased())"
        XCTAssertEqual(PhotoSave.address(upper, config: testConfig)?.absoluteString, upper, "the page accepts either case")

        let refused = [
            "/api/attachments/\(id)",
            "http://test.haiyo.org/api/attachments/\(id)",
            "https://test.haiyo.org:443/api/attachments/\(id)",
            "https://user@test.haiyo.org/api/attachments/\(id)",
            "https://TEST.haiyo.org/api/attachments/\(id)",
            "https://test.haiyo.org.evil.example/api/attachments/\(id)",
            "https://evil.example/api/attachments/\(id)",
            " https://test.haiyo.org/api/attachments/\(id)",
            "https://test.haiyo.org/api/attachments/\(id)/",
            "https://test.haiyo.org/api/attachments/\(id)\n",
            "https://test.haiyo.org/api/attachments/\(id)?download=1",
            "https://test.haiyo.org/api/attachments/\(id)#x",
            "https://test.haiyo.org/api/attachments/\(id)/photo.jpg",
            "https://test.haiyo.org/api/attachments/%30b6e1c2a-3f4d-4e5f-8a9b-0c1d2e3f4a5b",
            "https://test.haiyo.org/api/./attachments/\(id)",
            "https://test.haiyo.org/api/avatars/../attachments/\(id)",
            "https://test.haiyo.org//api/attachments/\(id)",
            "https://test.haiyo.org/api\\attachments\\\(id)",
            "https://test.haiyo.org/API/attachments/\(id)",
            "https://test.haiyo.org/api/avatars/\(id)",
            "https://test.haiyo.org/api/pictures/\(id)",
            "https://test.haiyo.org/api/pictures/\(id)/original/",
            "https://test.haiyo.org/api/pictures/\(id)/originals",
            "https://test.haiyo.org/api/pictures/\(id)/thumbnail",
            "https://test.haiyo.org/api/attachments/0b6e1c2a3f4d4e5f8a9b0c1d2e3f4a5b",
            "https://test.haiyo.org/api/attachments/0b6e1c2a-3f4d-4e5f-8a9b-0c1d2e3f4a5",
            "https://test.haiyo.org/api/attachments/0b6e1c2a-3f4d-4e5f-8a9b-0c1d2e3f4a5bb",
            "https://test.haiyo.org/api/attachments/gb6e1c2a-3f4d-4e5f-8a9b-0c1d2e3f4a5b",
            "https://test.haiyo.org/api/attachments/{0b6e1c2a-3f4d-4e5f-8a9b-0c1d2e3f4a5b}",
            "https://test.haiyo.org/api/attachments/０b6e1c2a-3f4d-4e5f-8a9b-0c1d2e3f4a5b",
            "https://test.haiyo.org",
            "",
        ]
        for raw in refused {
            XCTAssertNil(PhotoSave.address(raw, config: testConfig), "fetchable: \(raw.debugDescription)")
        }
    }

    func testTheNameFollowsThePagesRule() {
        for name in ["a", "图片原图.jpg", "photo 1.png", "a.b.c.gif", "x..", String(repeating: "名", count: 255), String(repeating: "😀", count: 127) + "a"] {
            XCTAssertTrue(PhotoSave.isValidName(name), "refused: \(name)")
        }
        for name in ["", " ", "\u{3000}", "\u{FEFF}", ".hidden.jpg", "/a.jpg", "a/b.jpg", "a\\b.jpg", "a\u{0}.jpg", "a\nb.jpg", "a\u{1F}", "a\u{7F}",
                     String(repeating: "a", count: 256), String(repeating: "😀", count: 128)] {
            XCTAssertFalse(PhotoSave.isValidName(name), "accepted: \(name.debugDescription)")
        }
    }

    func testTheRequestIsParsedWithItsNameAndType() throws {
        let args: [String: Any] = ["url": attachment, "name": "图片.png", "type": "image/png"]
        XCTAssertEqual(try BridgeMessage.parse(["name": "photo.save", "args": args]).get(), .photoSave(url: attachment, name: "图片.png", type: "image/png"))
        for type in ["image/jpeg", "image/png", "image/webp", "image/gif"] {
            var good = args
            good["type"] = type
            XCTAssertNoThrow(try BridgeMessage.parse(["name": "photo.save", "args": good]).get())
        }
        let bad: [[String: Any]] = [
            [:],
            ["name": "a.png", "type": "image/png"],
            ["url": NSNumber(value: 1), "name": "a.png", "type": "image/png"],
            ["url": attachment, "type": "image/png"],
            ["url": attachment, "name": "", "type": "image/png"],
            ["url": attachment, "name": ".png", "type": "image/png"],
            ["url": attachment, "name": "a/b.png", "type": "image/png"],
            ["url": attachment, "name": "a.png"],
            ["url": attachment, "name": "a.png", "type": "image/heic"],
            ["url": attachment, "name": "a.png", "type": "image/jpg"],
            ["url": attachment, "name": "a.png", "type": "IMAGE/PNG"],
            ["url": attachment, "name": "a.png", "type": "image/png; charset=x"],
            ["url": attachment + String(repeating: "a", count: 2048), "name": "a.png", "type": "image/png"],
        ]
        for args in bad {
            guard case .failure(.malformed) = BridgeMessage.parse(["name": "photo.save", "args": args]) else {
                return XCTFail("not refused as malformed: \(args)")
            }
        }
    }

    /// The bridge checks the address against its own origin, whatever the page checked, before the app is asked
    /// anything: an address it may not fetch is `forbidden`.
    func testTheBridgeChecksTheAddressBeforeAnythingIsFetched() {
        let own = FrameSource(isMainFrame: true, scheme: "https", host: "test.haiyo.org", port: 0)
        func send(_ url: String, to host: FakeHost) -> (Any?, String?) {
            var replies: [(Any?, String?)] = []
            Bridge(config: testConfig, host: host).handle(source: own, body: ["name": "photo.save", "args": ["url": url, "name": "a.png", "type": "image/png"]]) {
                replies.append(($0, $1))
            }
            XCTAssertEqual(replies.count, 1)
            return replies.first ?? (nil, nil)
        }
        for url in ["https://evil.example/api/attachments/\(id)", attachment + "?x=1", "/api/attachments/\(id)"] {
            let host = FakeHost()
            XCTAssertEqual(send(url, to: host).1, "forbidden")
            XCTAssertFalse(host.touched)
        }
        let host = FakeHost()
        let (value, error) = send(original, to: host)
        XCTAssertNil(error)
        XCTAssertEqual((value as? [String: Any])?["saved"] as? Bool, true)
        XCTAssertEqual(host.photoSaves.map(\.url.absoluteString), [original])
        XCTAssertEqual(host.photoSaves.first?.name, "a.png")
    }

    func testEachAnswerIsOneField() {
        XCTAssertEqual(PhotoSave.Outcome.saved.reply as NSDictionary, ["saved": true])
        XCTAssertEqual(PhotoSave.Outcome.denied.reply as NSDictionary, ["denied": true])
        for outcome in [PhotoSave.Outcome.busy, .download, .unreadable, .failed] {
            XCTAssertEqual(outcome.reply as NSDictionary, ["error": outcome.rawValue])
        }
        XCTAssertEqual(PhotoSave.outcome(writeError: PHPhotosError(.accessUserDenied)), .denied)
        XCTAssertEqual(PhotoSave.outcome(writeError: PHPhotosError(.accessRestricted)), .denied)
        XCTAssertEqual(PhotoSave.outcome(writeError: PHPhotosError(.invalidResource)), .failed)
        XCTAssertEqual(PhotoSave.outcome(writeError: CocoaError(.fileWriteOutOfSpace)), .failed)
    }

    // MARK: The cookies

    private func cookie(_ name: String, domain: String = "test.haiyo.org", path: String = "/", secure: Bool = true,
                        expires: Date? = Date(timeIntervalSinceNow: 3600), httpOnly: Bool = true) -> HTTPCookie {
        var properties: [HTTPCookiePropertyKey: Any] = [.name: name, .value: "v-\(name)", .domain: domain, .path: path]
        if secure { properties[.secure] = "TRUE" }
        if let expires { properties[.expires] = expires }
        if httpOnly { properties[HTTPCookiePropertyKey("HttpOnly")] = "TRUE" }
        return HTTPCookie(properties: properties)!
    }

    func testOnlyTheCookiesThatRequestCarriesAreSent() throws {
        let url = try XCTUnwrap(URL(string: attachment))
        let all = [
            cookie("session"),
            cookie("api", path: "/api"),
            cookie("noExpiry", expires: nil),
            cookie("parent", domain: ".haiyo.org"),
            cookie("expired", expires: Date(timeIntervalSinceNow: -1)),
            cookie("chat", path: "/chat"),
            cookie("apix", path: "/apix"),
            cookie("other", domain: "haiyo.org"),
            cookie("elsewhere", domain: "evil.example"),
            cookie("sibling", domain: "www.haiyo.org"),
        ]
        let sent = PhotoSave.cookies(all, for: url).map(\.name)
        XCTAssertEqual(Set(sent), ["session", "api", "noExpiry", "parent"])
        XCTAssertEqual(sent.first, "api", "the longer path first")
        XCTAssertTrue(PhotoSave.pathMatches("/api/", path: "/api/attachments/x"))
        XCTAssertFalse(PhotoSave.pathMatches("/api/attachments/x/", path: "/api/attachments/x"))
        XCTAssertTrue(PhotoSave.domainMatches(".test.haiyo.org", host: "test.haiyo.org"))
        XCTAssertFalse(PhotoSave.domainMatches(".", host: "test.haiyo.org"))
        XCTAssertFalse(PhotoSave.domainMatches(".st.haiyo.org", host: "test.haiyo.org"))
    }

    // MARK: What came back

    func testOnlyOneWhole200FromTheAddressAskedIsAFile() throws {
        let url = try XCTUnwrap(URL(string: attachment))
        func response(_ status: Int, at address: URL? = nil) -> HTTPURLResponse {
            HTTPURLResponse(url: address ?? url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "image/png"])!
        }
        XCTAssertTrue(PhotoSave.isWholeFile(response(200), url: url, expected: 10, received: 10))
        XCTAssertTrue(PhotoSave.isWholeFile(response(200), url: url, expected: -1, received: 10), "no length announced")
        XCTAssertFalse(PhotoSave.isWholeFile(response(200), url: url, expected: 10, received: 9))
        XCTAssertFalse(PhotoSave.isWholeFile(response(206), url: url, expected: 10, received: 10))
        XCTAssertFalse(PhotoSave.isWholeFile(response(302), url: url, expected: 0, received: 0))
        XCTAssertFalse(PhotoSave.isWholeFile(response(404), url: url, expected: 0, received: 0))
        XCTAssertFalse(PhotoSave.isWholeFile(response(200, at: URL(string: original)), url: url, expected: 10, received: 10))
        XCTAssertFalse(PhotoSave.isWholeFile(nil, url: url, expected: 0, received: 0))
        XCTAssertTrue(PhotoSave.typeMatches(response(200), type: "image/png"))
        XCTAssertFalse(PhotoSave.typeMatches(response(200), type: "image/jpeg"))
    }

    func testThePictureIsReadFromItsBytesNotItsName() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        func file(_ data: Data, _ name: String) throws -> URL {
            let url = folder.appendingPathComponent(name)
            try data.write(to: url)
            return url
        }
        let jpeg = try file(XCTUnwrap(Pictures.encoded(.jpeg)), "a.png")
        let png = try file(XCTUnwrap(Pictures.encoded(.png)), "a.jpg")
        let gif = try file(XCTUnwrap(Pictures.encoded(.gif, frames: 3)), "a.gif")
        XCTAssertTrue(PhotoSave.isPicture(at: jpeg, type: "image/jpeg"))
        XCTAssertFalse(PhotoSave.isPicture(at: jpeg, type: "image/png"))
        XCTAssertTrue(PhotoSave.isPicture(at: png, type: "image/png"))
        XCTAssertFalse(PhotoSave.isPicture(at: png, type: "image/gif"))
        XCTAssertTrue(PhotoSave.isPicture(at: gif, type: "image/gif"))
        if let webp = Pictures.encoded(.webP) {
            XCTAssertTrue(PhotoSave.isPicture(at: try file(webp, "a.webp"), type: "image/webp"))
        }
        XCTAssertFalse(PhotoSave.isPicture(at: try file(Data("<html>not a picture</html>".utf8), "x.png"), type: "image/png"))
        XCTAssertFalse(PhotoSave.isPicture(at: try file(Data(), "empty.png"), type: "image/png"))
        XCTAssertFalse(PhotoSave.isPicture(at: folder.appendingPathComponent("missing.png"), type: "image/png"))
    }

    // MARK: A whole save, against a stub server and a fake Photos

    private var library: FakePhotoLibrary!
    private var cookies: [HTTPCookie] = []

    override func setUp() {
        super.setUp()
        PictureServer.reset()
        library = FakePhotoLibrary()
        cookies = [cookie("session"), cookie("elsewhere", domain: "evil.example")]
    }

    private func makeSaves() -> PhotoSaves {
        PhotoSaves(library: library, cookies: { [cookies] done in done(cookies) }, configuration: {
            let configuration = PhotoSave.sessionConfiguration()
            configuration.protocolClasses = [PictureServer.self]
            return configuration
        })
    }

    private func save(_ saves: PhotoSaves, _ address: String = attachment, name: String = "图片.gif", type: String = "image/gif") -> PhotoSave.Outcome? {
        let answered = expectation(description: "answered")
        var outcomes: [PhotoSave.Outcome] = []
        saves.save(url: URL(string: address)!, name: name, type: type) {
            outcomes.append($0)
            answered.fulfill()
        }
        wait(for: [answered], timeout: 10)
        XCTAssertEqual(outcomes.count, 1)
        return outcomes.first
    }

    /// The file Photos gets is the very file served (an animated GIF stays one), under the page's name; the session's
    /// only cookie is the web view's own for this site; the private copy is gone afterwards.
    func testASavedPictureIsTheServedFileUnchanged() throws {
        let gif = try XCTUnwrap(Pictures.encoded(.gif, frames: 3))
        PictureServer.serve(gif, type: "image/gif")
        let saves = makeSaves()
        XCTAssertEqual(save(saves), .saved)
        XCTAssertEqual(library.added.count, 1)
        XCTAssertEqual(library.added.first?.bytes, gif)
        XCTAssertEqual(library.added.first?.name, "图片.gif")
        XCTAssertEqual(library.added.first?.type, .gif)
        XCTAssertEqual(PictureServer.requests.count, 1)
        XCTAssertEqual(PictureServer.requests.first?.url?.absoluteString, attachment)
        XCTAssertEqual(PictureServer.requests.first?.httpMethod, "GET")
        XCTAssertEqual(PictureServer.requests.first?.value(forHTTPHeaderField: "Cookie"), "session=v-session")
        let folder = try XCTUnwrap(library.added.first?.file.deletingLastPathComponent())
        XCTAssertTrue(folder.path.hasPrefix(PhotoSave.root.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path), "the private copy is removed")
        XCTAssertTrue(saves.underway.isEmpty)
        XCTAssertEqual(library.questions, 0, "permission was already given")
    }

    func testARedirectIsNeverFollowed() throws {
        PictureServer.reply = .init(status: 302, type: "image/gif", body: Data(), redirect: URL(string: original))
        XCTAssertEqual(save(makeSaves()), .download)
        XCTAssertEqual(PictureServer.requests.map { $0.url?.absoluteString }, [attachment], "only the address asked")
        XCTAssertTrue(library.added.isEmpty)
    }

    func testAFailedOrIncompleteDownloadSavesNothing() throws {
        let gif = try XCTUnwrap(Pictures.encoded(.gif))
        for reply in [PictureServer.Reply(status: 404, type: "application/json", body: Data("{}".utf8)),
                      PictureServer.Reply(status: 401, type: "application/json", body: Data()),
                      PictureServer.Reply(status: 200, type: "image/gif", body: gif, length: gif.count + 100)] {
            PictureServer.reset()
            PictureServer.reply = reply
            XCTAssertEqual(save(makeSaves()), .download, "status \(reply.status)")
        }
        XCTAssertTrue(library.added.isEmpty)
    }

    func testAPictureOfAnotherTypeOrNoPictureIsUnreadable() throws {
        let png = try XCTUnwrap(Pictures.encoded(.png))
        PictureServer.serve(png, type: "image/png")
        XCTAssertEqual(save(makeSaves(), type: "image/gif"), .unreadable, "the service says png, the page asked gif")
        PictureServer.serve(png, type: "image/gif")
        XCTAssertEqual(save(makeSaves(), type: "image/gif"), .unreadable, "the bytes are a png")
        PictureServer.serve(Data("not a picture".utf8), type: "image/gif")
        XCTAssertEqual(save(makeSaves(), type: "image/gif"), .unreadable)
        XCTAssertTrue(library.added.isEmpty)
    }

    func testWithoutPermissionNothingIsFetched() throws {
        PictureServer.serve(try XCTUnwrap(Pictures.encoded(.gif)), type: "image/gif")
        for status in [PHAuthorizationStatus.denied, .restricted] {
            library.addStatus = status
            XCTAssertEqual(save(makeSaves()), .denied)
        }
        XCTAssertEqual(library.questions, 0, "asked only while undetermined")
        XCTAssertTrue(PictureServer.requests.isEmpty)
    }

    func testTheFirstSaveAsksOnce() throws {
        PictureServer.serve(try XCTUnwrap(Pictures.encoded(.gif)), type: "image/gif")
        library.addStatus = .notDetermined
        library.answer = .denied
        XCTAssertEqual(save(makeSaves()), .denied)
        XCTAssertTrue(PictureServer.requests.isEmpty)

        library.addStatus = .notDetermined
        library.answer = .authorized
        let saves = makeSaves()
        XCTAssertEqual(save(saves), .saved)
        XCTAssertEqual(save(saves, original), .saved)
        XCTAssertEqual(library.questions, 2, "once per undetermined state, not per save")
    }

    func testAWriteRefusedByPhotosIsDeniedOrFailed() throws {
        PictureServer.serve(try XCTUnwrap(Pictures.encoded(.gif)), type: "image/gif")
        library.writeError = PHPhotosError(.accessUserDenied)
        XCTAssertEqual(save(makeSaves()), .denied)
        library.writeError = PHPhotosError(.invalidResource)
        XCTAssertEqual(save(makeSaves()), .failed)
        let leftovers = (try? FileManager.default.contentsOfDirectory(atPath: PhotoSave.root.path)) ?? []
        XCTAssertTrue(leftovers.isEmpty, "\(leftovers.count) folders left")
    }

    /// The same picture twice at once, or a second save while the system is still asking: `busy`, at once.
    func testBusy() throws {
        PictureServer.serve(try XCTUnwrap(Pictures.encoded(.gif)), type: "image/gif")
        library.addStatus = .notDetermined
        library.holdQuestion = true
        let saves = makeSaves()
        var first: PhotoSave.Outcome?
        let firstAnswered = expectation(description: "first answered")
        saves.save(url: URL(string: attachment)!, name: "a.gif", type: "image/gif") {
            first = $0
            firstAnswered.fulfill()
        }
        XCTAssertNil(first)
        XCTAssertEqual(save(saves, original), .busy, "the question is still open")
        XCTAssertEqual(save(saves, attachment), .busy, "the same picture")
        library.release()
        wait(for: [firstAnswered], timeout: 10)
        XCTAssertEqual(first, .saved)
        XCTAssertEqual(library.questions, 1)
        XCTAssertEqual(library.added.count, 1)
    }
}

/// Small pictures as their own formats write them.
enum Pictures {
    static func encoded(_ type: UTType, frames: Int = 1) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, type.identifier as CFString, frames, nil) else { return nil }
        for frame in 0..<frames {
            let context = CGContext(data: nil, width: 8, height: 6, bitsPerComponent: 8, bytesPerRow: 0,
                                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
            context.setFillColor(CGColor(red: CGFloat(frame) / CGFloat(frames), green: 0.4, blue: 0.8, alpha: 1))
            context.fill(CGRect(x: 0, y: 0, width: 8, height: 6))
            let properties: [CFString: Any] = type == .gif ? [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFDelayTime: 0.1]] : [:]
            CGImageDestinationAddImage(destination, context.makeImage()!, properties as CFDictionary)
        }
        guard CGImageDestinationFinalize(destination) else { return nil }
        return data as Data
    }
}

/// Photos as a save sees it.
final class FakePhotoLibrary: PhotoLibraryAdding {
    var addStatus: PHAuthorizationStatus = .authorized
    var answer: PHAuthorizationStatus = .authorized
    var questions = 0
    var holdQuestion = false
    private var held: (() -> Void)?
    var writeError: Error?
    private let lock = NSLock()
    private var _added: [(file: URL, name: String, type: UTType, bytes: Data)] = []
    var added: [(file: URL, name: String, type: UTType, bytes: Data)] { lock.withLock { _added } }

    func requestAddAccess(_ completion: @escaping (PHAuthorizationStatus) -> Void) {
        questions += 1
        let answer = answer
        let give = { [weak self] in
            self?.addStatus = answer
            completion(answer)
        }
        if holdQuestion { held = give } else { DispatchQueue.global().async(execute: give) }
    }

    func release() {
        held?()
        held = nil
    }

    func add(file: URL, name: String, type: UTType, completion: @escaping (Result<Void, Error>) -> Void) {
        let bytes = (try? Data(contentsOf: file)) ?? Data()
        lock.withLock { _added.append((file, name, type, bytes)) }
        let error = writeError
        DispatchQueue.global().async { completion(error.map { .failure($0) } ?? .success(())) }
    }
}

/// The site, for a save's own session only (`protocolClasses`): answers every request with `reply` and records it.
final class PictureServer: URLProtocol {
    struct Reply {
        var status = 200
        var type: String? = "image/gif"
        var body = Data()
        var redirect: URL?
        /// A Content-Length other than the body's (a cut-off download).
        var length: Int?
    }

    private static let lock = NSLock()
    private static var _reply = Reply()
    private static var _requests: [URLRequest] = []
    static var reply: Reply {
        get { lock.withLock { _reply } }
        set { lock.withLock { _reply = newValue } }
    }
    static var requests: [URLRequest] { lock.withLock { _requests } }

    static func reset() {
        lock.withLock {
            _reply = Reply()
            _requests = []
        }
    }

    static func serve(_ body: Data, type: String) {
        reply = Reply(status: 200, type: type, body: body)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lock.withLock { Self._requests.append(request) }
        let reply = Self.reply
        var headers = ["Content-Length": String(reply.length ?? reply.body.count)]
        if let type = reply.type { headers["Content-Type"] = type }
        if let redirect = reply.redirect { headers["Location"] = redirect.absoluteString }
        let response = HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: headers)!
        if let redirect = reply.redirect {
            client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: redirect), redirectResponse: response)
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: reply.body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

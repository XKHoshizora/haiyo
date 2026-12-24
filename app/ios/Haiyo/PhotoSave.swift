import Foundation
import ImageIO
import Photos
import UIKit
import UniformTypeIdentifiers

/// `photo.save` (docs/design/2026-12-13-photo-save-bridge.md; the owner's go-ahead 2026-12-13): the viewer's 保存图片
/// and 下载原图 put the picture straight into Photos instead of the share sheet, and the page says whether it worked.
/// The page sends only the picture's address, a name and a type. The shell checks the address itself, fetches the
/// file with the web view's own sign-in, checks it is the picture it claims to be, and adds the file unchanged (a GIF
/// keeps its animation). It asks only to add photos, never to read the library, and nothing about the picture (its
/// address, its name, the cookies, the file) reaches the log.
enum PhotoSave {
    /// The types the page may name, as ImageIO and Photos call them.
    static let types: [String: UTType] = [
        "image/jpeg": .jpeg, "image/png": .png, "image/webp": .webP, "image/gif": .gif,
    ]
    static let maxNameUnits = 255
    /// A download not finished by then is given up (`download`): the page waits ten minutes, so the answer still
    /// reaches it.
    static let downloadLimit: TimeInterval = 9 * 60
    /// Downloads waiting for Photos, one folder each; removed after every save and at launch.
    static let root = FileManager.default.temporaryDirectory.appendingPathComponent("photo-save", isDirectory: true)

    /// The one answer of a save.
    enum Outcome: String, Equatable {
        /// Photos has the picture.
        case saved
        /// No permission to add photos (asked and refused, refused earlier, restricted, or refused at the write).
        case denied
        /// The same picture is already on its way, or the permission question is still open.
        case busy
        /// The download failed, was redirected, or was not one whole 200 response.
        case download
        /// Not a picture, or not of the type asked.
        case unreadable
        /// Anything else: the file could not be kept, or Photos did not take it.
        case failed

        /// The page's one field.
        var reply: [String: Any] {
            switch self {
            case .saved: return ["saved": true]
            case .denied: return ["denied": true]
            default: return ["error": rawValue]
            }
        }
    }

    // MARK: What the page sends

    /// The address of one of the two files the viewer saves, on the shell's own origin, or nil. The raw text must be
    /// exactly `https://<host>` followed by `/api/attachments/<uuid>` or `/api/pictures/<uuid>/original`, compared byte
    /// for byte: credentials, a port, escapes, dot segments, backslashes, a query, a fragment, the service's optional
    /// file name or anything else after the id are refused before a cookie is read or a request is made.
    static func address(_ raw: String, config: ShellConfig) -> URL? {
        let bytes = Array(raw.utf8)
        let origin = Array("https://\(config.host)".utf8)
        guard bytes.starts(with: origin) else { return nil }
        let path = bytes[origin.count...]
        let attachment = Array("/api/attachments/".utf8)
        let picture = Array("/api/pictures/".utf8)
        let original = Array("/original".utf8)
        let id: ArraySlice<UInt8>
        if path.starts(with: attachment) {
            id = path.dropFirst(attachment.count)
        } else if path.starts(with: picture), path.count == picture.count + 36 + original.count, path.suffix(original.count).elementsEqual(original) {
            id = path.dropFirst(picture.count).prefix(36)
        } else {
            return nil
        }
        guard isUUID(id), let url = URL(string: raw), config.isOwnOrigin(url) else { return nil }
        return url
    }

    /// 8-4-4-4-12 hexadecimal digits (either case, as the page accepts them), nothing else.
    static func isUUID<C: Collection>(_ bytes: C) -> Bool where C.Element == UInt8 {
        guard bytes.count == 36 else { return false }
        for (index, byte) in bytes.enumerated() {
            if [8, 13, 18, 23].contains(index) {
                guard byte == UInt8(ascii: "-") else { return false }
            } else {
                guard (48...57).contains(byte) || (65...70).contains(byte) || (97...102).contains(byte) else { return false }
            }
        }
        return true
    }

    /// The page's rule (`SAVE_NAME` in shell/bridge.js): 1–255 UTF-16 units, not blank, not starting with a dot, and no
    /// slash, backslash or control character (U+0000–001F, U+007F) anywhere. Photos gets it only as the original name.
    static func isValidName(_ name: String) -> Bool {
        let units = Array(name.utf16)
        guard (1...maxNameUnits).contains(units.count), units[0] != 0x2E /* . */ else { return false }
        guard !units.contains(where: { $0 == 0x2F /* / */ || $0 == 0x5C /* \\ */ || $0 < 0x20 || $0 == 0x7F }) else { return false }
        return !name.trimmingCharacters(in: blank).isEmpty
    }

    /// What JavaScript's `trim()` removes: white space, line ends and the byte-order mark.
    private static let blank = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{FEFF}"))

    // MARK: The request

    /// The web view's cookies that a request to `url` carries: not expired; the domain as set (a cookie set without
    /// Domain is kept as its exact host, one with Domain has a leading dot and covers the hosts under it); the path and
    /// Secure as RFC 6265 says; HttpOnly ones included. Longer paths first, as browsers send them.
    static func cookies(_ all: [HTTPCookie], for url: URL, now: Date = Date()) -> [HTTPCookie] {
        guard let host = url.host?.lowercased(), !host.isEmpty else { return [] }
        let secure = url.scheme?.lowercased() == "https"
        let path = url.path(percentEncoded: true)
        return all.filter { cookie in
            if let expires = cookie.expiresDate, expires <= now { return false }
            if cookie.isSecure, !secure { return false }
            return domainMatches(cookie.domain, host: host) && pathMatches(cookie.path, path: path.isEmpty ? "/" : path)
        }
        .sorted { $0.path.utf8.count > $1.path.utf8.count }
    }

    static func domainMatches(_ domain: String, host: String) -> Bool {
        let domain = domain.lowercased()
        guard domain.hasPrefix(".") else { return domain == host }
        let parent = domain.dropFirst()
        return !parent.isEmpty && (host == parent || host.hasSuffix("." + parent))
    }

    static func pathMatches(_ cookiePath: String, path: String) -> Bool {
        let cookiePath = cookiePath.isEmpty ? "/" : cookiePath
        if path == cookiePath { return true }
        guard path.hasPrefix(cookiePath) else { return false }
        return cookiePath.hasSuffix("/") || path.dropFirst(cookiePath.count).hasPrefix("/")
    }

    /// A session of its own for each save: no shared cookies, cache or credentials, and nothing it receives is kept.
    static func sessionConfiguration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        configuration.timeoutIntervalForResource = downloadLimit
        return configuration
    }

    /// A plain GET carrying just those cookies.
    static func request(_ url: URL, cookies: [HTTPCookie]) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.httpShouldHandleCookies = false
        for (field, value) in HTTPCookie.requestHeaderFields(with: cookies) {
            request.setValue(value, forHTTPHeaderField: field)
        }
        return request
    }

    // MARK: What came back

    /// The whole file from the very address asked: status 200 there (a redirect is never followed, so it arrives as
    /// its own 3xx) and as many bytes as announced, when announced.
    static func isWholeFile(_ response: URLResponse?, url: URL, expected: Int64, received: Int64) -> Bool {
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.url?.absoluteString == url.absoluteString else { return false }
        return expected <= 0 || received == expected
    }

    /// The service names the type it kept; it must be the one the page asked for.
    static func typeMatches(_ response: URLResponse?, type: String) -> Bool {
        response?.mimeType?.lowercased() == type
    }

    /// The file is a complete picture of `type` as ImageIO reads it (its own bytes, not its name), with a size.
    static func isPicture(at file: URL, type: String) -> Bool {
        guard let expected = types[type],
              let source = CGImageSourceCreateWithURL(file as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetStatus(source) == .statusComplete,
              let found = CGImageSourceGetType(source).flatMap({ UTType($0 as String) }), found == expected,
              CGImageSourceGetCount(source) > 0,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int, width > 0, height > 0
        else { return false }
        return true
    }

    /// A write Photos refused for want of permission is `denied`; anything else `failed`.
    static func outcome(writeError error: Error) -> Outcome {
        if let photos = error as? PHPhotosError, [.accessUserDenied, .accessRestricted].contains(photos.code) { return .denied }
        return .failed
    }
}

/// What a save asks of Photos: add-only access and one write. Tests use a fake.
protocol PhotoLibraryAdding: AnyObject {
    var addStatus: PHAuthorizationStatus { get }
    /// The system's question; `completion` may run on any queue.
    func requestAddAccess(_ completion: @escaping (PHAuthorizationStatus) -> Void)
    /// Adds the file as a new photo; `completion` may run on any queue, after Photos is done with the file.
    func add(file: URL, name: String, type: UTType, completion: @escaping (Result<Void, Error>) -> Void)
}

final class SystemPhotoLibrary: PhotoLibraryAdding {
    var addStatus: PHAuthorizationStatus { PHPhotoLibrary.authorizationStatus(for: .addOnly) }

    func requestAddAccess(_ completion: @escaping (PHAuthorizationStatus) -> Void) {
        PHPhotoLibrary.requestAuthorization(for: .addOnly, handler: completion)
    }

    /// The original file as the photo's resource (its format and animation kept), the page's name only as its
    /// original file name.
    func add(file: URL, name: String, type: UTType, completion: @escaping (Result<Void, Error>) -> Void) {
        PHPhotoLibrary.shared().performChanges({
            let options = PHAssetResourceCreationOptions()
            options.originalFilename = name
            options.contentType = type
            PHAssetCreationRequest.forAsset().addResource(with: .photo, fileURL: file, options: options)
        }, completionHandler: { success, error in
            completion(success ? .success(()) : .failure(error ?? CocoaError(.fileWriteUnknown)))
        })
    }
}

/// The saves under way, at most one per address. Main queue. The view controller owns one.
final class PhotoSaves {
    private let library: PhotoLibraryAdding
    /// The web view's cookies, read again for every save.
    private let readCookies: (@escaping ([HTTPCookie]) -> Void) -> Void
    private let configuration: () -> URLSessionConfiguration
    private(set) var underway: Set<String> = []
    private var downloads: [String: PhotoDownload] = [:]
    private var asking = false

    init(
        library: PhotoLibraryAdding,
        cookies: @escaping (@escaping ([HTTPCookie]) -> Void) -> Void,
        configuration: @escaping () -> URLSessionConfiguration = PhotoSave.sessionConfiguration
    ) {
        self.library = library
        self.readCookies = cookies
        self.configuration = configuration
    }

    /// Permission first (asked only while undetermined), then the cookies, the download and the write. Answers once.
    func save(url: URL, name: String, type: String, completion: @escaping (PhotoSave.Outcome) -> Void) {
        let key = url.absoluteString
        guard let uti = PhotoSave.types[type] else {
            completion(.failed)
            return
        }
        guard !underway.contains(key) else {
            Self.log(.busy)
            completion(.busy)
            return
        }
        underway.insert(key)
        let finish: (PhotoSave.Outcome) -> Void = { [weak self] outcome in
            self?.underway.remove(key)
            self?.downloads[key] = nil
            completion(outcome)
        }
        access { [weak self] access in
            switch access {
            case .busy, .denied:
                let outcome: PhotoSave.Outcome = access == .busy ? .busy : .denied
                Self.log(outcome)
                finish(outcome)
            case .allowed:
                guard let self else { return finish(.failed) }
                self.readCookies { [weak self] all in
                    guard let self else { return finish(.failed) }
                    let download = PhotoDownload(
                        url: url, name: name, type: type, uti: uti, cookies: PhotoSave.cookies(all, for: url),
                        library: self.library, configuration: self.configuration()
                    ) { outcome in
                        DispatchQueue.main.async { finish(outcome) }
                    }
                    self.downloads[key] = download
                    download.start()
                }
            }
        }
    }

    private enum Access { case allowed, denied, busy }

    /// Add access as Photos has it; the system asks only while undetermined, and one question at a time.
    private func access(_ then: @escaping (Access) -> Void) {
        switch library.addStatus {
        case .authorized, .limited:
            then(.allowed)
        case .notDetermined:
            guard !asking else { return then(.busy) }
            asking = true
            library.requestAddAccess { status in
                DispatchQueue.main.async { [weak self] in
                    self?.asking = false
                    then(status == .authorized || status == .limited ? .allowed : .denied)
                }
            }
        default:
            then(.denied)
        }
    }

    /// The outcome only, with the HTTP status and an error's domain and code when there was one.
    static func log(_ outcome: PhotoSave.Outcome, status: Int = 0, error: Error? = nil) {
        let fields: [(String, ShellLog.Field)] = [("status", .count(status)), ("error", .error(error))]
        switch outcome {
        case .saved: ShellLog.note("photo-save-saved", fields[0], fields[1])
        case .denied: ShellLog.note("photo-save-denied", fields[0], fields[1])
        case .busy: ShellLog.note("photo-save-busy", fields[0], fields[1])
        case .download: ShellLog.note("photo-save-download", fields[0], fields[1])
        case .unreadable: ShellLog.note("photo-save-unreadable", fields[0], fields[1])
        case .failed: ShellLog.note("photo-save-failed", fields[0], fields[1])
        }
    }
}

/// One save's download and write: streams the file to disk with its own session, keeps it in a private folder until
/// Photos is done with it, removes the folder whatever happens, and answers once. Runs on its session's queue.
final class PhotoDownload: NSObject, URLSessionDownloadDelegate {
    private let url: URL
    private let name: String
    private let type: String
    private let uti: UTType
    private let cookies: [HTTPCookie]
    private let library: PhotoLibraryAdding
    private let configuration: URLSessionConfiguration
    private var completion: ((PhotoSave.Outcome) -> Void)?
    private var folder: URL?
    private var file: URL?
    private var redirected = false

    init(url: URL, name: String, type: String, uti: UTType, cookies: [HTTPCookie], library: PhotoLibraryAdding,
         configuration: URLSessionConfiguration, completion: @escaping (PhotoSave.Outcome) -> Void) {
        self.url = url
        self.name = name
        self.type = type
        self.uti = uti
        self.cookies = cookies
        self.library = library
        self.configuration = configuration
        self.completion = completion
    }

    func start() {
        let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
        session.downloadTask(with: PhotoSave.request(url, cookies: cookies)).resume()
    }

    /// Never followed, even on this site: the redirect's own response ends the download (`download`).
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        redirected = true
        completionHandler(nil)
    }

    /// The system removes `location` when this returns: the file moves to a folder of this save's own.
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        let folder = PhotoSave.root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        self.folder = folder
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let file = folder.appendingPathComponent("picture").appendingPathExtension(uti.preferredFilenameExtension ?? "image")
            try FileManager.default.moveItem(at: location, to: file)
            self.file = file
        } catch {
            file = nil
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        session.finishTasksAndInvalidate()
        let status = (task.response as? HTTPURLResponse)?.statusCode ?? 0
        guard error == nil, !redirected,
              PhotoSave.isWholeFile(task.response, url: url, expected: task.countOfBytesExpectedToReceive, received: task.countOfBytesReceived)
        else { return finish(.download, status: status, error: error) }
        guard let file else { return finish(.failed, status: status) }
        guard PhotoSave.typeMatches(task.response, type: type), PhotoSave.isPicture(at: file, type: type) else {
            return finish(.unreadable, status: status)
        }
        library.add(file: file, name: name, type: uti) { [self] result in
            switch result {
            case .success: finish(.saved, status: status)
            case let .failure(error): finish(PhotoSave.outcome(writeError: error), status: status, error: error)
            }
        }
    }

    private func finish(_ outcome: PhotoSave.Outcome, status: Int, error: Error? = nil) {
        if let folder { try? FileManager.default.removeItem(at: folder) }
        PhotoSaves.log(outcome, status: status, error: error)
        let completion = completion
        self.completion = nil
        completion?(outcome)
    }
}

/// Background time for one piece of work, ended once (by the work or when iOS takes the time back).
final class BackgroundTime {
    private var id = UIBackgroundTaskIdentifier.invalid

    init(name: String) {
        id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in self?.end() }
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}

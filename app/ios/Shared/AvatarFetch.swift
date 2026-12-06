import Foundation
import ImageIO
import UniformTypeIdentifiers

/// An avatar for a notification, redrawn small: at most 256 px, upright, as a PNG with no metadata of the original.
enum AvatarImage {
    static let maxBytes = 1_048_576
    static let maxPixel = 256

    static func png(from data: Data, maxPixel: Int = AvatarImage.maxPixel) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int, width > 0, height > 0
        else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: min(maxPixel, max(width, height)),
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        let out = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, nil)
        return CGImageDestinationFinalize(destination) ? out as Data : nil
    }
}

/// Fetches an avatar for a notification: no cookies, no cache, no redirect followed, at most `AvatarImage.maxBytes`, a
/// picture only (`image/*`, and ImageIO reads it). The link is the service's signed one, so nothing of the person's
/// session is needed. Any failure is no avatar.
struct AvatarFetch {
    static let requestTimeout: TimeInterval = 8

    let session: URLSession

    static func makeSession(protocolClasses: [AnyClass]? = nil) -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = requestTimeout
        configuration.timeoutIntervalForResource = requestTimeout + 2
        configuration.waitsForConnectivity = false
        if let protocolClasses { configuration.protocolClasses = protocolClasses }
        return URLSession(configuration: configuration, delegate: RedirectRefusal(), delegateQueue: nil)
    }

    func png(from url: URL?) async -> Data? {
        guard let url else { return nil }
        do {
            let (bytes, response) = try await session.bytes(from: url)
            // The type the server said (not the one the URL system would sniff from the bytes).
            guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                  http.value(forHTTPHeaderField: "Content-Type")?.lowercased().hasPrefix("image/") == true,
                  http.expectedContentLength <= Int64(AvatarImage.maxBytes)
            else { return nil }
            var data = Data()
            for try await byte in bytes {
                data.append(byte)
                if data.count > AvatarImage.maxBytes { return nil }
            }
            return AvatarImage.png(from: data)
        } catch {
            return nil
        }
    }
}

/// The link points at the image itself: a redirect is not followed (its answer, a 3xx, is then no avatar).
private final class RedirectRefusal: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

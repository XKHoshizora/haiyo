import ImageIO
import PhotosUI
import UIKit
import UniformTypeIdentifiers

/// `photo.pick`: one photo from the library for the avatar editor (the owner's request, 2026-12-05). WebKit's own file
/// panel takes a single photo through a second 「已选择1张照片」 page on iOS 27 (Safari too); the system picker shown by
/// the shell with a limit of one closes at the tap. The page gets a JPEG turned upright, no larger than `maxPixel` on
/// its long side, carrying nothing of the original's metadata (no location, no date, no camera). The picker needs no
/// photo-library permission: the app sees only the photo the person picks.
enum PhotoPick {
    static let defaultMaxPixel = 2048
    static let maxPixelRange = 256...4096
    static let jpegQuality = 0.9
    static let maxNameLength = 100

    enum Failure: String {
        /// The picker is already up (or something else is shown over the page).
        case busy
        /// The photo could not be read or converted.
        case unreadable
    }

    static let cancelled: [String: Any] = ["cancelled": true]

    static func failure(_ failure: Failure) -> [String: Any] { ["error": failure.rawValue] }

    static func reply(name: String, jpeg: Data) -> [String: Any] {
        ["name": name, "type": "image/jpeg", "data": jpeg.base64EncodedString()]
    }

    /// The picture in `data` (any format ImageIO reads: HEIC, JPEG, PNG, …) as a JPEG, or nil when it is not one.
    static func jpeg(from data: Data, maxPixel: Int) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        return jpeg(from: source, maxPixel: maxPixel)
    }

    static func jpeg(fromFileAt url: URL, maxPixel: Int) -> Data? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        return jpeg(from: source, maxPixel: maxPixel)
    }

    /// Decoded straight at the size asked (never larger than the picture), the EXIF orientation applied; written as a
    /// new JPEG with no properties but its quality, so no metadata of the original goes with it.
    private static func jpeg(from source: CGImageSource, maxPixel: Int) -> Data? {
        guard CGImageSourceGetCount(source) > 0,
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
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: jpegQuality] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return data as Data
    }

    /// The photo's own name with `.jpg` (the last path part only, no control characters, at most 100 characters
    /// before the extension), or `photo.jpg`.
    static func fileName(suggested: String?) -> String {
        var base = (suggested ?? "").components(separatedBy: "/").last ?? ""
        base = String(base.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) })
        if let dot = base.lastIndex(of: ".") { base = String(base[..<dot]) }
        base = String(base.prefix(maxNameLength)).trimmingCharacters(in: .whitespaces)
        return (base.isEmpty ? "photo" : base) + ".jpg"
    }
}

/// One `photo.pick`: shows the system picker (one photo, pictures only) and answers once: the photo, `cancelled`, or
/// `{ error: "unreadable" }`. Main queue; the photo is read and converted off it.
final class PhotoPicker: NSObject, PHPickerViewControllerDelegate {
    private let maxPixel: Int
    private var completion: (([String: Any]) -> Void)?

    init(maxPixel: Int, completion: @escaping ([String: Any]) -> Void) {
        self.maxPixel = maxPixel
        self.completion = completion
    }

    func present(from presenter: UIViewController) {
        var configuration = PHPickerConfiguration()
        configuration.selectionLimit = 1
        configuration.filter = .images
        configuration.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: configuration)
        picker.delegate = self
        presenter.present(picker, animated: true)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard let provider = results.first?.itemProvider else {
            finish(PhotoPick.cancelled, chosen: false)
            return
        }
        guard provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) else {
            finish(PhotoPick.failure(.unreadable), chosen: true)
            return
        }
        let name = PhotoPick.fileName(suggested: provider.suggestedName)
        let maxPixel = maxPixel
        // The file exists only until the handler returns: it is converted there, off the main queue.
        provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { [weak self] url, _ in
            let jpeg = url.flatMap { PhotoPick.jpeg(fromFileAt: $0, maxPixel: maxPixel) }
            DispatchQueue.main.async {
                self?.finish(jpeg.map { PhotoPick.reply(name: name, jpeg: $0) } ?? PhotoPick.failure(.unreadable), chosen: true)
            }
        }
    }

    private func finish(_ reply: [String: Any], chosen: Bool) {
        guard let completion else { return }
        self.completion = nil
        ShellLog.note("photo-pick", ("chosen", .flag(chosen)), ("read", .flag(reply["data"] != nil)))
        completion(reply)
    }
}

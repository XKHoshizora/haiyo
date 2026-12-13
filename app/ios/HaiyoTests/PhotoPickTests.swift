import ImageIO
import UIKit
import UniformTypeIdentifiers
import XCTest
@testable import Haiyo

/// `photo.pick` (the avatar editor's photo, owner's request 2026-12-05): WebKit's own file panel takes a single photo
/// through a second 「已选择1张照片」 page on iOS 27, the shell's own picker closes at the tap. What it hands the page is
/// a JPEG turned upright, no larger than asked, with nothing of the original's metadata (no location).
final class PhotoPickTests: XCTestCase {
    private let red = (r: 230, g: 20, b: 20)
    private let blue = (r: 20, g: 40, b: 230)

    /// A picture `width` × `height` as stored: blue, with the top-left quarter red.
    private func picture(width: Int, height: Int) -> CGImage {
        let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        context.setFillColor(CGColor(red: CGFloat(blue.r) / 255, green: CGFloat(blue.g) / 255, blue: CGFloat(blue.b) / 255, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.setFillColor(CGColor(red: CGFloat(red.r) / 255, green: CGFloat(red.g) / 255, blue: CGFloat(red.b) / 255, alpha: 1))
        // CGContext's origin is bottom-left: the stored image's top-left quarter.
        context.fill(CGRect(x: 0, y: height / 2, width: width / 2, height: height - height / 2))
        return context.makeImage()!
    }

    /// `image` encoded as `type` with an EXIF orientation and a GPS position, as a phone's photo carries them.
    private func encoded(_ image: CGImage, type: UTType, orientation: Int) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil) else { return nil }
        let properties: [CFString: Any] = [
            kCGImagePropertyOrientation: orientation,
            kCGImagePropertyGPSDictionary: [
                kCGImagePropertyGPSLatitude: 35.6812, kCGImagePropertyGPSLatitudeRef: "N",
                kCGImagePropertyGPSLongitude: 139.7671, kCGImagePropertyGPSLongitudeRef: "E",
            ],
            kCGImagePropertyExifDictionary: [kCGImagePropertyExifDateTimeOriginal: "2026:12:05 09:00:00", kCGImagePropertyExifLensModel: "Lens"],
            kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFMake: "Maker", kCGImagePropertyTIFFModel: "Phone"],
        ]
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return data as Data
    }

    private func decoded(_ data: Data) throws -> (image: CGImage, type: String, properties: [CFString: Any]) {
        let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] ?? [:]
        return (image, CGImageSourceGetType(source) as String? ?? "", properties)
    }

    /// The colour at `(x, y)` from the top-left, as the picture is shown.
    private func color(_ image: CGImage, x: Int, y: Int) -> (r: Int, g: Int, b: Int) {
        var pixel = [UInt8](repeating: 0, count: 4)
        let context = CGContext(data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        context.draw(image, in: CGRect(x: -x, y: y - image.height + 1, width: image.width, height: image.height))
        return (Int(pixel[0]), Int(pixel[1]), Int(pixel[2]))
    }

    private func isRed(_ c: (r: Int, g: Int, b: Int)) -> Bool { c.r > 180 && c.b < 90 }
    private func isBlue(_ c: (r: Int, g: Int, b: Int)) -> Bool { c.b > 180 && c.r < 90 }

    /// A photo taken turned (EXIF orientation 6: shown turned a quarter clockwise) comes out upright, its long side
    /// at the limit, as a JPEG without the position, the date or any orientation tag.
    func testAPhotoComesOutUprightScaledAndWithoutItsMetadata() throws {
        let source = try XCTUnwrap(encoded(picture(width: 3000, height: 1000), type: .jpeg, orientation: 6))
        let jpeg = try XCTUnwrap(PhotoPick.jpeg(from: source, maxPixel: 2048))
        let out = try decoded(jpeg)
        XCTAssertEqual(out.type, UTType.jpeg.identifier)
        XCTAssertEqual(out.image.height, 2048)
        XCTAssertEqual(out.image.width, 683, accuracy: 1)
        // Stored top-left → shown top-right once turned.
        XCTAssertTrue(isRed(color(out.image, x: 600, y: 200)), "\(color(out.image, x: 600, y: 200))")
        XCTAssertTrue(isBlue(color(out.image, x: 100, y: 200)))
        XCTAssertTrue(isBlue(color(out.image, x: 600, y: 1800)))
        XCTAssertNil(out.properties[kCGImagePropertyGPSDictionary], "the position must not leave the device")
        XCTAssertNil(out.properties[kCGImagePropertyTIFFDictionary], "nor the camera")
        // ImageIO writes only the colour space and the size into a new JPEG's Exif.
        let exif = Set((out.properties[kCGImagePropertyExifDictionary] as? [String: Any] ?? [:]).keys)
        XCTAssertTrue(exif.isSubset(of: ["ColorSpace", "PixelXDimension", "PixelYDimension"]), "\(exif)")
        XCTAssertEqual(out.properties[kCGImagePropertyOrientation] as? Int ?? 1, 1)
    }

    /// An iPhone's HEIC photo is read and converted too (skipped where this machine cannot write HEIC to make one).
    func testAHEICPhotoIsConverted() throws {
        guard let source = encoded(picture(width: 1200, height: 900), type: .heic, orientation: 1) else {
            throw XCTSkip("HEIC cannot be written here")
        }
        let out = try decoded(try XCTUnwrap(PhotoPick.jpeg(from: source, maxPixel: 2048)))
        XCTAssertEqual(out.type, UTType.jpeg.identifier)
        XCTAssertEqual(out.image.width, 1200)
        XCTAssertEqual(out.image.height, 900)
        XCTAssertNil(out.properties[kCGImagePropertyGPSDictionary])
        XCTAssertTrue(isRed(color(out.image, x: 100, y: 100)))
    }

    /// A picture already within the limit keeps its size: nothing is enlarged.
    func testASmallPictureIsNotEnlarged() throws {
        let source = try XCTUnwrap(encoded(picture(width: 300, height: 200), type: .png, orientation: 1))
        let out = try decoded(try XCTUnwrap(PhotoPick.jpeg(from: source, maxPixel: 2048)))
        XCTAssertEqual(out.image.width, 300)
        XCTAssertEqual(out.image.height, 200)
    }

    func testWhatIsNotAPictureGivesNothing() {
        XCTAssertNil(PhotoPick.jpeg(from: Data("not a picture".utf8), maxPixel: 2048))
        XCTAssertNil(PhotoPick.jpeg(from: Data(), maxPixel: 2048))
    }

    /// The page gets the photo's own name as a .jpg, never a path or control characters, or `photo.jpg`.
    func testTheNameIsTheOwnNameAsJPEG() {
        XCTAssertEqual(PhotoPick.fileName(suggested: "IMG_0042"), "IMG_0042.jpg")
        XCTAssertEqual(PhotoPick.fileName(suggested: "IMG_0042.HEIC"), "IMG_0042.jpg")
        XCTAssertEqual(PhotoPick.fileName(suggested: "海边.png"), "海边.jpg")
        XCTAssertEqual(PhotoPick.fileName(suggested: "../../etc/passwd"), "passwd.jpg")
        XCTAssertEqual(PhotoPick.fileName(suggested: "a\u{0}b\nc"), "abc.jpg")
        XCTAssertEqual(PhotoPick.fileName(suggested: nil), "photo.jpg")
        XCTAssertEqual(PhotoPick.fileName(suggested: ""), "photo.jpg")
        XCTAssertEqual(PhotoPick.fileName(suggested: ".HEIC"), "photo.jpg")
        XCTAssertEqual(PhotoPick.fileName(suggested: String(repeating: "x", count: 300)), String(repeating: "x", count: 100) + ".jpg")
    }

    func testTheAnswers() throws {
        let jpeg = Data([0xFF, 0xD8, 0xFF, 0xD9])
        let reply = PhotoPick.reply(name: "IMG_0042.jpg", jpeg: jpeg)
        XCTAssertEqual(reply["name"] as? String, "IMG_0042.jpg")
        XCTAssertEqual(reply["type"] as? String, "image/jpeg")
        XCTAssertEqual(Data(base64Encoded: try XCTUnwrap(reply["data"] as? String)), jpeg)
        XCTAssertEqual(PhotoPick.cancelled["cancelled"] as? Bool, true)
        XCTAssertEqual(PhotoPick.failure(.unreadable)["error"] as? String, "unreadable")
        XCTAssertEqual(PhotoPick.failure(.busy)["error"] as? String, "busy")
    }

    /// The shell names the call in its `hello` reply; a page uses it only then (builds 4 and older do not have it).
    @MainActor
    func testHelloNamesTheCall() throws {
        let shell = ShellViewController(config: testConfig, initialPath: "/")
        shell.loadView()
        let answered = expectation(description: "hello answered")
        var reply: [String: Any] = [:]
        shell.bridgeHello(events: []) { value, _ in
            reply = value
            answered.fulfill()
        }
        wait(for: [answered], timeout: 3)
        XCTAssertEqual(reply["calls"] as? [String], ["photo.pick", "photo.save"])
    }

    /// A second request while the picker is up is refused with `busy`, not queued.
    @MainActor
    func testASecondPickWhileOneIsOpenIsBusy() {
        let shell = ShellViewController(config: testConfig, initialPath: "/")
        shell.loadView()
        var first: [String: Any]?
        shell.photoPicker = PhotoPicker(maxPixel: 2048) { first = $0 }
        var second: [String: Any]?
        shell.bridgePhotoPick(maxPixel: 2048) { second = $0 }
        XCTAssertEqual(second?["error"] as? String, "busy")
        XCTAssertNil(first)
    }
}

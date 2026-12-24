import UIKit
import XCTest
@testable import Haiyo

/// The app follows the phone's appearance, so the page's 外观 › 跟随系统 sees the phone's (`prefers-color-scheme`); the
/// status bar follows the page's own colour, so 浅色 and 深色 chosen against the phone keep it readable.
final class AppearanceTests: XCTestCase {
    func testTheAppDoesNotLockItsAppearance() throws {
        let url = try XCTUnwrap(Bundle.main.url(forResource: "Info", withExtension: "plist"))
        let info = try XCTUnwrap(PropertyListSerialization.propertyList(from: Data(contentsOf: url), format: nil) as? [String: Any])
        XCTAssertNil(info["UIUserInterfaceStyle"], "a locked style makes the page see light on a dark phone")
    }

    /// The launch screen, the cover before the first paint and the cannot-connect screen: the web's page colours.
    func testTheLaunchBackgroundHasALightAndADarkColour() throws {
        let colour = try XCTUnwrap(UIColor(named: "LaunchBackground", in: .main, compatibleWith: nil))
        XCTAssertEqual(rgb(colour.resolvedColor(with: UITraitCollection(userInterfaceStyle: .light))), [0xF4, 0xEF, 0xFD])
        XCTAssertEqual(rgb(colour.resolvedColor(with: UITraitCollection(userInterfaceStyle: .dark))), [0x12, 0x10, 0x20])
    }

    func testTheStatusBarFollowsThePagesThemeColour() {
        XCTAssertEqual(PageStatusBar.style(themeColor: hex(0x121020)), .lightContent, "the page's dark theme")
        XCTAssertEqual(PageStatusBar.style(themeColor: hex(0xF1EFFD)), .darkContent, "the page's light theme")
        XCTAssertEqual(PageStatusBar.style(themeColor: .black), .lightContent)
        XCTAssertEqual(PageStatusBar.style(themeColor: .white), .darkContent)
        XCTAssertEqual(PageStatusBar.style(themeColor: UIColor(displayP3Red: 0.1, green: 0.1, blue: 0.2, alpha: 1)), .lightContent)
    }

    func testWithoutAThemeColourTheStatusBarFollowsThePhone() {
        XCTAssertEqual(PageStatusBar.style(themeColor: nil), .default)
    }

    private func hex(_ value: Int) -> UIColor {
        UIColor(red: CGFloat(value >> 16 & 0xFF) / 255, green: CGFloat(value >> 8 & 0xFF) / 255,
                blue: CGFloat(value & 0xFF) / 255, alpha: 1)
    }

    private func rgb(_ colour: UIColor) -> [Int] {
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        colour.getRed(&red, green: &green, blue: &blue, alpha: &alpha)
        return [red, green, blue].map { Int(($0 * 255).rounded()) }
    }
}

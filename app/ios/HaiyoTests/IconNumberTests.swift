import UserNotifications
import XCTest
@testable import Haiyo

/// The number on the app icon (design 2026-12-12-app-icon-number): the page sets it with `badge.set` from its two tab
/// numbers; a push's `aps.badge` sets it while the app is not in front. While the app is in front, a push changes
/// nothing on screen and leaves the icon to the page (checked on the simulator, 2026-12-12: an alert with
/// `badge: 3` in the foreground showed no banner and left the icon as it was).
final class IconNumberTests: XCTestCase {
    func testInFrontAPushShowsNothingAndLeavesTheIconToThePage() {
        XCTAssertEqual(PushCenter.foregroundPresentation, [])
        XCTAssertFalse(PushCenter.foregroundPresentation.contains(.badge))
        XCTAssertFalse(PushCenter.foregroundPresentation.contains(.banner))
        XCTAssertFalse(PushCenter.foregroundPresentation.contains(.sound))
    }
}

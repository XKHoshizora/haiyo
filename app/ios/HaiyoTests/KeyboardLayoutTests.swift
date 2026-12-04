import UIKit
import WebKit
import XCTest
@testable import Haiyo

/// The web view ends where a docked keyboard begins (UIKit's keyboard layout guide, which moves with the keyboard's own
/// animation): the page sees a smaller view and WebKit has nothing to scroll into view. Measured before (2026-12-04):
/// WebKit scrolled the page by the keyboard's height with an animation while the page's own offset jumped at once,
/// and the page was drawn up to 400 pt out of place for a quarter to half a second.
@MainActor
final class KeyboardLayoutTests: XCTestCase {
    private func makeShell() -> ShellViewController {
        let shell = ShellViewController(config: testConfig, initialPath: "/")
        shell.loadView() // not `view`: viewDidLoad would load the site
        return shell
    }

    func testTheWebViewEndsAtTheTopOfADockedKeyboard() throws {
        let shell = makeShell()
        let root = try XCTUnwrap(shell.view)
        let guide = root.keyboardLayoutGuide
        let ties = root.constraints.filter {
            $0.isActive && $0.firstItem === shell.webView && $0.firstAttribute == .bottom
        }
        XCTAssertEqual(ties.count, 1)
        let tie = try XCTUnwrap(ties.first)
        XCTAssertTrue(tie.secondItem === guide)
        XCTAssertEqual(tie.secondAttribute, .top)
        XCTAssertEqual(tie.relation, .equal)
        XCTAssertEqual(tie.constant, 0)
    }

    /// A floating or split keyboard covers a corner of the page, not its bottom: the frame stays. And with no keyboard
    /// the page reaches the bottom edge (it pads itself with env(safe-area-inset-bottom)), not the safe area.
    func testOnlyADockedKeyboardMovesTheBottomAndNothingElseDoes() throws {
        let shell = makeShell()
        let guide = try XCTUnwrap(shell.view).keyboardLayoutGuide
        XCTAssertFalse(guide.followsUndockedKeyboard)
        XCTAssertFalse(guide.usesBottomSafeArea)
    }

    /// The cover, the cannot-connect screen and the layout observer still span the whole view.
    func testTheOtherLayersStillReachTheBottomEdge() throws {
        let shell = makeShell()
        let root = try XCTUnwrap(shell.view)
        let toRoot = root.constraints.filter {
            $0.isActive && $0.firstAttribute == .bottom && $0.secondItem === root && $0.secondAttribute == .bottom
        }
        XCTAssertEqual(toRoot.count, 3)
        XCTAssertFalse(toRoot.contains { $0.firstItem === shell.webView })
    }

    /// In a real window with a home indicator, and no keyboard up: the web view fills the window to its bottom edge.
    func testWithNoKeyboardTheWebViewFillsTheWindow() throws {
        let window = try XCTUnwrap(
            UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
        )
        let shell = makeShell()
        let root = try XCTUnwrap(shell.view)
        root.frame = window.bounds
        window.addSubview(root)
        defer { root.removeFromSuperview() }
        root.layoutIfNeeded()
        XCTAssertGreaterThan(root.safeAreaInsets.bottom, 0, "the test needs a device with a bottom safe area")
        XCTAssertEqual(shell.webView.frame, root.bounds)
    }
}

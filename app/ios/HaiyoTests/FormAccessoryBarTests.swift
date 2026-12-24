import ObjectiveC
import UIKit
import WebKit
import XCTest
@testable import Haiyo

/// Native chat apps have no ⌃ ⌄ ✓ bar above the keyboard. WebKit's form accessory bar is the input accessory view of
/// its content view, so the shell's web view gets a content view that supplies none.
@MainActor
final class FormAccessoryBarTests: XCTestCase {
    private func contentView(of webView: WKWebView) throws -> UIView {
        try XCTUnwrap(FormAccessoryBar.contentView(of: webView), "WebKit's content view was not found")
    }

    private func implementation(_ cls: AnyClass) -> IMP? {
        class_getMethodImplementation(cls, #selector(getter: UIResponder.inputAccessoryView))
    }

    func testTheShellsWebViewHasNoFormAccessoryBar() throws {
        let shell = ShellViewController(config: testConfig, initialPath: "/")
        shell.loadView()
        let content = try contentView(of: shell.webView)
        let cls: AnyClass = type(of: content)
        let base: AnyClass = try XCTUnwrap(class_getSuperclass(cls))
        XCTAssertTrue(NSStringFromClass(base).hasPrefix("WKContent"), "the content view keeps WebKit's class as its base")
        XCTAssertNotEqual(implementation(cls), implementation(base), "the subclass supplies its own accessory view")
        XCTAssertNil(content.inputAccessoryView)
    }

    /// Every web view that gets the change shares one class, made once; doing it twice changes nothing.
    func testWebViewsShareOneClassAndTheChangeIsIdempotent() throws {
        let first = WKWebView(frame: .zero)
        let second = WKWebView(frame: .zero)
        XCTAssertTrue(FormAccessoryBar.remove(from: first))
        XCTAssertTrue(FormAccessoryBar.remove(from: second))
        XCTAssertTrue(FormAccessoryBar.remove(from: second))
        let a: AnyClass = type(of: try contentView(of: first))
        let b: AnyClass = type(of: try contentView(of: second))
        XCTAssertTrue(a == b)
        XCTAssertTrue(NSStringFromClass(try XCTUnwrap(class_getSuperclass(b))).hasPrefix("WKContent"))
    }

    /// A web view the shell does not change keeps WebKit's own class (the file sheet keeps its bar).
    func testAWebViewThatIsNotChangedKeepsWebKitsClass() throws {
        let plain = WKWebView(frame: .zero)
        XCTAssertTrue(NSStringFromClass(type(of: try contentView(of: plain))).hasPrefix("WKContent"))
    }
}

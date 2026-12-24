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
        let holder = try XCTUnwrap(shell.webView.superview)
        XCTAssertTrue(holder !== root)
        let ties = root.constraints.filter {
            $0.isActive && $0.firstItem === holder && $0.firstAttribute == .bottom
        }
        XCTAssertEqual(ties.count, 1)
        let tie = try XCTUnwrap(ties.first)
        XCTAssertTrue(tie.secondItem === guide)
        XCTAssertEqual(tie.secondAttribute, .top)
        XCTAssertEqual(tie.relation, .equal)
        XCTAssertEqual(tie.constant, 0)
    }

    /// The keyboard moves the holder inside its own animation; the web view takes the new size at once. A WKWebView
    /// resized inside an animation draws the new layout anchored to the old frame and slides it (measured: the chat page
    /// drawn up to 420 pt low for 230 ms while its own offsets never moved).
    func testTheWebViewIsResizedWithoutAnimation() throws {
        let shell = makeShell()
        XCTAssertTrue(shell.webView.superview is WebViewHolder)
        let webView = WKWebView(frame: .zero)
        let holder = WebViewHolder(webView: webView)
        holder.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        holder.layoutIfNeeded()
        XCTAssertEqual(webView.frame, holder.bounds)
        UIView.animate(withDuration: 0.5) {
            holder.frame.size.height = 478
            holder.layoutIfNeeded()
        }
        XCTAssertEqual(webView.frame, CGRect(x: 0, y: 0, width: 402, height: 478))
        XCTAssertNil(webView.layer.animationKeys())
        UIView.animate(withDuration: 0.5) {
            holder.frame.size.height = 874
            holder.layoutIfNeeded()
        }
        XCTAssertEqual(webView.frame, holder.bounds)
        XCTAssertNil(webView.layer.animationKeys())
    }

    private func makeHolder(contentHeight: CGFloat) -> (WebViewHolder, UIScrollView) {
        let webView = WKWebView(frame: .zero)
        let holder = WebViewHolder(webView: webView)
        holder.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        holder.layoutIfNeeded()
        let scroll = webView.scrollView
        scroll.contentSize = CGSize(width: 402, height: contentHeight)
        return (holder, scroll)
    }

    private func shrink(_ holder: WebViewHolder) {
        holder.frame.size.height = 478
        holder.layoutIfNeeded()
    }

    /// When the view shrinks around a focused field, WebKit scrolls the document to reveal it against the old, taller
    /// layout, then the new layout clamps it back with an animation (measured: offset 396, then drawn 365 pt low
    /// sliding to 0). For a document that fitted its view that scroll can never stay, so the holder puts it back.
    func testWebKitsScrollOfADocumentThatFittedIsPutBackAfterTheViewShrinks() {
        let (holder, scroll) = makeHolder(contentHeight: 874)
        shrink(holder)
        scroll.contentOffset = CGPoint(x: 0, y: 396)
        XCTAssertEqual(scroll.contentOffset, .zero)
    }

    /// One keyboard can change the height twice (measured: 874 → 546 → 478, the form bar arriving after the keys). On
    /// the second step the old layout no longer fits the in-between height; the hold that began with the first goes on.
    func testAHoldGoesOnThroughASecondChangeOfHeight() {
        let (holder, scroll) = makeHolder(contentHeight: 874)
        holder.frame.size.height = 546
        holder.layoutIfNeeded()
        shrink(holder)
        scroll.contentOffset = CGPoint(x: 0, y: 396)
        XCTAssertEqual(scroll.contentOffset, .zero)
    }

    /// The offset put back is the one the document rested at before the change (an iPad page kept below the window
    /// controls rests at a negative offset), not zero.
    func testTheRestingOffsetIsTheOneBeforeTheChange() {
        let (holder, scroll) = makeHolder(contentHeight: 821)
        scroll.contentOffset = CGPoint(x: 0, y: -53)
        shrink(holder)
        scroll.contentOffset = CGPoint(x: 0, y: 343)
        XCTAssertEqual(scroll.contentOffset, CGPoint(x: 0, y: -53))
    }

    /// The iPad window controls' inset changes while a page is shown (a window shrunk from full screen): a document
    /// resting at the old inset is moved to the new one, as WebKit places one that loads in the window; one scrolled
    /// elsewhere is left alone.
    func testADocumentRestingAtTheOldControlsInsetMovesToTheNewOne() {
        XCTAssertEqual(WebViewHolder.anchored(current: .zero, oldTop: 0, newTop: 53), CGPoint(x: 0, y: -53))
        XCTAssertEqual(WebViewHolder.anchored(current: CGPoint(x: 0, y: -53), oldTop: 53, newTop: 0), .zero)
        XCTAssertNil(WebViewHolder.anchored(current: CGPoint(x: 0, y: 120), oldTop: 0, newTop: 53))
        XCTAssertNil(WebViewHolder.anchored(current: .zero, oldTop: 53, newTop: 53))
    }

    /// WebKit puts the old offset back while the page lays out for the new window (measured: the move to −53 undone at
    /// the next change), so the moved offset is held as a keyboard's is.
    func testAMovedRestingOffsetIsHeldAgainstWebKitsReset() {
        let (holder, scroll) = makeHolder(contentHeight: 821)
        holder.moveRestingOffset(to: CGPoint(x: 0, y: -53))
        scroll.contentOffset = .zero
        XCTAssertEqual(scroll.contentOffset, CGPoint(x: 0, y: -53))
    }

    /// A hold under way keeps the moved offset, not the one it started with.
    func testAHoldUnderWayKeepsTheMovedRestingOffset() {
        let (holder, scroll) = makeHolder(contentHeight: 821)
        shrink(holder)
        holder.moveRestingOffset(to: CGPoint(x: 0, y: -53))
        XCTAssertEqual(scroll.contentOffset, CGPoint(x: 0, y: -53))
        scroll.contentOffset = .zero
        XCTAssertEqual(scroll.contentOffset, CGPoint(x: 0, y: -53))
    }

    /// A document taller than its view scrolls for real: WebKit's reveal of the field stays.
    func testADocumentThatScrollsKeepsWebKitsReveal() {
        let (holder, scroll) = makeHolder(contentHeight: 2000)
        shrink(holder)
        scroll.contentOffset = CGPoint(x: 0, y: 396)
        XCTAssertEqual(scroll.contentOffset, CGPoint(x: 0, y: 396))
    }

    /// Without a change of height, and once the hold has run out, the document's offset is left alone.
    func testNothingIsHeldOutsideAChangeOfHeight() {
        let (holder, scroll) = makeHolder(contentHeight: 874)
        scroll.contentOffset = CGPoint(x: 0, y: 100)
        XCTAssertEqual(scroll.contentOffset, CGPoint(x: 0, y: 100))
        scroll.contentOffset = .zero
        holder.holdOffset(at: CACurrentMediaTime() - WebViewHolder.holdDuration - 0.1)
        scroll.contentOffset = CGPoint(x: 0, y: 100)
        XCTAssertEqual(scroll.contentOffset, CGPoint(x: 0, y: 100))
    }

    /// A page the person has zoomed into is theirs, and a document taller than its view scrolls: nothing is held.
    func testAZoomedOrScrollingDocumentIsNotHeld() {
        XCTAssertTrue(WebViewHolder.holds(contentHeight: 874, viewHeight: 874, zoom: 1, minimumZoom: 1))
        XCTAssertTrue(WebViewHolder.holds(contentHeight: 874.4, viewHeight: 874, zoom: 1, minimumZoom: 1))
        XCTAssertFalse(WebViewHolder.holds(contentHeight: 875, viewHeight: 874, zoom: 1, minimumZoom: 1))
        XCTAssertFalse(WebViewHolder.holds(contentHeight: 874, viewHeight: 874, zoom: 1.5, minimumZoom: 1))
        XCTAssertFalse(WebViewHolder.holds(contentHeight: .nan, viewHeight: 874, zoom: 1, minimumZoom: 1))
    }

    /// A rotation or an iPad window changes the width: that resize animates as it did before.
    func testAChangeOfWidthStillAnimates() {
        let webView = WKWebView(frame: .zero)
        let holder = WebViewHolder(webView: webView)
        holder.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        holder.layoutIfNeeded()
        UIView.animate(withDuration: 0.5) {
            holder.frame.size = CGSize(width: 874, height: 402)
            holder.layoutIfNeeded()
        }
        XCTAssertEqual(webView.frame, holder.bounds)
        XCTAssertNotNil(webView.layer.animationKeys())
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
        XCTAssertFalse(toRoot.contains { $0.firstItem === shell.webView || $0.firstItem === shell.webView.superview })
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

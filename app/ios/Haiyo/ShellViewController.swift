import Network
import UIKit
import WebKit

/// The whole app: one full-screen web view on the shell's origin, the bridge, a cover until the first page has
/// painted, and the cannot-connect screen.
final class ShellViewController: UIViewController, BridgeHost {
    let config: ShellConfig
    private let initialPath: String
    private let navigator: PageNavigator
    private var bridge: Bridge?
    private(set) var webView: WKWebView!
    private let cover = UIView()
    private let offline = OfflineView()
    private let layoutObserver = LayoutObserverView()
    private var layout = LayoutState()
    private var layoutSettle: DispatchWorkItem?
    /// Events the page said it handles (`hello`); `open` falls back to loading the URL when the page does not.
    private var pageEvents: Set<String> = []
    private var retryURL: URL?
    /// Changes on every main-frame commit and when the content process dies: a bridge answer is delivered only to the
    /// page generation that asked (`Bridge.deliver`).
    private var pageGeneration = 0
    /// Scene state as the scene delegate reports it (a cold start counts as foreground).
    private var isForeground = true
    /// The content process died while the app was in the background: reload when it comes back.
    private var needsReload = false
    private var crashReloads = CrashReloadBudget()
    private var coverTimers: [DispatchWorkItem] = []
    /// The last URL of the site's own page, also routes the page set with `pushState`: after a content-process crash
    /// WebKit only knows the last full load, and the reload should return to the same chat.
    private var lastPageURL: URL?
    private var urlObservation: NSKeyValueObservation?
    private var themeColorObservation: NSKeyValueObservation?
    /// Between a crash and its reload the URL WebKit reports is stale; `lastPageURL` is kept as it was.
    private var crashReloadPending = false
    private let pathMonitor = NWPathMonitor()
    #if DEBUG
    private var debugObservations: [NSKeyValueObservation] = []
    #endif

    init(config: ShellConfig, initialPath: String) {
        self.config = config
        self.initialPath = initialPath
        self.navigator = PageNavigator(config: config, role: .shell)
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    deinit { pathMonitor.cancel() }

    /// The page's own colour (`PageStatusBar`); the cannot-connect screen follows the phone's appearance.
    override var preferredStatusBarStyle: UIStatusBarStyle {
        guard isViewLoaded, offline.isHidden else { return .default }
        return PageStatusBar.style(themeColor: webView.themeColor)
    }

    override func loadView() {
        let background = UIColor(named: "LaunchBackground") ?? .systemBackground
        let root = UIView()
        root.backgroundColor = background

        let configuration = WebViews.configuration(config)
        let bridge = Bridge(config: config, host: self)
        configuration.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: Bridge.handlerName)
        self.bridge = bridge

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = navigator
        webView.uiDelegate = navigator
        webView.allowsBackForwardNavigationGestures = true
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.isOpaque = false
        webView.backgroundColor = background
        #if DEBUG
        webView.isInspectable = true
        #endif
        if !FormAccessoryBar.remove(from: webView) {
            ShellLog.note("form-accessory-bar-kept")
        }
        self.webView = webView

        cover.backgroundColor = background
        offline.isHidden = true
        offline.onRetry = { [weak self] in self?.retry() }
        offline.onVisibilityChange = { [weak self] in self?.setNeedsStatusBarAppearanceUpdate() }

        layoutObserver.onChange = { [weak self] sample in self?.layoutChanged(sample) }

        // The web view ends where a docked keyboard begins: the page sees a smaller view, its visual viewport never
        // scrolls, and WebKit has no field to scroll into view. Without this, WebKit animated that scroll while the
        // page's offsets jumped at once, and the page was drawn up to 400 pt out of place for up to half a second
        // (measured 2026-12-04). A floating or split keyboard leaves the frame alone; with no keyboard the page reaches
        // the bottom edge and pads itself with env(safe-area-inset-bottom), which becomes 0 while the keyboard is up
        // because the web view no longer reaches the home indicator. The holder follows the keyboard; the web view
        // takes its size at once (`WebViewHolder`).
        let keyboard = root.keyboardLayoutGuide
        keyboard.followsUndockedKeyboard = false
        keyboard.usesBottomSafeArea = false
        let holder = WebViewHolder(webView: webView)

        for v in [holder, layoutObserver, cover, offline] as [UIView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            root.addSubview(v)
            NSLayoutConstraint.activate([
                v.topAnchor.constraint(equalTo: root.topAnchor),
                v === holder ? v.bottomAnchor.constraint(equalTo: keyboard.topAnchor) : v.bottomAnchor.constraint(equalTo: root.bottomAnchor),
                v.leadingAnchor.constraint(equalTo: root.leadingAnchor),
                v.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            ])
        }
        view = root
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigator.presenter = self
        navigator.onCommit = { [weak self] in self?.pageCommitted() }
        navigator.onFinish = { [weak self] in self?.pageShown() }
        navigator.onFailure = { [weak self] failure, url in self?.showFailure(failure, url: url) }
        navigator.onOpenPath = { [weak self] path in self?.open(path: path) }
        navigator.onContentProcessTerminated = { [weak self] in self?.contentProcessTerminated() }
        pathMonitor.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else { return }
            DispatchQueue.main.async { self?.networkReturned() }
        }
        pathMonitor.start(queue: .global(qos: .utility))
        urlObservation = webView.observe(\.url, options: [.new]) { [weak self] webView, _ in
            guard let self, !self.crashReloadPending, let url = webView.url, self.config.isOwnOrigin(url) else { return }
            self.lastPageURL = url
        }
        themeColorObservation = webView.observe(\.themeColor, options: [.new]) { [weak self] _, _ in
            self?.setNeedsStatusBarAppearanceUpdate()
        }
        #if DEBUG
        DebugProbe.applyBeforeFirstLoad(to: webView)
        debugObservations = DebugProbe.observeHistory(of: webView)
        bridge?.replyObserver = DebugProbe.logReply
        DebugProbe.watchLayout(of: view, webView: webView)
        #endif
        load(config.url(forPath: initialPath) ?? config.origin)
    }

    // MARK: Loading

    private func load(_ url: URL) {
        retryURL = url
        showCover()
        webView.load(URLRequest(url: url))
    }

    /// The cover hides the page until it has painted. It can never stay: it lifts a few seconds after the first commit
    /// even if `didFinish` is late, and if nothing commits at all the cannot-connect screen takes over.
    private func showCover() {
        coverTimers.forEach { $0.cancel() }
        cover.isHidden = false
        cover.alpha = 1
        webView.accessibilityElementsHidden = true
        let unreachable = DispatchWorkItem { [weak self] in
            guard let self, !self.cover.isHidden else { return }
            self.showFailure(.unreachable, url: self.retryURL)
        }
        coverTimers = [unreachable]
        DispatchQueue.main.asyncAfter(deadline: .now() + 15, execute: unreachable)
    }

    private func liftCover(after delay: TimeInterval) {
        coverTimers.forEach { $0.cancel() }
        coverTimers = []
        guard !cover.isHidden else { return }
        webView.accessibilityElementsHidden = false
        UIView.animate(withDuration: 0.2, delay: delay, options: [.beginFromCurrentState]) {
            self.cover.alpha = 0
        } completion: { _ in
            self.cover.isHidden = true
        }
    }

    private func pageCommitted() {
        pageGeneration += 1
        pageEvents = []
        apply(layout.pageChanged())
        guard !cover.isHidden else { return }
        coverTimers.forEach { $0.cancel() }
        let lift = DispatchWorkItem { [weak self] in self?.liftCover(after: 0) }
        coverTimers = [lift]
        DispatchQueue.main.asyncAfter(deadline: .now() + 3, execute: lift)
    }

    private func pageShown() {
        #if DEBUG
        DebugProbe.pageShown(webView, config: config)
        if DebugProbe.shareNow { navigator.downloads.shareForDebug() }
        #endif
        offline.isHidden = true
        // env(safe-area-inset-*) can arrive a moment after load in WKWebView: keep the cover a little longer.
        liftCover(after: 0.15)
    }

    /// `force`: the page is gone (its process kept crashing), so the screen shows even though the URL looks fine.
    private func showFailure(_ failure: LoadFailure, url: URL?, force: Bool = false) {
        // Once the page is up, a dropped network is the page's own business (it reconnects and shows its status).
        if !force, let current = webView.url, config.isOwnOrigin(current), cover.isHidden, offline.isHidden, webView.isLoading == false {
            return
        }
        coverTimers.forEach { $0.cancel() }
        coverTimers = []
        if let url, config.isOwnOrigin(url) { retryURL = url }
        offline.show(failure)
        offline.isHidden = false
        UIAccessibility.post(notification: .screenChanged, argument: offline)
    }

    private func retry() {
        #if DEBUG
        DebugProbe.clear(from: webView)
        #endif
        offline.isHidden = true
        load(retryURL ?? config.origin)
    }

    /// The cannot-connect screen is up and the network is back: try once more by itself.
    private func networkReturned() {
        guard !offline.isHidden, isForeground else { return }
        retry()
    }

    // MARK: Content process

    /// iOS kills the page's process (often while the app is in the background). Reload only in the foreground, and
    /// at most twice a minute; a page that keeps crashing ends on the cannot-connect screen.
    private func contentProcessTerminated() {
        crashReloadPending = true
        pageGeneration += 1
        pageEvents = []
        apply(layout.pageChanged())
        ShellLog.note("content-process-terminated", ("foreground", .flag(isForeground)))
        guard isForeground else {
            needsReload = true
            return
        }
        reloadAfterCrash()
    }

    private func reloadAfterCrash() {
        needsReload = false
        guard crashReloads.allow(at: Date()) else {
            crashReloadPending = false
            showFailure(.unreachable, url: lastPageURL ?? retryURL, force: true)
            return
        }
        crashReloadPending = false
        load(lastPageURL ?? retryURL ?? config.origin)
    }

    // MARK: Scene lifecycle and events

    func appDidEnterBackground() {
        isForeground = false
        send(.pause)
    }

    func appWillEnterForeground() {
        isForeground = true
        if needsReload {
            reloadAfterCrash()
        } else {
            send(.resume)
        }
        #if DEBUG
        DebugProbe.reportEvents(of: webView)
        #endif
    }

    /// Sends an event to the page if it is the site's own. The script checks the origin itself as well, so a document
    /// that changed under the URL never hears it. `pause`/`resume` also go out behind the cannot-connect screen (the
    /// old page may still be alive there). `fallback` runs when the event could not be delivered.
    func send(_ event: BridgeEvent, fallback: (() -> Void)? = nil) {
        guard let url = webView.url, config.isOwnOrigin(url) else {
            fallback?()
            return
        }
        webView.evaluateJavaScript(event.script(origin: config.origin), in: nil, in: .page) { result in
            if case let .success(value) = result, value as? Bool == true { return }
            fallback?()
        }
    }

    /// A universal link, a tapped notification or an app link opened from a message: the page navigates itself when
    /// it handles `open`, otherwise (or if the event does not arrive) the shell loads the URL.
    func open(path: String) {
        guard let url = config.url(forPath: path) else { return }
        dismissSheets()
        if offline.isHidden, pageEvents.contains("open") {
            send(.open(path: path), fallback: { [weak self] in self?.load(url) })
        } else {
            offline.isHidden = true
            load(url)
        }
    }

    private func dismissSheets() {
        if presentedViewController != nil { dismiss(animated: false) }
    }

    // MARK: Layout (iPad windows, the Duo's fold)

    /// Apply the geometry once it has held still for a moment: while the Duo folds, closes or turns, UIKit reports
    /// in-between states for a few frames (measured: a fold on the closed outer display while closing).
    private func layoutChanged(_ sample: LayoutSample) {
        layoutSettle?.cancel()
        let settle = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.layout.zoom = self.webView.pageZoom
            self.apply(self.layout.settled(sample))
        }
        layoutSettle = settle
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: settle)
    }

    /// A page that does not handle `layout` is kept below the iPad window controls; one that does gets the whole view
    /// and `haiyo:layout` when the value changed (`LayoutState`).
    private func apply(_ output: LayoutState.Output) {
        let oldTop = webView.obscuredContentInsets.top
        if oldTop != output.obscuredTop {
            webView.obscuredContentInsets = UIEdgeInsets(top: output.obscuredTop, left: 0, bottom: 0, right: 0)
            if let holder = webView.superview as? WebViewHolder,
               let moved = WebViewHolder.anchored(current: webView.scrollView.contentOffset, oldTop: oldTop,
                                                  newTop: output.obscuredTop) {
                holder.moveRestingOffset(to: moved)
            }
        }
        if let event = output.event { send(.layout(event)) }
    }

    // MARK: BridgeHost

    var bridgePage: BridgePage {
        BridgePage(generation: pageGeneration, isOwnOrigin: webView.url.map(config.isOwnOrigin) ?? false)
    }

    /// The page's events take effect when the answer is delivered (the `delivered` closure), not here: an answer
    /// refused at delivery (the page changed meanwhile) must change nothing. The reply does not wait long for the
    /// notification permission (`PushStatus`): the page chooses its keyboard mode from `build`.
    func bridgeHello(events: Set<String>, completion: @escaping ([String: Any], @escaping () -> Void) -> Void) {
        PushCenter.shared.helloStatus.current { [weak self, config] push in
            var reply: [String: Any] = [
                "bridge": 1,
                "shell": config.version,
                "build": config.build,
                "os": UIDevice.current.systemVersion,
                "push": push,
                "events": events.sorted(),
                "calls": BridgeMessage.advertisedCalls,
            ]
            // Only for a page that handles `layout`: the values as it will see them, without the stopgap inset. The
            // value goes with this answer to its delivery.
            var replied: PageLayout?
            if events.contains("layout"), let self {
                replied = self.layout.layoutForHello
                reply["layout"] = replied?.json
            }
            completion(reply) { [weak self] in
                guard let self else { return }
                self.pageEvents = events
                self.apply(self.layout.helloDelivered(events: events, replied: replied))
            }
        }
    }

    /// The picker of the `photo.pick` under way, if any.
    var photoPicker: PhotoPicker?

    /// One `photo.pick` at a time, and only when nothing else is shown over the page.
    func bridgePhotoPick(maxPixel: Int, completion: @escaping ([String: Any]) -> Void) {
        guard photoPicker == nil, presentedViewController == nil else {
            completion(PhotoPick.failure(.busy))
            return
        }
        let picker = PhotoPicker(maxPixel: maxPixel) { [weak self] reply in
            self?.photoPicker = nil
            completion(reply)
        }
        photoPicker = picker
        picker.present(from: self)
    }

    /// The saves to Photos under way (`photo.save`), with this web view's own cookies, read again for each.
    lazy var photoSaves = PhotoSaves(library: SystemPhotoLibrary(), cookies: { [weak self] done in
        guard let store = self?.webView?.configuration.websiteDataStore.httpCookieStore else { return done([]) }
        store.getAllCookies { done($0) }
    })

    /// A save started just before the app goes to the background gets the time iOS allows to finish.
    func bridgePhotoSave(url: URL, name: String, type: String, completion: @escaping ([String: Any]) -> Void) {
        let background = BackgroundTime(name: "photo-save")
        photoSaves.save(url: url, name: name, type: type) { outcome in
            background.end()
            completion(outcome.reply)
        }
    }

    func bridgePushRegister(completion: @escaping ([String: Any]) -> Void) {
        PushCenter.shared.register(environment: ApnsEnvironment.current, completion: completion)
    }

    func bridgeBadgeSet(_ n: Int, completion: @escaping ([String: Any]) -> Void) {
        PushCenter.shared.setBadge(n, completion: completion)
    }
}

/// Holds the web view and keeps the page still while the keyboard moves.
///
/// UIKit moves the holder inside the keyboard's animation; the web view takes a new height at once (a change of width,
/// rotation or an iPad window, is left to animate as before). And when the view shrinks around a focused field,
/// WebKit scrolls the document to reveal the field against the old, taller layout; a moment later the new layout
/// clamps that scroll back with an animation (measured 2026-12-04: offset 396, then the page drawn 365 pt low and
/// sliding to place over 190 ms, while the page's own offsets never moved). For a document that fitted its view that
/// scroll can never stay, so for a moment after a change of height the holder puts the offset back where it rested.
/// A document taller than its view, or one the person zoomed into, keeps WebKit's behaviour.
final class WebViewHolder: UIView {
    let webView: WKWebView
    /// How long after a change of height WebKit's scroll is put back (measured: the scroll came 60–250 ms in, the new
    /// layout up to 400 ms in).
    static let holdDuration: CFTimeInterval = 1.0
    private var holdUntil: CFTimeInterval = 0
    private var restingOffset = CGPoint.zero
    private var offsetObservation: NSKeyValueObservation?

    init(webView: WKWebView) {
        self.webView = webView
        super.init(frame: .zero)
        addSubview(webView)
        offsetObservation = webView.scrollView.observe(\.contentOffset) { [weak self] scroll, _ in
            MainActor.assumeIsolated { self?.offsetChanged(scroll) }
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    /// Whether a document at rest is held after a change of height: it fitted its view and is not zoomed in.
    static func holds(contentHeight: CGFloat, viewHeight: CGFloat, zoom: CGFloat, minimumZoom: CGFloat) -> Bool {
        guard contentHeight.isFinite, viewHeight.isFinite, zoom.isFinite, minimumZoom.isFinite else { return false }
        return contentHeight <= viewHeight + 0.5 && zoom <= minimumZoom + 0.001
    }

    /// Called before the web view takes a new height, with the document as it is in the old one. A hold already under
    /// way goes on with its resting offset: one keyboard can change the height twice (measured 874 → 546 → 478, the
    /// form bar arriving after the keys), and the old layout no longer fits the in-between height.
    func holdOffset(at now: CFTimeInterval = CACurrentMediaTime()) {
        if now < holdUntil {
            holdUntil = now + Self.holdDuration
            return
        }
        let scroll = webView.scrollView
        guard Self.holds(contentHeight: scroll.contentSize.height, viewHeight: scroll.bounds.height,
                         zoom: scroll.zoomScale, minimumZoom: scroll.minimumZoomScale) else {
            holdUntil = 0
            return
        }
        restingOffset = scroll.contentOffset
        holdUntil = now + Self.holdDuration
    }

    /// Where a document resting at the top of its view goes when the inset above it (the iPad window controls) changes
    /// from `oldTop` to `newTop`; nil when it is not resting at the old one (the person scrolled) or nothing changed.
    /// WebKit places a page that loads in a window below the controls, but does not move one already shown (measured
    /// 2026-12-04: a window shrunk from full screen kept its offset at 0 under a 53 pt inset; the page scrolled itself
    /// 53, the keyboard's reveal pulled it back, 31–75 pt for 0.1–0.2 s, and after a blur the header sat under the
    /// controls).
    static func anchored(current: CGPoint, oldTop: CGFloat, newTop: CGFloat) -> CGPoint? {
        guard newTop != oldTop, abs(current.y + oldTop) < 0.5 else { return nil }
        return CGPoint(x: current.x, y: -newTop)
    }

    /// Moves the document to `offset` and holds it there: WebKit puts the old offset back while the page lays out for
    /// the new window (measured: the move undone at the next change).
    func moveRestingOffset(to offset: CGPoint, at now: CFTimeInterval = CACurrentMediaTime()) {
        restingOffset = offset
        holdUntil = max(holdUntil, now + Self.holdDuration)
        webView.scrollView.setContentOffset(offset, animated: false)
    }

    private func offsetChanged(_ scroll: UIScrollView) {
        guard CACurrentMediaTime() < holdUntil, scroll.contentOffset != restingOffset,
              scroll.zoomScale <= scroll.minimumZoomScale + 0.001,
              !scroll.isTracking, !scroll.isDecelerating else { return }
        scroll.setContentOffset(restingOffset, animated: false)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard webView.frame != bounds else { return }
        if webView.frame.width == bounds.width {
            holdOffset()
            UIView.performWithoutAnimation {
                webView.frame = bounds
                webView.layoutIfNeeded()
            }
        } else {
            webView.frame = bounds
        }
    }
}

/// At most `limit` reloads after a content-process crash within `window` seconds.
struct CrashReloadBudget {
    var limit = 2
    var window: TimeInterval = 60
    private(set) var recent: [Date] = []

    mutating func allow(at now: Date) -> Bool {
        recent = recent.filter { now.timeIntervalSince($0) < window }
        guard recent.count < limit else { return false }
        recent.append(now)
        return true
    }
}

import ObjectiveC
import UIKit
import WebKit

/// The ⌃ ⌄ ✓ bar WebKit shows above the keyboard while a form field has focus (a floating capsule on iOS 26 and later)
/// has no place in a chat app: native ones have none, and it puts about 50 pt between the composer and the keys.
/// WKWebView has no setting for it. The bar is the input accessory view of WebKit's content view, the scroll view's
/// subview whose class name starts with "WKContent", so that one view is given a subclass, made once at run time,
/// whose `inputAccessoryView` is nil. Only public runtime calls and the public UIResponder property are used; the
/// private part is the class it builds on, found by name, as the Capacitor and Cordova keyboard plugins do. If WebKit
/// renames its class, nothing is changed and the bar simply comes back.
@MainActor
enum FormAccessoryBar {
    static let classPrefix = "HaiyoNoFormAccessory_"

    /// Gives `webView`'s content view the subclass without the bar; false when it could not (nothing is changed then).
    @discardableResult
    static func remove(from webView: WKWebView) -> Bool {
        guard let content = contentView(of: webView) else { return false }
        let current: AnyClass = type(of: content)
        if NSStringFromClass(current).hasPrefix(classPrefix) { return true }
        guard let subclass = subclass(of: current) else { return false }
        object_setClass(content, subclass)
        return true
    }

    /// WebKit's content view, before or after the change.
    static func contentView(of webView: WKWebView) -> UIView? {
        webView.scrollView.subviews.first {
            let name = NSStringFromClass(type(of: $0))
            return name.hasPrefix("WKContent") || name.hasPrefix(classPrefix + "WKContent")
        }
    }

    private static func subclass(of base: AnyClass) -> AnyClass? {
        let name = classPrefix + NSStringFromClass(base)
        if let made = NSClassFromString(name) { return made }
        let selector = #selector(getter: UIResponder.inputAccessoryView)
        guard let method = class_getInstanceMethod(base, selector),
              let made = objc_allocateClassPair(base, name, 0) else { return nil }
        let none: @convention(block) (AnyObject) -> UIView? = { _ in nil }
        guard class_addMethod(made, selector, imp_implementationWithBlock(none), method_getTypeEncoding(method)) else {
            objc_disposeClassPair(made)
            return nil
        }
        objc_registerClassPair(made)
        return made
    }
}

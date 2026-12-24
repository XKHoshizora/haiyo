import UIKit

/// The status bar over the page: light text on a dark page, dark text on a light one. The page says its colour with
/// `<meta name="theme-color">`, which the web's theme script sets for the theme in use (外观 › 跟随系统, 浅色 or 深色);
/// WebKit reports it as `WKWebView.themeColor`. Without one (before the first page, or a page without the meta) UIKit's
/// default follows the phone's appearance, as the shell's own backgrounds do (`LaunchBackground`).
enum PageStatusBar {
    static func style(themeColor: UIColor?) -> UIStatusBarStyle {
        guard let themeColor else { return .default }
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        guard themeColor.getRed(&red, green: &green, blue: &blue, alpha: &alpha) else { return .default }
        // Rec. 709 weights on the sRGB values: enough to tell the page's dark #121020 from its light #f1effd.
        let luma = 0.2126 * red + 0.7152 * green + 0.0722 * blue
        return luma < 0.5 ? .lightContent : .darkContent
    }
}

import UIKit
import WebKit

@main
@MainActor
final class OrderProbe: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        guard let raw = CommandLine.arguments.dropFirst().first,
              let url = URL(string: raw), url.host == "127.0.0.1",
              url.scheme == "http", url.path.hasPrefix("/case/") else {
            return false
        }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let browser = WKWebView(frame: .zero, configuration: configuration)
        let controller = UIViewController()
        controller.view = browser
        let screen = UIWindow(frame: UIScreen.main.bounds)
        screen.rootViewController = controller
        window = screen
        screen.makeKeyAndVisible()
        browser.load(URLRequest(url: url))
        return true
    }
}

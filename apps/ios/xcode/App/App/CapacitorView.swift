import SwiftUI
import UIKit
import WebKit
import SafariServices
import Capacitor

// MARK: - SwiftUI entry point

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> ShellContainerViewController {
        ShellContainerViewController()
    }

    public func updateUIViewController(_ viewController: ShellContainerViewController, context: Context) {}
}

// MARK: - Per-app settings (the "Shell" dictionary in Info.plist)

struct ShellConfig {
    static let shared = ShellConfig()

    let startURL: URL
    let hosts: [String]
    let inAppHosts: [String]
    let themeColor: UIColor
    let backgroundColor: UIColor
    let lightStatusBar: Bool
    let pullToRefresh: Bool
    let backgroundAudio: Bool
    let scriptConfigJSON: String

    private init() {
        let dict = Bundle.main.object(forInfoDictionaryKey: "Shell") as? [String: Any] ?? [:]
        let start = dict["StartURL"] as? String ?? ""
        startURL = URL(string: start) ?? URL(string: "about:blank")!
        hosts = (dict["Hosts"] as? [String] ?? []).map { $0.lowercased() }
        inAppHosts = (dict["InAppHosts"] as? [String] ?? []).map { $0.lowercased() }
        themeColor = ShellConfig.color(dict["ThemeColor"] as? String) ?? .systemBackground
        backgroundColor = ShellConfig.color(dict["BackgroundColor"] as? String) ?? .systemBackground
        lightStatusBar = dict["LightStatusBar"] as? Bool ?? false
        pullToRefresh = dict["PullToRefresh"] as? Bool ?? true
        backgroundAudio = dict["BackgroundAudio"] as? Bool ?? false
        scriptConfigJSON = dict["ScriptConfig"] as? String ?? "{}"
    }

    func isAppHost(_ host: String?) -> Bool {
        guard let host = host?.lowercased() else { return false }
        return hosts.contains(host)
    }

    func staysInApp(_ host: String?) -> Bool {
        guard let host = host?.lowercased() else { return false }
        return hosts.contains(host) || inAppHosts.contains(host)
    }

    private static func color(_ hex: String?) -> UIColor? {
        guard var value = hex?.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
        if value.hasPrefix("#") { value.removeFirst() }
        guard value.count == 6, let rgb = UInt32(value, radix: 16) else { return nil }
        return UIColor(
            red: CGFloat((rgb >> 16) & 0xFF) / 255,
            green: CGFloat((rgb >> 8) & 0xFF) / 255,
            blue: CGFloat(rgb & 0xFF) / 255,
            alpha: 1
        )
    }
}

// MARK: - Container: theme-coloured status bar strip, web view inside the safe area

public final class ShellContainerViewController: UIViewController {
    private let shell = ShellViewController()

    public override func viewDidLoad() {
        super.viewDidLoad()
        let config = ShellConfig.shared
        view.backgroundColor = config.backgroundColor

        let statusStrip = UIView()
        statusStrip.backgroundColor = config.themeColor
        statusStrip.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(statusStrip)

        addChild(shell)
        guard let web = shell.view else { return }
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)

        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            statusStrip.topAnchor.constraint(equalTo: view.topAnchor),
            statusStrip.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            statusStrip.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            statusStrip.bottomAnchor.constraint(equalTo: safe.topAnchor),
            web.topAnchor.constraint(equalTo: safe.topAnchor),
            web.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            web.bottomAnchor.constraint(equalTo: safe.bottomAnchor)
        ])
        shell.didMove(toParent: self)
    }
}

// MARK: - The Capacitor web view controller

final class ShellViewController: CAPBridgeViewController {
    private var loadingObservation: NSKeyValueObservation?
    private var refreshControl: UIRefreshControl?

    /// Pages turn pull-to-refresh off while a drag belongs to them (dialogs, sliders, reorder handles).
    func setPullToRefresh(enabled: Bool) {
        guard let refreshControl, let scrollView = webView?.scrollView else { return }
        if enabled {
            if scrollView.refreshControl == nil { scrollView.refreshControl = refreshControl }
        } else if !refreshControl.isRefreshing {
            scrollView.refreshControl = nil
        }
        scrollView.bounces = enabled
    }

    override func capacitorDidLoad() {
        let config = ShellConfig.shared
        bridge?.registerPluginInstance(ShellPlugin())

        guard let webView = webView else { return }
        webView.allowsBackForwardNavigationGestures = true
        webView.scrollView.contentInsetAdjustmentBehavior = .never

        // The shell script gives the site share, haptics and push without it bundling any native code.
        if let scriptURL = Bundle.main.url(forResource: "shell", withExtension: "js", subdirectory: "public"),
           let script = try? String(contentsOf: scriptURL, encoding: .utf8) {
            #if DEBUG
            let apsEnvironment = "development"
            #else
            let apsEnvironment = "production"
            #endif
            let source = """
            window.__APP_SHELL_CONFIG__ = \(config.scriptConfigJSON);
            window.__APP_SHELL_CONFIG__.apsEnvironment = "\(apsEnvironment)";
            \(script)
            """
            webView.configuration.userContentController.addUserScript(
                WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
            )
        }

        if config.pullToRefresh {
            let refresh = UIRefreshControl()
            refresh.tintColor = config.lightStatusBar ? .white : .darkGray
            refresh.addTarget(self, action: #selector(handleRefresh(_:)), for: .valueChanged)
            webView.scrollView.bounces = true
            webView.scrollView.alwaysBounceVertical = true
            webView.scrollView.refreshControl = refresh
            refreshControl = refresh
            loadingObservation = webView.observe(\.isLoading, options: [.new]) { _, change in
                if change.newValue == false {
                    DispatchQueue.main.async { refresh.endRefreshing() }
                }
            }
        }
    }

    @objc private func handleRefresh(_ sender: UIRefreshControl) {
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        guard let webView = webView else {
            sender.endRefreshing()
            return
        }
        // On the bundled offline screen a refresh means "try the site again".
        if let scheme = webView.url?.scheme?.lowercased(), scheme == "http" || scheme == "https" {
            webView.reload()
        } else {
            webView.load(URLRequest(url: ShellConfig.shared.startURL))
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { sender.endRefreshing() }
    }
}

// MARK: - Navigation rules and universal links

@objc(ShellPlugin)
final class ShellPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "ShellPlugin"
    let jsName = "Shell"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "openExternal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPullToRefresh", returnType: CAPPluginReturnPromise)
    ]

    private var linkObserver: NSObjectProtocol?

    override func load() {
        linkObserver = NotificationCenter.default.addObserver(
            forName: .capacitorOpenUniversalLink, object: nil, queue: .main
        ) { [weak self] notification in
            guard let payload = notification.object as? [String: Any], let url = payload["url"] as? URL else { return }
            self?.openInApp(url)
        }
    }

    deinit {
        if let linkObserver {
            NotificationCenter.default.removeObserver(linkObserver)
        }
    }

    @objc func openExternal(_ call: CAPPluginCall) {
        guard let value = call.getString("url"), let url = URL(string: value) else {
            call.reject("A url is required")
            return
        }
        DispatchQueue.main.async {
            self.route(url)
            call.resolve()
        }
    }

    @objc func setPullToRefresh(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled", true)
        DispatchQueue.main.async {
            (self.bridge?.viewController as? ShellViewController)?.setPullToRefresh(enabled: enabled)
            call.resolve()
        }
    }

    // Own host stays in the web view; every other web link opens in the system browser sheet.
    @objc override func shouldOverrideLoad(_ navigationAction: WKNavigationAction) -> NSNumber? {
        guard let url = navigationAction.request.url else { return nil }
        let isNewWindow = navigationAction.targetFrame == nil
        let isMainFrame = navigationAction.targetFrame?.isMainFrame == true
        guard isNewWindow || isMainFrame else { return nil }

        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "http" || scheme == "https" {
            if ShellConfig.shared.staysInApp(url.host) {
                if isNewWindow {
                    webView?.load(navigationAction.request)
                    return true
                }
                return nil
            }
            presentBrowser(url)
            return true
        }
        if ["capacitor", "about", "blob", "data", "file"].contains(scheme) {
            return nil
        }
        // mailto:, tel:, sms:, maps:, itms-apps: and the like belong to the system.
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
        return true
    }

    private func route(_ url: URL) {
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "http" || scheme == "https" {
            if ShellConfig.shared.staysInApp(url.host) {
                openInApp(url)
            } else {
                presentBrowser(url)
            }
        } else {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
    }

    private func openInApp(_ url: URL) {
        guard ShellConfig.shared.isAppHost(url.host) else { return }
        webView?.load(URLRequest(url: url))
    }

    private func presentBrowser(_ url: URL) {
        guard let presenter = bridge?.viewController else { return }
        let browser = SFSafariViewController(url: url)
        browser.preferredControlTintColor = presenter.view.tintColor
        browser.dismissButtonStyle = .close
        (presenter.presentedViewController ?? presenter).present(browser, animated: true)
    }
}

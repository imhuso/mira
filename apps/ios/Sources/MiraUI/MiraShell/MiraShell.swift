import SwiftUI
import WebKit
import MiraProtocol
import MiraStore
#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif

public struct MiraShellView: View {
    @Bindable private var store: MiraAppStore
    let profile: PairedCoreProfile

    @State private var isLoading = true
    @State private var loadError: String?
    @State private var reloadToken = 0

    public init(store: MiraAppStore, profile: PairedCoreProfile) {
        self.store = store
        self.profile = profile
    }

    public var body: some View {
        ZStack {
            MiraShellWebView(
                store: store,
                profile: profile,
                reloadToken: reloadToken,
                onLoadingStateChange: { loading in
                    isLoading = loading
                },
                onLoadError: { message in
                    loadError = message
                }
            )
            .ignoresSafeArea()

            if let loadError {
                MiraShellLoadErrorView(
                    profile: profile,
                    errorMessage: loadError,
                    onRetry: {
                        self.loadError = nil
                        self.isLoading = true
                        self.reloadToken += 1
                    },
                    onOpenPairing: {
                        store.isPresentingPairing = true
                    }
                )
                .transition(.opacity)
            }
        }
        .animation(.easeInOut(duration: 0.18), value: loadError != nil)
        .onChange(of: profile.id) { _, _ in
            loadError = nil
            isLoading = true
        }
    }
}

public struct MiraShellLoadErrorView: View {
    let profile: PairedCoreProfile
    let errorMessage: String
    let onRetry: () -> Void
    let onOpenPairing: () -> Void

    public var body: some View {
        ZStack {
            #if os(iOS)
            Color(uiColor: .systemBackground).ignoresSafeArea()
            #else
            Color(nsColor: .windowBackgroundColor).ignoresSafeArea()
            #endif

            VStack(spacing: 16) {
                Image(systemName: "wifi.exclamationmark")
                    .font(.system(size: 36, weight: .regular))
                    .foregroundStyle(.secondary)

                VStack(spacing: 6) {
                    Text("无法连接到 Mac")
                        .font(.headline)
                    Text("请确认 Mac 上的 Mira 正在运行，且手机与 Mac 已连接同一 Tailscale 网络。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }

                VStack(spacing: 4) {
                    Text("\(profile.name) · \(profile.host):\(profile.port)")
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                    if !errorMessage.isEmpty {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(.tertiary)
                            .multilineTextAlignment(.center)
                            .lineLimit(3)
                    }
                }
                .padding(.top, 2)

                VStack(spacing: 10) {
                    Button(action: onRetry) {
                        Text("重试")
                            .fontWeight(.medium)
                            .frame(maxWidth: 220)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.regular)

                    Button(action: onOpenPairing) {
                        Text("切换或重新配对 Mac")
                            .font(.footnote)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                }
                .padding(.top, 8)
            }
            .padding(.horizontal, 32)
        }
    }
}

#if os(iOS)
struct MiraShellWebView: UIViewRepresentable {
    let store: MiraAppStore
    let profile: PairedCoreProfile
    let reloadToken: Int
    let onLoadingStateChange: (Bool) -> Void
    let onLoadError: (String?) -> Void

    func makeCoordinator() -> MiraShellCoordinator {
        MiraShellCoordinator(
            store: store,
            onLoadingStateChange: onLoadingStateChange,
            onLoadError: onLoadError
        )
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true

        let controller = WKUserContentController()
        let weakHandler = WeakScriptMessageHandler(target: context.coordinator)
        controller.add(weakHandler, name: NativeBridgeScriptBuilder.messageHandlerName)
        config.userContentController = controller

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false

        let bgColor = UIColor { trait in
            if trait.userInterfaceStyle == .dark {
                return UIColor(red: 0.09, green: 0.09, blue: 0.10, alpha: 1.0)
            }
            return UIColor(red: 0.98, green: 0.98, blue: 0.985, alpha: 1.0)
        }
        webView.backgroundColor = bgColor
        webView.scrollView.backgroundColor = bgColor
        webView.scrollView.bouncesZoom = false
        webView.scrollView.minimumZoomScale = 1.0
        webView.scrollView.maximumZoomScale = 1.0
        webView.scrollView.pinchGestureRecognizer?.isEnabled = false
        webView.scrollView.delegate = context.coordinator
        webView.scrollView.contentInsetAdjustmentBehavior = .never

        #if DEBUG
        if #available(iOS 16.4, *) {
            webView.isInspectable = true
        }
        #endif

        context.coordinator.attach(webView: webView)
        context.coordinator.load(profile: profile, forceReload: true)
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        context.coordinator.updateCallbacks(
            onLoadingStateChange: onLoadingStateChange,
            onLoadError: onLoadError
        )
        let shouldReload = context.coordinator.lastReloadToken != reloadToken
        context.coordinator.lastReloadToken = reloadToken
        context.coordinator.load(profile: profile, forceReload: shouldReload)
    }

    static func dismantleUIView(_ uiView: WKWebView, coordinator: MiraShellCoordinator) {
        coordinator.detach(webView: uiView)
    }
}
#elseif os(macOS)
struct MiraShellWebView: NSViewRepresentable {
    let store: MiraAppStore
    let profile: PairedCoreProfile
    let reloadToken: Int
    let onLoadingStateChange: (Bool) -> Void
    let onLoadError: (String?) -> Void

    func makeCoordinator() -> MiraShellCoordinator {
        MiraShellCoordinator(
            store: store,
            onLoadingStateChange: onLoadingStateChange,
            onLoadError: onLoadError
        )
    }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()

        let controller = WKUserContentController()
        let weakHandler = WeakScriptMessageHandler(target: context.coordinator)
        controller.add(weakHandler, name: NativeBridgeScriptBuilder.messageHandlerName)
        config.userContentController = controller

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        #if DEBUG
        if #available(macOS 13.3, *) {
            webView.isInspectable = true
        }
        #endif

        context.coordinator.attach(webView: webView)
        context.coordinator.load(profile: profile, forceReload: true)
        return webView
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {
        context.coordinator.updateCallbacks(
            onLoadingStateChange: onLoadingStateChange,
            onLoadError: onLoadError
        )
        let shouldReload = context.coordinator.lastReloadToken != reloadToken
        context.coordinator.lastReloadToken = reloadToken
        context.coordinator.load(profile: profile, forceReload: shouldReload)
    }

    static func dismantleNSView(_ nsView: WKWebView, coordinator: MiraShellCoordinator) {
        coordinator.detach(webView: nsView)
    }
}
#endif

@MainActor
final class MiraShellCoordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    private let store: MiraAppStore
    private weak var webView: WKWebView?
    private var loadedProfileId: String?
    private var currentAppURL: URL?
    static let maxPendingNativeEvents = 64

    private(set) var isPageReady: Bool = false
    private(set) var pendingNativeEvents: [MiraNativeEvent] = []
    var lastReloadToken: Int = 0

    private var onLoadingStateChange: (Bool) -> Void
    private var onLoadError: (String?) -> Void

    init(
        store: MiraAppStore,
        onLoadingStateChange: @escaping (Bool) -> Void,
        onLoadError: @escaping (String?) -> Void
    ) {
        self.store = store
        self.onLoadingStateChange = onLoadingStateChange
        self.onLoadError = onLoadError
    }

    func updateCallbacks(
        onLoadingStateChange: @escaping (Bool) -> Void,
        onLoadError: @escaping (String?) -> Void
    ) {
        self.onLoadingStateChange = onLoadingStateChange
        self.onLoadError = onLoadError
    }

    func attach(webView: WKWebView) {
        self.webView = webView
        store.onNativeEvent = { [weak self] event in
            self?.enqueueOrDispatch(event)
        }
    }

    func detach(webView: WKWebView) {
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: NativeBridgeScriptBuilder.messageHandlerName
        )
        store.onNativeEvent = nil
        isPageReady = false
        pendingNativeEvents.removeAll()
        self.webView = nil
    }

    func enqueueOrDispatch(_ event: MiraNativeEvent) {
        guard isPageReady, let webView else {
            if pendingNativeEvents.count >= Self.maxPendingNativeEvents {
                pendingNativeEvents.removeFirst(
                    pendingNativeEvents.count - Self.maxPendingNativeEvents + 1
                )
            }
            pendingNativeEvents.append(event)
            return
        }
        NativeBridgeExecutor.dispatch(event, to: webView)
    }

    func load(profile: PairedCoreProfile, forceReload: Bool) {
        guard let webView else { return }
        guard forceReload || loadedProfileId != profile.id else { return }
        loadedProfileId = profile.id
        currentAppURL = profile.appURL
        isPageReady = false

        let insets = currentSafeAreaInsets()
        let scriptSource = NativeBridgeScriptBuilder.bootstrapScript(
            profile: profile,
            safeAreaInsets: insets
        )
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        controller.addUserScript(
            WKUserScript(
                source: scriptSource,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )

        var request = URLRequest(url: profile.appURL)
        request.timeoutInterval = 15
        webView.load(request)
    }

    private func currentSafeAreaInsets() -> SafeAreaInsetsPayload {
        #if os(iOS)
        let insets = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first(where: \.isKeyWindow)?
            .safeAreaInsets ?? .zero
        return SafeAreaInsetsPayload(
            top: Double(insets.top),
            bottom: Double(insets.bottom),
            left: Double(insets.left),
            right: Double(insets.right)
        )
        #else
        return SafeAreaInsetsPayload()
        #endif
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard message.name == NativeBridgeScriptBuilder.messageHandlerName,
              message.frameInfo.isMainFrame,
              let expectedURL = currentAppURL else {
            return
        }
        let origin = message.frameInfo.securityOrigin
        guard NativeBridgeScriptBuilder.isSameSecurityOrigin(
            protocol: origin.protocol,
            host: origin.host,
            port: origin.port,
            as: expectedURL
        ) else {
            return
        }
        guard let parsed = NativeBridgeMessage.parse(message.body) else {
            return
        }
        NativeBridgeExecutor.handle(parsed) { [weak self] in
            self?.store.isPresentingPairing = true
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        isPageReady = false
        onLoadingStateChange(true)
        onLoadError(nil)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isPageReady = true
        onLoadingStateChange(false)
        onLoadError(nil)
        if let pendingRoute = store.consumePendingWebRoute() {
            NativeBridgeExecutor.dispatch(.navigate(route: pendingRoute), to: webView)
        }
        if !pendingNativeEvents.isEmpty {
            let queued = pendingNativeEvents
            pendingNativeEvents.removeAll()
            for event in queued {
                NativeBridgeExecutor.dispatch(event, to: webView)
            }
        }
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        handleNavigationError(error)
    }

    func webView(
        _ webView: WKWebView,
        didFail navigation: WKNavigation!,
        withError error: Error
    ) {
        handleNavigationError(error)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if navigationResponse.isForMainFrame,
           let http = navigationResponse.response as? HTTPURLResponse,
           http.statusCode >= 400 {
            onLoadingStateChange(false)
            onLoadError("HTTP \(http.statusCode)")
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if navigationAction.targetFrame == nil {
            openExternalURLIfSafe(url)
            decisionHandler(.cancel)
            return
        }
        if navigationAction.targetFrame?.isMainFrame == true {
            guard let expectedURL = currentAppURL,
                  NativeBridgeScriptBuilder.isSameOrigin(url, as: expectedURL) else {
                openExternalURLIfSafe(url)
                decisionHandler(.cancel)
                return
            }
        }
        decisionHandler(.allow)
    }

    private func openExternalURLIfSafe(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" || scheme == "mailto" else {
            return
        }
        #if os(iOS)
        UIApplication.shared.open(url)
        #elseif os(macOS)
        NSWorkspace.shared.open(url)
        #endif
    }

    private func handleNavigationError(_ error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
            return
        }
        onLoadingStateChange(false)
        onLoadError(error.localizedDescription)
    }
}

#if os(iOS)
extension MiraShellCoordinator: UIScrollViewDelegate {
    func viewForZooming(in scrollView: UIScrollView) -> UIView? {
        nil
    }
}
#endif

import Foundation
import WebKit
import UserNotifications
import MiraProtocol
import MiraStore
#if os(iOS)
import UIKit
#endif

/// Haptic kinds accepted from Web (`apps/desktop/src/lib/native-bridge.ts`).
/// Semantic aliases (`approve`, `reject`, `send`, `selection`) must stay aligned with `NativeHapticKind` on the JS side.
public enum NativeHapticKind: String, Sendable, Equatable {
    case approve
    case reject
    case send
    case light
    case medium
    case success
    case warning
    case error
    case selection
}

public enum NativeBridgeMessage: Sendable, Equatable {
    case openPairing
    case haptic(kind: NativeHapticKind)
    case share(text: String)
    case openExternal(url: URL)
    case badge(count: Int)

    public static func parse(_ body: Any) -> NativeBridgeMessage? {
        guard let dict = body as? [String: Any],
              let type = dict["type"] as? String else {
            return nil
        }

        switch type {
        case "openPairing":
            return .openPairing

        case "haptic":
            let rawKind = (dict["kind"] as? String) ?? "light"
            let kind = NativeHapticKind(rawValue: rawKind) ?? .light
            return .haptic(kind: kind)

        case "share":
            guard let text = dict["text"] as? String, !text.isEmpty else { return nil }
            return .share(text: text)

        case "openExternal":
            guard let rawUrl = dict["url"] as? String,
                  let url = URL(string: rawUrl),
                  let scheme = url.scheme?.lowercased(),
                  scheme == "http" || scheme == "https" || scheme == "mailto" else {
                return nil
            }
            return .openExternal(url: url)

        case "badge":
            if let count = dict["count"] as? Int {
                return .badge(count: max(0, count))
            }
            if let num = dict["count"] as? NSNumber {
                return .badge(count: max(0, num.intValue))
            }
            return nil

        default:
            return nil
        }
    }
}

public struct SafeAreaInsetsPayload: Sendable, Equatable {
    public let top: Double
    public let bottom: Double
    public let left: Double
    public let right: Double

    public init(top: Double = 0, bottom: Double = 0, left: Double = 0, right: Double = 0) {
        self.top = top
        self.bottom = bottom
        self.left = left
        self.right = right
    }
}

/// Builds bootstrap and event dispatch scripts for the iOS hybrid shell bridge.
///
/// Contract (must stay identical to `apps/desktop/src/lib/native-bridge.ts`):
/// - Bootstrap object: `window.__MIRA_NATIVE__` (injected only when `window.location.origin` matches `profile.appURL`)
/// - Web → Native handler: `window.webkit.messageHandlers.mira`
/// - Native → Web event bus: `window.__MIRA_NATIVE_EVENTS__` (`on(fn)` / `emit(event)` with `_queue` early buffering)
/// - `connection` event `state` values: `"online" | "offline" | "connected" | "reconnecting" | "changed"`
public enum NativeBridgeScriptBuilder {
    public static let messageHandlerName = "mira"

    /// Canonical `scheme://host[:port]` matching browser `window.location.origin` (omitting default 80/443 ports).
    public static func originString(for url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let rawHost = url.host?.lowercased(),
              !rawHost.isEmpty else {
            return nil
        }
        let bareHost = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        let formattedHost = bareHost.contains(":") ? "[\(bareHost)]" : bareHost
        let defaultPort = (scheme == "https") ? 443 : 80
        let effectivePort = url.port ?? defaultPort
        if effectivePort == defaultPort {
            return "\(scheme)://\(formattedHost)"
        }
        return "\(scheme)://\(formattedHost):\(effectivePort)"
    }

    /// Returns true iff `candidate` has the exact same `scheme + host + port` as `expected`.
    public static func isSameOrigin(_ candidate: URL?, as expected: URL) -> Bool {
        guard let candidate,
              let candidateOrigin = originString(for: candidate),
              let expectedOrigin = originString(for: expected) else {
            return false
        }
        return candidateOrigin == expectedOrigin
    }

    /// Compares a `WKSecurityOrigin` (`protocol`, `host`, `port`) against `expected`.
    public static func isSameSecurityOrigin(
        protocol proto: String,
        host: String,
        port: Int,
        as expected: URL
    ) -> Bool {
        let normalizedProto = proto.lowercased()
        guard normalizedProto == "http" || normalizedProto == "https",
              !host.isEmpty else {
            return false
        }
        let bareHost = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        let formattedHost = bareHost.contains(":") ? "[\(bareHost)]" : bareHost
        let defaultPort = (normalizedProto == "https") ? 443 : 80
        let effectivePort = (port == 0) ? defaultPort : port
        let candidateOrigin = effectivePort == defaultPort
            ? "\(normalizedProto)://\(formattedHost)"
            : "\(normalizedProto)://\(formattedHost):\(effectivePort)"
        return candidateOrigin == originString(for: expected)
    }

    public static func bootstrapScript(
        profile: PairedCoreProfile,
        safeAreaInsets: SafeAreaInsetsPayload = SafeAreaInsetsPayload()
    ) -> String {
        let expectedOrigin = originString(for: profile.appURL) ?? ""
        let expectedOriginJSON = encodeJSONString(expectedOrigin)
        let payload: [String: Any] = [
            "wsUrl": profile.wsURL.absoluteString,
            "token": profile.token,
            "platform": "ios",
            "deviceId": profile.deviceId,
            "safeAreaInsets": [
                "top": safeAreaInsets.top,
                "bottom": safeAreaInsets.bottom,
                "left": safeAreaInsets.left,
                "right": safeAreaInsets.right,
            ],
        ]
        let jsonString = encodeJSON(payload) ?? "{}"
        return """
        (function() {
          if (window.location.origin !== \(expectedOriginJSON)) { return; }
          window.__MIRA_NATIVE__ = \(jsonString);
          if (!window.__MIRA_NATIVE_EVENTS__) {
            window.__MIRA_NATIVE_EVENTS__ = {
              _listeners: [],
              _queue: [],
              on: function(fn) {
                if (typeof fn !== 'function') return function() {};
                this._listeners.push(fn);
                while (this._queue.length > 0) {
                  try { fn(this._queue.shift()); } catch (e) {}
                }
                var self = this;
                return function() {
                  self._listeners = self._listeners.filter(function(item) { return item !== fn; });
                };
              },
              emit: function(msg) {
                if (this._listeners.length === 0) {
                  this._queue.push(msg);
                } else {
                  for (var i = 0; i < this._listeners.length; i++) {
                    try { this._listeners[i](msg); } catch (e) {}
                  }
                }
                try {
                  window.dispatchEvent(new CustomEvent('mira:native', { detail: msg }));
                } catch (e) {}
              }
            };
          }
        })();
        """
    }

    public static func eventDispatchScript(for event: MiraNativeEvent) -> String {
        let payload: [String: Any]
        switch event {
        case .navigate(let route):
            payload = ["type": "navigate", "route": route]
        case .connection(let state):
            payload = ["type": "connection", "state": state]
        case .tokenRevoked:
            payload = ["type": "tokenRevoked"]
        }
        let jsonString = encodeJSON(payload) ?? "{}"
        return "window.__MIRA_NATIVE_EVENTS__ && window.__MIRA_NATIVE_EVENTS__.emit(\(jsonString));"
    }

    private static func encodeJSONString(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value], options: []),
              let arrayString = String(data: data, encoding: .utf8),
              arrayString.count >= 2 else {
            return "\"\""
        }
        return String(arrayString.dropFirst().dropLast())
    }

    private static func encodeJSON(_ object: [String: Any]) -> String? {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
              let string = String(data: data, encoding: .utf8) else {
            return nil
        }
        return string
    }
}

/// Weak proxy to break the retain cycle between `WKUserContentController` and its message handler.
public final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?

    public init(target: WKScriptMessageHandler) {
        self.target = target
    }

    public func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

@MainActor
public enum NativeBridgeExecutor {
    public static func handle(
        _ message: NativeBridgeMessage,
        onOpenPairing: () -> Void
    ) {
        switch message {
        case .openPairing:
            onOpenPairing()

        case .haptic(let kind):
            triggerHaptic(kind)

        case .share(let text):
            presentShareSheet(text: text)

        case .openExternal(let url):
            openExternalURL(url)

        case .badge(let count):
            UNUserNotificationCenter.current().setBadgeCount(count) { _ in }
        }
    }

    public static func dispatch(_ event: MiraNativeEvent, to webView: WKWebView?) {
        guard let webView else { return }
        let js = NativeBridgeScriptBuilder.eventDispatchScript(for: event)
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private static func triggerHaptic(_ kind: NativeHapticKind) {
        #if os(iOS)
        switch kind {
        case .light:
            let generator = UIImpactFeedbackGenerator(style: .light)
            generator.prepare()
            generator.impactOccurred()
        case .medium, .send:
            let generator = UIImpactFeedbackGenerator(style: .medium)
            generator.prepare()
            generator.impactOccurred()
        case .success, .approve:
            let generator = UINotificationFeedbackGenerator()
            generator.prepare()
            generator.notificationOccurred(.success)
        case .warning, .reject:
            let generator = UINotificationFeedbackGenerator()
            generator.prepare()
            generator.notificationOccurred(.warning)
        case .error:
            let generator = UINotificationFeedbackGenerator()
            generator.prepare()
            generator.notificationOccurred(.error)
        case .selection:
            let generator = UISelectionFeedbackGenerator()
            generator.prepare()
            generator.selectionChanged()
        }
        #endif
    }

    private static func presentShareSheet(text: String) {
        #if os(iOS)
        guard let presenter = topMostViewController() else { return }
        let activityVC = UIActivityViewController(activityItems: [text], applicationActivities: nil)
        if let popover = activityVC.popoverPresentationController {
            popover.sourceView = presenter.view
            popover.sourceRect = CGRect(
                x: presenter.view.bounds.midX,
                y: presenter.view.bounds.midY,
                width: 0,
                height: 0
            )
            popover.permittedArrowDirections = []
        }
        presenter.present(activityVC, animated: true)
        #endif
    }

    private static func openExternalURL(_ url: URL) {
        #if os(iOS)
        UIApplication.shared.open(url)
        #endif
    }

    #if os(iOS)
    private static func topMostViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .filter { $0.activationState == .foregroundActive }
        let keyWindow = scenes
            .flatMap(\.windows)
            .first(where: \.isKeyWindow)
        var current = keyWindow?.rootViewController
        while let presented = current?.presentedViewController {
            current = presented
        }
        return current
    }
    #endif
}

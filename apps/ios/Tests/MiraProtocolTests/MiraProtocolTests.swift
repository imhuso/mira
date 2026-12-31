import XCTest
@testable import MiraProtocol
@testable import MiraStore
@testable import MiraUI

final class MiraProtocolTests: XCTestCase {

    // MARK: - PairUriParser & DeepLink Tests

    func testPairUriParserAcceptsTailscaleIPv4AndIPv6() throws {
        let ipv4 = try PairUriParser.parse(
            "mira-pair://100.100.1.10:43191?code=849201&fp=a1b2c3d4e5f60718"
        )
        XCTAssertEqual(ipv4.host, "100.100.1.10")
        XCTAssertEqual(ipv4.port, 43191)
        XCTAssertEqual(ipv4.code, "849201")
        XCTAssertEqual(ipv4.fingerprint, "a1b2c3d4e5f60718")
        XCTAssertEqual(ipv4.httpBaseURL?.absoluteString, "http://100.100.1.10:43191")
        XCTAssertEqual(ipv4.wsURL?.absoluteString, "ws://100.100.1.10:43191/ws")

        let ipv6 = try PairUriParser.parse(
            "mira-pair://[fd7a:115c:a1e0::9a01:64b]:43191?code=123456&fp=ABCDEF0123456789"
        )
        XCTAssertEqual(ipv6.host, "fd7a:115c:a1e0::9a01:64b")
        XCTAssertEqual(ipv6.port, 43191)
        XCTAssertEqual(ipv6.fingerprint, "abcdef0123456789")
        XCTAssertEqual(ipv6.wsURL?.absoluteString, "ws://[fd7a:115c:a1e0::9a01:64b]:43191/ws")
    }

    func testPairUriParserRejectsMagicDnsHostnamesAndMalformedUris() {
        XCTAssertThrowsError(
            try PairUriParser.parse("mira-pair://macbook.tailnet.ts.net:43191?code=111222&fp=a1b2c3d4e5f60718")
        ) { err in
            XCTAssertEqual(err as? PairUriError, .hostnameDisallowed("macbook.tailnet.ts.net"))
        }

        XCTAssertThrowsError(
            try PairUriParser.parse("https://100.100.1.10:43191?code=111222&fp=a1b2c3d4e5f60718")
        ) { err in
            XCTAssertEqual(err as? PairUriError, .invalidScheme)
        }

        XCTAssertThrowsError(
            try PairUriParser.parse("mira-pair://100.100.1.10:43191?fp=a1b2c3d4e5f60718")
        ) { err in
            XCTAssertEqual(err as? PairUriError, .missingCode)
        }

        XCTAssertThrowsError(
            try PairUriParser.parse("mira-pair://100.100.1.10:43191?code=111222&fp=short")
        ) { err in
            XCTAssertEqual(err as? PairUriError, .invalidFingerprint)
        }
    }

    func testDeepLinkParserRoutesAllSupportedTargets() {
        XCTAssertEqual(
            MiraDeepLinkParser.parse("mira://session/01020304-5678-7abc"),
            .session(id: "01020304-5678-7abc")
        )
        XCTAssertEqual(
            MiraDeepLinkParser.parse("mira-dev://inbox"),
            .inbox
        )
        XCTAssertEqual(
            MiraDeepLinkParser.parse("mira://control"),
            .control
        )
        XCTAssertEqual(
            MiraDeepLinkParser.parse("mira://secretary"),
            .secretary
        )
        XCTAssertNil(MiraDeepLinkParser.parse("https://example.com/session/1"))
    }

    // MARK: - Core JSON-RPC Wire Contract Tests

    func testAttentionItemAndScopeErrorWireDecoding() throws {
        let wireJson = """
        {
          "added": [
            {
              "id": "approval:sess_42:req_9",
              "kind": "approval",
              "sessionId": "sess_42",
              "sessionTitle": "Refactor RPC Router",
              "projectName": "mira",
              "sourceId": "req_9",
              "title": "待审批 · bash",
              "summary": "bun run test",
              "riskLevel": "low",
              "createdAt": 1765100000000,
              "actions": [
                {
                  "id": "allow_once",
                  "label": "允许一次",
                  "command": "session.respond",
                  "params": {
                    "sessionId": "sess_42",
                    "requestId": "req_9",
                    "kind": "allow",
                    "scope": "once"
                  },
                  "primary": true
                },
                {
                  "id": "deny",
                  "label": "拒绝",
                  "command": "session.respond",
                  "params": {
                    "sessionId": "sess_42",
                    "requestId": "req_9",
                    "kind": "deny"
                  },
                  "destructive": true
                }
              ]
            }
          ],
          "updated": [],
          "removedIds": ["ask:sess_10:ask_1"],
          "total": 1
        }
        """.data(using: .utf8)!

        let decoded = try JSONDecoder().decode(AttentionChangedPayload.self, from: wireJson)
        XCTAssertEqual(decoded.total, 1)
        XCTAssertEqual(decoded.removedIds, ["ask:sess_10:ask_1"])
        XCTAssertEqual(decoded.added.count, 1)

        let item = decoded.added[0]
        XCTAssertEqual(item.kind, .approval)
        XCTAssertEqual(item.riskLevel, .low)
        XCTAssertEqual(item.actions.count, 2)
        XCTAssertEqual(item.actions[0].command, "session.respond")
        XCTAssertEqual(item.actions[0].params["scope"], .string("once"))

        let scopeErrJson = """
        {
          "code": -32043,
          "message": "Command 'config.set' is not permitted for remote scope 'operate'",
          "data": {
            "code": "COMMAND_FORBIDDEN",
            "reason": "scope",
            "method": "config.set",
            "scope": "operate"
          }
        }
        """.data(using: .utf8)!
        let errObj = try JSONDecoder().decode(JsonRpcErrorObject.self, from: scopeErrJson)
        XCTAssertTrue(errObj.isScopeDenied)
        XCTAssertEqual(errObj.data?.method, "config.set")
    }

    func testBackoffAndRevokeDisconnectDetection() {
        XCTAssertEqual(MiraRpcClient.computeBackoffNanoseconds(attempt: 0), 500_000_000)
        XCTAssertEqual(MiraRpcClient.computeBackoffNanoseconds(attempt: 1), 1_000_000_000)
        XCTAssertEqual(MiraRpcClient.computeBackoffNanoseconds(attempt: 10), 15_000_000_000)

        XCTAssertTrue(MiraRpcClient.isRevokedDisconnect(closeCode: nil, httpStatus: 401))
        XCTAssertTrue(
            MiraRpcClient.isRevokedDisconnect(
                closeCode: URLSessionWebSocketTask.CloseCode(rawValue: 4001),
                httpStatus: 101
            )
        )
        XCTAssertFalse(
            MiraRpcClient.isRevokedDisconnect(
                closeCode: .goingAway,
                httpStatus: 101
            )
        )
    }

    // MARK: - MiraAppStore Multi-Mac, Deep Link & NativeBridge Tests

    @MainActor
    func testStoreMultiMacDeepLinkAndNativeEvents() async throws {
        let profileA = PairedCoreProfile(
            name: "Studio Mac",
            host: "100.100.1.10",
            port: 43191,
            fingerprint: "a1b2c3d4e5f60718",
            deviceId: "dev_1",
            token: "mira_dev_tok_a"
        )
        let profileB = PairedCoreProfile(
            name: "MacBook Pro",
            host: "100.100.1.22",
            port: 43191,
            fingerprint: "1122334455667788",
            deviceId: "dev_2",
            token: "mira_dev_tok_b"
        )
        XCTAssertEqual(profileA.appURL.absoluteString, "http://100.100.1.10:43191/app/?client=ios")
        let ipv6Profile = PairedCoreProfile(
            name: "IPv6 Mac",
            host: "fd7a:115c:a1e0::9a01:64b",
            port: 43191,
            fingerprint: "99aabbccddeeff00",
            deviceId: "dev_3",
            token: "mira_dev_tok_c"
        )
        XCTAssertEqual(ipv6Profile.wsURL.absoluteString, "ws://[fd7a:115c:a1e0::9a01:64b]:43191/ws")

        let credStore = InMemoryCredentialStore(
            initial: StoredCredentialsEnvelope(
                activeProfileId: profileA.id,
                profiles: [profileA, profileB]
            )
        )
        let store = MiraAppStore(credentialStore: credStore)
        XCTAssertEqual(store.profiles.count, 2)
        XCTAssertEqual(store.activeProfile?.name, "Studio Mac")
        XCTAssertTrue(store.isPairedAndAuthorized)

        // Deep link before MiraShell attaches queues pendingWebRoute
        await store.handleDeepLink("mira://session/s1")
        XCTAssertEqual(store.pendingWebRoute, "/session/s1")
        XCTAssertEqual(store.consumePendingWebRoute(), "/session/s1")
        XCTAssertNil(store.pendingWebRoute)

        // Deep link after MiraShell attaches emits navigate event immediately
        var receivedEvents: [MiraNativeEvent] = []
        store.onNativeEvent = { event in
            receivedEvents.append(event)
        }
        await store.handleDeepLink("mira://inbox")
        XCTAssertEqual(receivedEvents, [.navigate(route: "/inbox")])

        // Direct web route path also works
        await store.handleDeepLink("/session/s2")
        XCTAssertEqual(receivedEvents.last, .navigate(route: "/session/s2"))

        // Remove first profile falls back to second Mac
        await store.removeProfile(profileId: profileA.id)
        XCTAssertEqual(store.profiles.count, 1)
        XCTAssertEqual(store.activeProfile?.id, profileB.id)
    }

    func testNativeBridgeMessageParsingAndScriptGeneration() {
        XCTAssertEqual(
            NativeBridgeMessage.parse(["type": "openPairing"]),
            .openPairing
        )
        XCTAssertEqual(
            NativeBridgeMessage.parse(["type": "haptic", "kind": "success"]),
            .haptic(kind: .success)
        )
        XCTAssertEqual(
            NativeBridgeMessage.parse(["type": "haptic", "kind": "approve"]),
            .haptic(kind: .approve)
        )
        XCTAssertEqual(
            NativeBridgeMessage.parse(["type": "haptic", "kind": "reject"]),
            .haptic(kind: .reject)
        )
        XCTAssertEqual(
            NativeBridgeMessage.parse(["type": "haptic", "kind": "send"]),
            .haptic(kind: .send)
        )
        XCTAssertEqual(
            NativeBridgeMessage.parse(["type": "haptic", "kind": "selection"]),
            .haptic(kind: .selection)
        )
        XCTAssertEqual(
            NativeBridgeMessage.parse(["type": "share", "text": "hello"]),
            .share(text: "hello")
        )
        XCTAssertEqual(
            NativeBridgeMessage.parse(["type": "openExternal", "url": "https://example.com"]),
            .openExternal(url: URL(string: "https://example.com")!)
        )
        XCTAssertEqual(
            NativeBridgeMessage.parse(["type": "badge", "count": 5]),
            .badge(count: 5)
        )
        XCTAssertNil(NativeBridgeMessage.parse(["type": "openExternal", "url": "javascript:alert(1)"]))

        let profile = PairedCoreProfile(
            name: "Studio Mac",
            host: "100.100.1.10",
            port: 43192,
            fingerprint: "a1b2c3d4e5f60718",
            deviceId: "dev_1",
            token: "tok_secret"
        )
        let bootstrap = NativeBridgeScriptBuilder.bootstrapScript(
            profile: profile,
            safeAreaInsets: SafeAreaInsetsPayload(top: 47, bottom: 34, left: 0, right: 0)
        )
        XCTAssertTrue(bootstrap.contains("window.location.origin !== \"http:\\/\\/100.100.1.10:43192\"") || bootstrap.contains("window.location.origin !== \"http://100.100.1.10:43192\""))
        XCTAssertTrue(bootstrap.contains("window.__MIRA_NATIVE__"))
        XCTAssertTrue(bootstrap.contains("window.__MIRA_NATIVE_EVENTS__"))
        XCTAssertTrue(bootstrap.contains("\"platform\":\"ios\""))
        XCTAssertTrue(bootstrap.contains("\"deviceId\":\"dev_1\""))
        XCTAssertTrue(bootstrap.contains("\"token\":\"tok_secret\""))
        XCTAssertTrue(bootstrap.contains("ws:\\/\\/100.100.1.10:43192\\/ws"))

        // Origin matching (scheme + host + port) for navigation & message handler guards.
        XCTAssertEqual(
            NativeBridgeScriptBuilder.originString(for: profile.appURL),
            "http://100.100.1.10:43192"
        )
        XCTAssertTrue(
            NativeBridgeScriptBuilder.isSameOrigin(
                URL(string: "http://100.100.1.10:43192/app/?client=ios#/inbox"),
                as: profile.appURL
            )
        )
        XCTAssertFalse(
            NativeBridgeScriptBuilder.isSameOrigin(
                URL(string: "https://evil.example/app/"),
                as: profile.appURL
            )
        )
        XCTAssertFalse(
            NativeBridgeScriptBuilder.isSameOrigin(
                URL(string: "http://100.100.1.10:9999/app/"),
                as: profile.appURL
            )
        )
        XCTAssertTrue(
            NativeBridgeScriptBuilder.isSameSecurityOrigin(
                protocol: "http",
                host: "100.100.1.10",
                port: 43192,
                as: profile.appURL
            )
        )
        XCTAssertFalse(
            NativeBridgeScriptBuilder.isSameSecurityOrigin(
                protocol: "https",
                host: "100.100.1.10",
                port: 43192,
                as: profile.appURL
            )
        )

        let navScript = NativeBridgeScriptBuilder.eventDispatchScript(for: .navigate(route: "/inbox"))
        XCTAssertTrue(navScript.contains("window.__MIRA_NATIVE_EVENTS__"))
        XCTAssertTrue(navScript.contains("\"type\":\"navigate\""))
        XCTAssertTrue(navScript.contains("\"route\":\"\\/inbox\""))

        let connScript = NativeBridgeScriptBuilder.eventDispatchScript(for: .connection(state: "offline"))
        XCTAssertTrue(connScript.contains("\"type\":\"connection\""))
        XCTAssertTrue(connScript.contains("\"state\":\"offline\""))

        let revokeScript = NativeBridgeScriptBuilder.eventDispatchScript(for: .tokenRevoked)
        XCTAssertTrue(revokeScript.contains("\"type\":\"tokenRevoked\""))
    }

    @MainActor
    func testMiraShellCoordinatorBuffersEventsUntilPageReady() {
        let store = MiraAppStore(credentialStore: InMemoryCredentialStore())
        let coordinator = MiraShellCoordinator(
            store: store,
            onLoadingStateChange: { _ in },
            onLoadError: { _ in }
        )
        XCTAssertFalse(coordinator.isPageReady)
        coordinator.enqueueOrDispatch(.navigate(route: "/session/cold-1"))
        coordinator.enqueueOrDispatch(.connection(state: "online"))
        XCTAssertEqual(
            coordinator.pendingNativeEvents,
            [.navigate(route: "/session/cold-1"), .connection(state: "online")]
        )
    }
}

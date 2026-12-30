import Foundation
import Security

public struct PairedCoreProfile: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public var name: String
    public var host: String
    public var port: Int
    public let fingerprint: String
    public let deviceId: String
    public let token: String
    public var lastConnectedAt: Double

    public init(
        id: String? = nil,
        name: String,
        host: String,
        port: Int,
        fingerprint: String,
        deviceId: String,
        token: String,
        lastConnectedAt: Double = Date().timeIntervalSince1970 * 1000
    ) {
        self.id = id ?? "\(fingerprint)@\(host):\(port)"
        self.name = name
        self.host = host
        self.port = port
        self.fingerprint = fingerprint
        self.deviceId = deviceId
        self.token = token
        self.lastConnectedAt = lastConnectedAt
    }

    private static let fallbackWsURL = URL(string: "ws://127.0.0.1/ws")!
    private static let fallbackHttpBaseURL = URL(string: "http://127.0.0.1")!
    private static let fallbackAppURL = URL(string: "http://127.0.0.1/app/?client=ios")!

    private func makeURL(scheme: String, path: String = "", queryItems: [URLQueryItem]? = nil) -> URL? {
        let trimmedHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedHost.isEmpty, port > 0, port <= 65535 else {
            return nil
        }
        var components = URLComponents()
        components.scheme = scheme
        if trimmedHost.hasPrefix("["), trimmedHost.hasSuffix("]") {
            components.host = String(trimmedHost.dropFirst().dropLast())
        } else {
            components.host = trimmedHost
        }
        components.port = port
        if !path.isEmpty {
            components.path = path
        }
        components.queryItems = queryItems
        return components.url
    }

    public var wsURL: URL {
        makeURL(scheme: "ws", path: "/ws") ?? Self.fallbackWsURL
    }

    public var httpBaseURL: URL {
        makeURL(scheme: "http") ?? Self.fallbackHttpBaseURL
    }

    public var appURL: URL {
        makeURL(
            scheme: "http",
            path: "/app/",
            queryItems: [URLQueryItem(name: "client", value: "ios")]
        ) ?? Self.fallbackAppURL
    }
}

public struct StoredCredentialsEnvelope: Codable, Sendable, Equatable {
    public var activeProfileId: String?
    public var profiles: [PairedCoreProfile]

    public init(activeProfileId: String? = nil, profiles: [PairedCoreProfile] = []) {
        self.activeProfileId = activeProfileId
        self.profiles = profiles
    }
}

public protocol CredentialStoring: Sendable {
    func load() throws -> StoredCredentialsEnvelope
    func save(_ envelope: StoredCredentialsEnvelope) throws
    func clear() throws
}

public final class InMemoryCredentialStore: CredentialStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var current: StoredCredentialsEnvelope

    public init(initial: StoredCredentialsEnvelope = StoredCredentialsEnvelope()) {
        self.current = initial
    }

    public func load() throws -> StoredCredentialsEnvelope {
        lock.lock()
        defer { lock.unlock() }
        return current
    }

    public func save(_ envelope: StoredCredentialsEnvelope) throws {
        lock.lock()
        defer { lock.unlock() }
        current = envelope
    }

    public func clear() throws {
        lock.lock()
        defer { lock.unlock() }
        current = StoredCredentialsEnvelope()
    }
}

public final class KeychainCredentialStore: CredentialStoring, Sendable {
    private let service: String
    private let account: String
    private let accessGroup: String?

    public init(
        service: String = "app.mira.ios.credentials",
        account: String = "paired_cores_v1",
        accessGroup: String? = nil
    ) {
        self.service = service
        self.account = account
        self.accessGroup = accessGroup
    }

    private func baseQuery() -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if let accessGroup, !accessGroup.isEmpty {
            query[kSecAttrAccessGroup as String] = accessGroup
        }
        return query
    }

    public func load() throws -> StoredCredentialsEnvelope {
        var query = baseQuery()
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound {
            return StoredCredentialsEnvelope()
        }
        guard status == errSecSuccess, let data = item as? Data else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
        return try JSONDecoder().decode(StoredCredentialsEnvelope.self, from: data)
    }

    public func save(_ envelope: StoredCredentialsEnvelope) throws {
        let encoded = try JSONEncoder().encode(envelope)
        let query = baseQuery()
        let attributes: [String: Any] = [
            kSecValueData as String: encoded,
            // Allow background push action handlers to authenticate while device is locked after first unlock.
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecItemNotFound {
            var addQuery = query
            for (k, v) in attributes {
                addQuery[k] = v
            }
            let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
            guard addStatus == errSecSuccess else {
                throw NSError(domain: NSOSStatusErrorDomain, code: Int(addStatus))
            }
        } else if updateStatus != errSecSuccess {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(updateStatus))
        }
    }

    public func clear() throws {
        let status = SecItemDelete(baseQuery() as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
    }
}

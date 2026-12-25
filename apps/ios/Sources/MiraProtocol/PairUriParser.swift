import Foundation

public struct ParsedPairUri: Sendable, Equatable {
    public let host: String
    public let port: Int
    public let code: String
    public let fingerprint: String

    public var httpBaseURL: URL? {
        let formattedHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        return URL(string: "http://\(formattedHost):\(port)")
    }

    public var wsURL: URL? {
        let formattedHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        return URL(string: "ws://\(formattedHost):\(port)/ws")
    }
}

public enum PairUriError: Error, LocalizedError, Equatable {
    case invalidScheme
    case missingHostOrPort
    case hostnameDisallowed(String)
    case missingCode
    case invalidFingerprint

    public var errorDescription: String? {
        switch self {
        case .invalidScheme:
            return "Expected a mira-pair:// QR code."
        case .missingHostOrPort:
            return "Pairing URI is missing host IP or port."
        case .hostnameDisallowed(let host):
            return "Host \"\(host)\" must be a numeric IP address (MagicDNS hostnames are not used on iOS)."
        case .missingCode:
            return "Pairing URI is missing the one-time code."
        case .invalidFingerprint:
            return "Pairing URI has an invalid Core fingerprint."
        }
    }
}

public enum PairUriParser {
    public static func parse(_ raw: String) throws -> ParsedPairUri {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "mira-pair" else {
            throw PairUriError.invalidScheme
        }
        guard let rawHost = components.host, !rawHost.isEmpty,
              let port = components.port, (1...65535).contains(port) else {
            throw PairUriError.missingHostOrPort
        }
        let cleanHost = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        guard isNumericIPAddress(cleanHost) else {
            throw PairUriError.hostnameDisallowed(cleanHost)
        }
        let queryMap = Dictionary(
            uniqueKeysWithValues: (components.queryItems ?? []).compactMap { item -> (String, String)? in
                guard let val = item.value, !val.isEmpty else { return nil }
                return (item.name, val)
            }
        )
        guard let code = queryMap["code"], !code.isEmpty else {
            throw PairUriError.missingCode
        }
        guard let fp = queryMap["fp"],
              fp.count >= 16,
              fp.allSatisfy({ $0.isHexDigit }) else {
            throw PairUriError.invalidFingerprint
        }
        return ParsedPairUri(host: cleanHost, port: port, code: code, fingerprint: fp.lowercased())
    }

    public static func isNumericIPAddress(_ host: String) -> Bool {
        // IPv4 literal check
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        if parts.count == 4 {
            return parts.allSatisfy { seg in
                guard let n = Int(seg), (0...255).contains(n) else { return false }
                return String(n) == seg
            }
        }
        // IPv6 literal check
        if host.contains(":") {
            let allowed = CharacterSet(charactersIn: "0123456789abcdefABCDEF:")
            return host.unicodeScalars.allSatisfy { allowed.contains($0) }
        }
        return false
    }
}

public enum MiraDeepLinkRoute: Sendable, Equatable {
    case inbox
    case session(id: String)
    case control
    case secretary

    public var webRoute: String {
        switch self {
        case .inbox:
            return "/inbox"
        case .session(let id):
            return "/session/\(id)"
        case .control:
            return "/control"
        case .secretary:
            return "/secretary"
        }
    }
}

public enum MiraDeepLinkParser {
    public static func parse(_ raw: String) -> MiraDeepLinkRoute? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "mira" || scheme == "mira-dev" else {
            return nil
        }
        let domain = components.host?.lowercased() ?? ""
        let pathSegments = components.path
            .split(separator: "/")
            .map { String($0).removingPercentEncoding ?? String($0) }

        switch domain {
        case "session":
            if let sid = pathSegments.first, !sid.isEmpty {
                return .session(id: sid)
            }
            return nil
        case "inbox", "attention":
            return .inbox
        case "control", "settings", "daemon", "automations":
            return .control
        case "secretary":
            return .secretary
        default:
            return nil
        }
    }
}

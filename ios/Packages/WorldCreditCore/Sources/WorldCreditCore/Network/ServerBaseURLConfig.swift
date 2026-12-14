import Foundation

public enum ServerBaseURLValidationError: LocalizedError, Equatable, Sendable {
    case empty
    case invalidFormat
    case unsupportedScheme(String)
    case embeddedCredentialsNotAllowed
    case missingHost
    case queryOrFragmentNotAllowed

    public var errorDescription: String? {
        switch self {
        case .empty:
            return "请输入服务器地址"
        case .invalidFormat:
            return "服务器地址格式无效，请输入完整域名或 URL（如 https://app.all-bill.com）"
        case .unsupportedScheme(let scheme):
            return "不支持的协议「\(scheme)」，仅支持 https 或 http"
        case .embeddedCredentialsNotAllowed:
            return "服务器地址不能包含用户名或密码"
        case .missingHost:
            return "服务器地址缺少有效的主机名"
        case .queryOrFragmentNotAllowed:
            return "服务器地址不能包含查询参数（?）或锚点（#）"
        }
    }
}

/// 管理 App 与 Share Extension 共享的后端 Base URL 配置。
public enum ServerBaseURLConfig: Sendable {
    public static let defaultURLString = "https://app.all-bill.com"
    public static let defaultURL = URL(string: "https://app.all-bill.com")!
    public static let appGroupId = "group.com.chunfenshijie.worldcredit"
    public static let storageKey = "worldcredit_custom_base_url"

    public static func sharedDefaults() -> UserDefaults {
        UserDefaults(suiteName: appGroupId) ?? .standard
    }

    /// 校验并归一化用户输入的 Base URL：
    /// - 去除首尾空白；未填协议时默认补全 `https://`
    /// - 仅允许 `https` / `http`，禁止内嵌凭据、query 与 fragment
    /// - 去除路径末尾多余斜杠，保证与 `appendingPathComponent` 拼接一致
    public static func normalize(_ raw: String) throws -> URL {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw ServerBaseURLValidationError.empty
        }
        guard trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else {
            throw ServerBaseURLValidationError.invalidFormat
        }

        let candidate = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        guard var components = URLComponents(string: candidate) else {
            throw ServerBaseURLValidationError.invalidFormat
        }

        guard let scheme = components.scheme?.lowercased(), !scheme.isEmpty else {
            throw ServerBaseURLValidationError.invalidFormat
        }
        guard scheme == "https" || scheme == "http" else {
            throw ServerBaseURLValidationError.unsupportedScheme(scheme)
        }
        if components.user != nil || components.password != nil {
            throw ServerBaseURLValidationError.embeddedCredentialsNotAllowed
        }
        guard let host = components.host, !host.isEmpty else {
            throw ServerBaseURLValidationError.missingHost
        }
        if components.query != nil || components.fragment != nil {
            throw ServerBaseURLValidationError.queryOrFragmentNotAllowed
        }

        components.scheme = scheme
        components.host = host.lowercased()

        // 移除末尾多余斜杠；根路径统一置空，子路径保留前缀（如 /worldcredit）。
        var path = components.path
        while path.hasSuffix("/") {
            path.removeLast()
        }
        components.path = path

        guard let normalized = components.url else {
            throw ServerBaseURLValidationError.invalidFormat
        }
        return normalized
    }

    public static func currentURL(defaults: UserDefaults? = nil) -> URL {
        let store = defaults ?? sharedDefaults()
        if let saved = store.string(forKey: storageKey),
           let normalized = try? normalize(saved) {
            return normalized
        }
        return defaultURL
    }

    public static func isCustomURL(_ url: URL) -> Bool {
        let normalizedCurrent = (try? normalize(url.absoluteString)) ?? url
        return normalizedCurrent.absoluteString != defaultURL.absoluteString
    }

    /// 供设置页与登录页展示的精简文本：默认 HTTPS 且无端口/子路径时仅显示 host，其余显示完整 URL。
    public static func displayText(for url: URL) -> String {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(),
              let host = components.host, !host.isEmpty else {
            return url.absoluteString
        }
        let hasPath = !components.path.isEmpty && components.path != "/"
        if scheme == "https" && components.port == nil && !hasPath {
            return host
        }
        return url.absoluteString
    }

    @discardableResult
    public static func save(_ raw: String, defaults: UserDefaults? = nil) throws -> URL {
        let normalized = try normalize(raw)
        let store = defaults ?? sharedDefaults()
        if normalized.absoluteString == defaultURL.absoluteString {
            store.removeObject(forKey: storageKey)
        } else {
            store.set(normalized.absoluteString, forKey: storageKey)
        }
        return normalized
    }

    public static func reset(defaults: UserDefaults? = nil) {
        let store = defaults ?? sharedDefaults()
        store.removeObject(forKey: storageKey)
    }
}

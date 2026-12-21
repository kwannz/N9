// 职责：记录哪些已认证连接持有助手会话。
// 边界：纯状态机，对端认证由 main.swift 完成后传入。
// 不变量：最后一条已认证连接断开后会话永久关闭，不能被重新认领。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

public struct AgentSessionConnectionID: Hashable, Sendable {
    public let rawValue: UInt64

    public init(rawValue: UInt64) {
        self.rawValue = rawValue
    }
}

public enum AgentSessionRegistration: Sendable {
    case rejected
    case claimed
    case retained
}

public struct AgentSessionOwnership: Sendable {
    private var authenticatedConnections: Set<AgentSessionConnectionID> = []
    private var wasClaimed = false
    private var sessionClosed = false

    public init() {}

    public mutating func registerConnection(
        _ connection: AgentSessionConnectionID,
        authenticated: Bool
    ) -> AgentSessionRegistration {
        guard authenticated, !sessionClosed else { return .rejected }
        let inserted = authenticatedConnections.insert(connection).inserted
        guard inserted else { return .rejected }
        guard !wasClaimed else { return .retained }
        wasClaimed = true
        return .claimed
    }

    public mutating func disconnect(_ connection: AgentSessionConnectionID) -> Bool {
        guard authenticatedConnections.remove(connection) != nil else { return false }
        guard wasClaimed, authenticatedConnections.isEmpty else { return false }
        sessionClosed = true
        return true
    }
}

public func isAuthenticatedAgentSession(
    expectedToken: String?,
    requestToken: String?,
    authorizedPeer: Bool
) -> Bool {
    guard authorizedPeer else { return false }
    guard let expectedToken else { return true }
    return requestToken == expectedToken
}

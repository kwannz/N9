// 职责：规定哪些 N9 应用可以驱动本助手、哪些应用永远不可被操作，以及何时要求签名团队一致。
// 边界：纯策略；进程、签名与安装位置由 main.swift 读取后传入。
// 不变量：打包后的助手只信任正式版 N9；N9 自身（含开发版与助手）一律不可被操作，否则代理能点掉自己的审批提示。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

public enum TrustedN9Application {
    private static let releaseBundleId = "com.n9tools.n9"

    /// Whether the desktop app with this bundle id may have started the server that drives the helper.
    public static func isTrusted(bundleId: String, helperIsPackaged: Bool) -> Bool {
        if bundleId == releaseBundleId { return true }
        guard !helperIsPackaged else { return false }
        // electron-launcher.mjs names each checkout's dev app `com.n9tools.n9.dev.<checkout>`.
        return bundleId == "com.n9tools.n9.dev" ||
            bundleId.hasPrefix("com.n9tools.n9.dev.") ||
            bundleId == "com.github.Electron"
    }

    /// N9's own windows hold the approval prompts that limit the agent, so no agent may read or act on them.
    public static func isProtected(bundleId: String) -> Bool {
        // Launch Services matches bundle ids without regard to case.
        let id = bundleId.lowercased()
        return id == releaseBundleId || id.hasPrefix("\(releaseBundleId).")
    }

    /// Packaging nests the helper in the desktop app; dev builds run it from the SwiftPM build directory.
    public static func isPackaged(helperBundlePath: String) -> Bool {
        helperBundlePath.contains(".app/Contents/Resources/computer-use/")
    }
}

/// Decides when the helper demands that its socket peer is signed by the helper's own team.
public enum AgentPeerSigningPolicy {
    /// The Team ID a peer must carry, or nil when the helper falls back to bundle-id matching.
    public static func requiredPeerTeamIdentifier(
        helperTeamIdentifier: String?,
        helperHasHardenedRuntime: Bool
    ) -> String? {
        // Why hardened runtime and not the Team ID alone: a dev build can sign the helper with a
        // local Apple Development identity while its Electron peer stays ad-hoc, so a Team ID alone
        // would lock every dev build out. Only release signing adds the runtime.
        guard helperHasHardenedRuntime,
              let helperTeamIdentifier,
              !helperTeamIdentifier.isEmpty
        else {
            return nil
        }
        return helperTeamIdentifier
    }
}

// 职责：规定哪些 N9 应用可以驱动本助手，以及何时要求签名团队一致。
// 边界：纯策略；进程、签名与安装位置由 main.swift 读取后传入。
// 不变量：打包后的助手只信任正式版 N9；开发助手另外信任同一份代码检出里的服务端。N9 自己的窗口允许被操作，因此审批提示不构成对 full-access 代理的限制。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import Foundation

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

    /// Packaging nests the helper in the desktop app; dev builds run it from the SwiftPM build directory.
    public static func isPackaged(helperBundlePath: String) -> Bool {
        helperBundlePath.contains(".app/Contents/Resources/computer-use/")
    }

    /// Whether `command` runs the server of the checkout that built this helper. `vp run dev` starts
    /// that server from a terminal, so no N9 app is its parent; the socket token still applies.
    public static func isCheckoutServer(
        command: String,
        workingDirectory: String?,
        helperBundlePath: String
    ) -> Bool {
        let buildOutput = "/native/computer-use-macos/.build/release/N9 Computer Use.app"
        guard helperBundlePath.hasSuffix(buildOutput) else { return false }
        let checkout = String(helperBundlePath.dropLast(buildOutput.count))
        let arguments = " " + command.trimmingCharacters(in: .whitespacesAndNewlines) + " "
        return ["src/bin.ts", "dist/bin.mjs"].contains { file in
            let entry = "\(checkout)/apps/server/\(file)"
            if arguments.contains(" \(entry) ") { return true }
            // The dev launcher passes the entry relative to apps/server.
            guard let workingDirectory, entry.hasPrefix(workingDirectory + "/") else { return false }
            return arguments.contains(" \(entry.dropFirst(workingDirectory.count + 1)) ")
        }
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

// 职责：验证谁可以驱动助手，以及哪些应用不可被驱动。
// 边界：只测策略函数，不启动助手也不读取真实签名。
// 不变量：打包后的助手只认正式应用；开发助手只额外接受同一份检出的服务端。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

@testable import N9ComputerUseMacOSCore
import XCTest

final class AgentPeerSigningPolicyTests: XCTestCase {
    func testReleaseSignedHelperRequiresItsOwnTeam() {
        XCTAssertEqual(
            AgentPeerSigningPolicy.requiredPeerTeamIdentifier(
                helperTeamIdentifier: "6CX3WHS9HZ",
                helperHasHardenedRuntime: true
            ),
            "6CX3WHS9HZ"
        )
    }

    func testDevHelperSignedWithALocalIdentityKeepsBundleIdMatching() {
        // Why: a dev build can sign the helper with a local identity but runs an ad-hoc Electron peer.
        XCTAssertNil(
            AgentPeerSigningPolicy.requiredPeerTeamIdentifier(
                helperTeamIdentifier: "69CPZ5VT3L",
                helperHasHardenedRuntime: false
            )
        )
    }

    func testAdHocHelperKeepsBundleIdMatching() {
        XCTAssertNil(
            AgentPeerSigningPolicy.requiredPeerTeamIdentifier(
                helperTeamIdentifier: nil,
                helperHasHardenedRuntime: false
            )
        )
        XCTAssertNil(
            AgentPeerSigningPolicy.requiredPeerTeamIdentifier(
                helperTeamIdentifier: "",
                helperHasHardenedRuntime: true
            )
        )
    }

    func testOnlyADevHelperTrustsDevApps() {
        let devApps = ["com.n9tools.n9.dev", "com.n9tools.n9.dev.checkout", "com.github.Electron"]
        for helperIsPackaged in [true, false] {
            XCTAssertTrue(TrustedN9Application.isTrusted(bundleId: "com.n9tools.n9", helperIsPackaged: helperIsPackaged))
            for app in devApps {
                XCTAssertEqual(
                    TrustedN9Application.isTrusted(bundleId: app, helperIsPackaged: helperIsPackaged),
                    !helperIsPackaged,
                    app
                )
            }
            for app in ["com.n9tools.n9x", "com.n9tools.n9.computer-use", "org.nodejs.node", ""] {
                XCTAssertFalse(TrustedN9Application.isTrusted(bundleId: app, helperIsPackaged: helperIsPackaged), app)
            }
        }
        XCTAssertTrue(TrustedN9Application.isPackaged(
            helperBundlePath: "/Applications/N9.app/Contents/Resources/computer-use/N9 Computer Use.app"
        ))
        XCTAssertFalse(TrustedN9Application.isPackaged(
            helperBundlePath: "/src/n9/native/computer-use-macos/.build/release/N9 Computer Use.app"
        ))
    }

    func testADevHelperAcceptsOnlyItsOwnCheckoutsServer() {
        func accepts(
            _ command: String,
            in directory: String? = nil,
            helper: String = "/my src/n9/native/computer-use-macos/.build/release/N9 Computer Use.app"
        ) -> Bool {
            TrustedN9Application.isCheckoutServer(
                command: command,
                workingDirectory: directory,
                helperBundlePath: helper
            )
        }
        // `ps` ends its output with a newline.
        XCTAssertTrue(accepts("/usr/bin/node src/bin.ts\n", in: "/my src/n9/apps/server"))
        XCTAssertTrue(accepts("node apps/server/src/bin.ts serve", in: "/my src/n9"))
        XCTAssertTrue(accepts("node /my src/n9/apps/server/dist/bin.mjs --port 1", in: "/"))
        XCTAssertFalse(accepts("node src/bin.ts", in: "/my src/other/apps/server"))
        XCTAssertFalse(accepts("node src/bin.ts", in: nil))
        XCTAssertFalse(accepts("node other.js", in: "/my src/n9/apps/server"))
        XCTAssertFalse(accepts("node src/bin.ts.js", in: "/my src/n9/apps/server"))
        XCTAssertFalse(accepts(
            "node src/bin.ts",
            in: "/my src/n9/apps/server",
            helper: "/Applications/N9.app/Contents/Resources/computer-use/N9 Computer Use.app"
        ))
    }
}

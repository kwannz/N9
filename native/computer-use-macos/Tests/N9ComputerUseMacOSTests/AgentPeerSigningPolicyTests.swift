// 职责：验证谁可以驱动助手，以及哪些应用不可被驱动。
// 边界：只测策略函数，不启动助手也不读取真实签名。
// 不变量：打包后的助手只认正式应用；N9 自身永远不可被操作。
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

    func testEveryAppThatCanStartTheHelperAsN9IsProtectedFromIt() {
        for app in ["com.n9tools.n9", "com.n9tools.n9.dev.checkout", "com.n9tools.n9.computer-use", "COM.N9TOOLS.N9"] {
            XCTAssertTrue(TrustedN9Application.isProtected(bundleId: app), app)
        }
        for app in ["com.n9tools.n9x", "com.apple.TextEdit"] {
            XCTAssertFalse(TrustedN9Application.isProtected(bundleId: app), app)
        }
    }
}

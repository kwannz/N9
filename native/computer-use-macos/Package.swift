// swift-tools-version: 6.0
// 职责：声明 macOS computer use 助手的核心库、可执行文件与测试目标。
// 边界：由 apps/desktop/scripts/build-computer-use.mjs 构建并封装为 .app。
// 不变量：最低系统版本由该脚本读取并写入 LSMinimumSystemVersion，此处是唯一来源。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import PackageDescription

let package = Package(
    name: "N9ComputerUseMacOS",
    platforms: [
        .macOS("13.4")
    ],
    products: [
        .library(
            name: "N9ComputerUseMacOSCore",
            targets: ["N9ComputerUseMacOSCore"]
        ),
        .executable(
            name: "n9-computer-use-macos",
            targets: ["N9ComputerUseMacOS"]
        )
    ],
    targets: [
        .target(
            name: "N9ComputerUseMacOSCore",
            path: "Sources/N9ComputerUseMacOSCore"
        ),
        .executableTarget(
            name: "N9ComputerUseMacOS",
            dependencies: ["N9ComputerUseMacOSCore"],
            path: "Sources/N9ComputerUseMacOS"
        ),
        .testTarget(
            name: "N9ComputerUseMacOSTests",
            dependencies: ["N9ComputerUseMacOSCore"],
            path: "Tests/N9ComputerUseMacOSTests"
        )
    ]
)

// 职责：构建 macOS computer use 助手，封装成带图标与 Info.plist 的 "N9 Computer Use.app" 并签名。
// 边界：源码在 native/computer-use-macos；打包由 scripts/build-desktop-artifact.ts 传 --output 调用，开发构建写入 .build/release。
// 不变量：打包用 ad-hoc 签名，正式签名由打包流程统一完成；开发构建优先用本机的 Apple Development 证书；--output 构建失败必须报错，开发构建失败只跳过；从不启动助手。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

// oxlint-disable-next-line n9code/no-global-process-runtime -- The Swift compiler targets the actual host; this script has no Effect runtime.
const hostArch = process.arch;
// oxlint-disable-next-line n9code/no-global-process-runtime -- AppKit and ScreenCaptureKit exist only in the macOS SDK.
const hostPlatform = process.platform;

const APP_NAME = "N9 Computer Use";
const EXECUTABLE = "n9-computer-use-macos";
const BUNDLE_ID = "com.n9tools.n9.computer-use";

const { values } = NodeUtil.parseArgs({
  options: { output: { type: "string" }, arch: { type: "string", default: hostArch } },
});
// Packaging passes --output and must not ship without the helper; dev builds only lose the feature.
const required = values.output !== undefined;

const run = (command, args) => NodeChildProcess.execFileSync(command, args, { stdio: "inherit" });

if (hostPlatform !== "darwin") {
  if (required) throw new Error("The computer use helper can only be built on macOS.");
} else {
  const targets = { arm64: ["arm64"], x64: ["x86_64"], universal: ["arm64", "x86_64"] }[
    values.arch
  ];
  if (targets === undefined) throw new Error(`Unsupported macOS architecture: ${values.arch}`);
  const script = NodeURL.fileURLToPath(import.meta.url);
  const repoRoot = NodePath.resolve(NodePath.dirname(script), "../../..");
  const root = NodePath.join(repoRoot, "native/computer-use-macos");
  const manifest = NodePath.join(root, "Package.swift");
  const sources = NodePath.join(root, "Sources");
  const icon = NodePath.join(repoRoot, "assets/prod/black-macos-1024.png");
  const output = values.output ?? NodePath.join(root, ".build/release", `${APP_NAME}.app`);
  // Rebuilding changes an ad-hoc signature, which macOS treats as a new app without its permissions.
  const inputs = [
    script,
    manifest,
    icon,
    ...NodeFS.readdirSync(sources, { recursive: true }).map((file) => NodePath.join(sources, file)),
  ];
  const builtAt = NodeFS.statSync(NodePath.join(output, "Contents/MacOS", EXECUTABLE), {
    throwIfNoEntry: false,
  })?.mtimeMs;
  if (
    required ||
    builtAt === undefined ||
    inputs.some((file) => NodeFS.statSync(file).mtimeMs > builtAt)
  ) {
    const deploymentTarget = /\.macOS\("([^"]+)"\)/u.exec(
      NodeFS.readFileSync(manifest, "utf8"),
    )?.[1];
    if (deploymentTarget === undefined) throw new Error(`No macOS version found in ${manifest}`);
    NodeFS.mkdirSync(NodePath.dirname(output), { recursive: true });
    const temporary = NodeFS.mkdtempSync(`${output}.`);
    try {
      const slices = targets.map((target) => {
        const triple = `${target}-apple-macosx`;
        // Outside .build/release, which SwiftPM would otherwise replace with a link to one architecture.
        const scratch = NodePath.join(root, ".build/swiftpm");
        run("swift", [
          "build",
          "--configuration=release",
          `--package-path=${root}`,
          `--scratch-path=${scratch}`,
          `--triple=${triple}`,
          `--product=${EXECUTABLE}`,
          // SwiftPM 6.4's default build system no longer writes the <triple>/release layout read below.
          "--build-system=native",
        ]);
        return NodePath.join(scratch, triple, "release", EXECUTABLE);
      });
      const app = NodePath.join(temporary, `${APP_NAME}.app`);
      const executable = NodePath.join(app, "Contents/MacOS", EXECUTABLE);
      const resources = NodePath.join(app, "Contents/Resources");
      NodeFS.mkdirSync(NodePath.dirname(executable), { recursive: true });
      NodeFS.mkdirSync(resources, { recursive: true });
      run("lipo", ["-create", ...slices, "-output", executable]);
      run("strip", ["-x", executable]);
      buildIcon(icon, temporary, NodePath.join(resources, "AppIcon.icns"));
      NodeFS.writeFileSync(
        NodePath.join(app, "Contents/Info.plist"),
        infoPlist(deploymentTarget),
        "utf8",
      );
      signHelper(app);
      NodeFS.rmSync(output, { recursive: true, force: true });
      NodeFS.renameSync(app, output);
    } catch (cause) {
      if (required) {
        throw new Error("Building the computer use helper failed; it needs Xcode 16 or later.", {
          cause,
        });
      }
      console.warn(
        "Skipping the computer use helper, which failed to build (it needs Xcode 16 or later); computer use is unavailable in this build.",
      );
    } finally {
      NodeFS.rmSync(temporary, { recursive: true, force: true });
    }
  }
}

function signHelper(app) {
  const sign = (identity) =>
    run("codesign", ["--force", "--timestamp=none", "--sign", identity, app]);
  const explicit = process.env.N9CODE_COMPUTER_USE_SIGN_IDENTITY;
  if (explicit !== undefined) return sign(explicit);
  const development = required ? undefined : findDevelopmentIdentity();
  if (development !== undefined) {
    try {
      return sign(development);
    } catch {
      console.warn(`Could not sign the computer use helper with "${development}"; signing ad hoc.`);
    }
  }
  sign("-");
}

/** A certificate keeps the macOS permissions across dev rebuilds, which an ad-hoc signature loses. */
function findDevelopmentIdentity() {
  try {
    const identities = NodeChildProcess.execFileSync(
      "security",
      ["find-identity", "-v", "-p", "codesigning"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return /"(Apple Development:[^"]+)"/u.exec(identities)?.[1];
  } catch {
    return undefined;
  }
}

function buildIcon(source, temporary, destination) {
  const iconset = NodePath.join(temporary, "AppIcon.iconset");
  NodeFS.mkdirSync(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const [scale, suffix] of [
      [1, ""],
      [2, "@2x"],
    ]) {
      const pixels = String(size * scale);
      const file = NodePath.join(iconset, `icon_${size}x${size}${suffix}.png`);
      NodeChildProcess.execFileSync("sips", ["-z", pixels, pixels, source, "--out", file], {
        stdio: ["ignore", "ignore", "inherit"],
      });
    }
  }
  run("iconutil", ["-c", "icns", iconset, "-o", destination]);
}

function infoPlist(deploymentTarget) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>${EXECUTABLE}</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>${deploymentTarget}</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAccessibilityUsageDescription</key>
  <string>N9 Computer Use needs Accessibility permission to read and interact with app interfaces when you ask N9 to use apps.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>N9 Computer Use needs Screen Recording permission to capture app windows when you ask N9 to inspect your screen.</string>
</dict>
</plist>
`;
}

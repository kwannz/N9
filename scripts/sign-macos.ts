// 职责：electron-builder 的 macOS 签名钩子，合并 codesign 调用并为 computer use 助手单独指定 entitlements。
// 边界：由 scripts/build-desktop-artifact.ts 的 mac.sign 加载；证书、公证与其他文件的选项都由 electron-builder 决定。
// 不变量：助手持有辅助功能与屏幕录制权限，签名时不得带任何 entitlement，但必须保留 hardened runtime 与时间戳。
import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

const COMPUTER_USE_HELPER = "/Contents/Resources/computer-use/N9 Computer Use.app";

/** electron-builder gives every nested app Electron's JIT and library-loading exceptions. */
export const withoutHelperEntitlements =
  (optionsForFile: SignOptions["optionsForFile"]): NonNullable<SignOptions["optionsForFile"]> =>
  (filePath, context) => {
    const options = optionsForFile?.(filePath, context) ?? {};
    // osx-sign writes the array out as an entitlements file, here an empty one.
    return filePath.includes(COMPUTER_USE_HELPER) ? { ...options, entitlements: [] } : options;
  };

export default async function sign(options: SignOptions): Promise<void> {
  await signApplication({
    ...options,
    batchCodesignCalls: true,
    optionsForFile: withoutHelperEntitlements(options.optionsForFile),
  });
}

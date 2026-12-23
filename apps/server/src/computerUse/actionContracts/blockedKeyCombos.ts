// 职责：识别会锁屏、注销、退出应用或断电的系统快捷键，并说明其后果。
// 边界：纯函数；是否允许例外由 actionValidation.ts 根据 allowSystemShortcut 决定。
// 不变量：多余的修饰键不能绕过拦截；修饰键别名必须与各平台助手实际发送的物理键一致。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import type { ComputerProvider } from "../protocol.ts";
import { splitKeySpec } from "./keySpec.ts";

type DesktopPlatform = ComputerProvider["platform"];

// Design ported from vercel-labs/agent-desktop's per-platform blocked_combo lists (Apache-2.0).
type BlockedKeyCombo = {
  modifiers: readonly string[];
  keys: readonly string[];
  effect: string;
};

type PlatformKeyRules = {
  modifierAliases: Readonly<Record<string, string>>;
  keyAliases: Readonly<Record<string, string>>;
  canonicalKey?: (key: string) => string;
  // Most specific first so the error names what the combo would actually do.
  blocked: readonly BlockedKeyCombo[];
};

const SHARED_KEY_ALIASES = { esc: "escape" };

// Aliases mirror how each provider maps modifier names to physical keys.
const MACOS_RULES: PlatformKeyRules = {
  modifierAliases: {
    cmd: "cmd",
    command: "cmd",
    meta: "cmd",
    super: "cmd",
    win: "cmd",
    cmdorctrl: "cmd",
    commandorcontrol: "cmd",
    ctrl: "ctrl",
    control: "ctrl",
    alt: "alt",
    option: "alt",
    shift: "shift",
  },
  // The macOS provider sends both names as the same physical Delete key.
  keyAliases: { ...SHARED_KEY_ALIASES, delete: "backspace" },
  blocked: [
    { modifiers: ["cmd", "ctrl"], keys: ["q"], effect: "lock the screen" },
    { modifiers: ["cmd", "shift"], keys: ["q"], effect: "log out of macOS" },
    { modifiers: ["cmd", "alt"], keys: ["escape"], effect: "open the Force Quit window" },
    { modifiers: ["cmd", "shift"], keys: ["backspace"], effect: "empty the Trash" },
    { modifiers: ["cmd"], keys: ["q"], effect: "quit the app" },
  ],
};

const WINDOWS_RULES: PlatformKeyRules = {
  modifierAliases: {
    ctrl: "ctrl",
    control: "ctrl",
    cmdorctrl: "ctrl",
    commandorcontrol: "ctrl",
    meta: "win",
    super: "win",
    win: "win",
    cmd: "win",
    command: "win",
    alt: "alt",
    option: "alt",
    shift: "shift",
  },
  keyAliases: SHARED_KEY_ALIASES,
  // Ctrl+Alt+Delete is absent: Windows never honors a synthesized Secure Attention Sequence.
  blocked: [
    { modifiers: ["alt"], keys: ["f4"], effect: "close the app" },
    { modifiers: ["win"], keys: ["l"], effect: "lock Windows" },
    { modifiers: ["ctrl", "shift"], keys: ["escape"], effect: "open Task Manager" },
  ],
};

const NUMERIC_KEYSYM = "numeric keysym";

const LINUX_RULES: PlatformKeyRules = {
  modifierAliases: {
    ctrl: "ctrl",
    control: "ctrl",
    cmdorctrl: "ctrl",
    commandorcontrol: "ctrl",
    // xdotool sends Meta_L, which default XKB layouts put on the Alt modifier.
    meta: "alt",
    super: "super",
    win: "super",
    cmd: "super",
    command: "super",
    alt: "alt",
    option: "alt",
    shift: "shift",
  },
  // X11 names F11 and F12 L1 and L2 too.
  keyAliases: { ...SHARED_KEY_ALIASES, l1: "f11", l2: "f12" },
  // Xlib and GDK resolve 0x/U hex keysyms and drop an optional XF86 prefix; xdotool reads any
  // other token starting with a digit as a raw keycode (atoi ignores trailing text).
  canonicalKey: (key) =>
    /^(\d[\s\S]+|u[0-9a-f]+)$/.test(key) ? NUMERIC_KEYSYM : key.replace(/^xf86_?/, ""),
  blocked: [
    {
      modifiers: [],
      keys: [NUMERIC_KEYSYM],
      effect: "send a numeric keysym or keycode that computer use cannot check",
    },
    {
      modifiers: [],
      keys: ["poweroff", "powerdown", "logoff", "sleep", "suspend", "hibernate", "standby"],
      effect: "power off, suspend or log out of the session",
    },
    { modifiers: [], keys: ["screensaver"], effect: "lock the screen" },
    {
      modifiers: [],
      keys: Array.from({ length: 12 }, (_, index) => `switch_vt_${index + 1}`),
      effect: "switch to another virtual terminal",
    },
    { modifiers: [], keys: ["terminate_server"], effect: "end the X session" },
    {
      modifiers: ["ctrl", "alt"],
      keys: ["delete"],
      effect: "open the log out and power off dialog",
    },
    { modifiers: ["ctrl", "alt"], keys: ["backspace"], effect: "end the X session" },
    {
      modifiers: ["ctrl", "alt"],
      keys: ["f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12"],
      effect: "switch to another virtual terminal",
    },
    { modifiers: ["ctrl", "alt"], keys: ["l"], effect: "lock the screen" },
    { modifiers: ["super"], keys: ["l"], effect: "lock the screen" },
    { modifiers: ["alt"], keys: ["f4"], effect: "close the window" },
    { modifiers: ["ctrl"], keys: ["q"], effect: "quit the app" },
  ],
};

function platformKeyRules(platform: DesktopPlatform): PlatformKeyRules {
  if (platform === "darwin") {
    return MACOS_RULES;
  }
  return platform === "win32" ? WINDOWS_RULES : LINUX_RULES;
}

// Invisible padding must not hide a blocked combo.
const BLOCKED_COMBO_CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/gu;

// Extra modifiers still match: Cmd+Alt+Shift+Q logs out just like Cmd+Shift+Q.
function findBlockedKeyCombo(key: string, platform: DesktopPlatform): BlockedKeyCombo | null {
  const rules = platformKeyRules(platform);
  const parts = splitKeySpec(key) ?? key.split("+");
  const modifiers = new Set<string>();
  let keyName = "";
  for (const part of parts) {
    const normalized = part.replace(BLOCKED_COMBO_CONTROL_OR_FORMAT, "").trim().toLowerCase();
    const modifier = rules.modifierAliases[normalized.replace(/[\s_-]/g, "")];
    if (modifier) {
      modifiers.add(modifier);
    } else {
      const aliased = rules.keyAliases[normalized] ?? normalized;
      keyName = rules.canonicalKey ? rules.canonicalKey(aliased) : aliased;
    }
  }
  return (
    rules.blocked.find(
      (combo) =>
        combo.keys.includes(keyName) &&
        combo.modifiers.every((modifier) => modifiers.has(modifier)),
    ) ?? null
  );
}

/** What the shortcut would do to the user's session, or null when it is safe to send. */
export function blockedKeyComboEffect(spec: string, platform: DesktopPlatform): string | null {
  return findBlockedKeyCombo(spec, platform)?.effect ?? null;
}

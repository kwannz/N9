// 职责：解析并校验按键描述（如 `CmdOrCtrl+Shift+A`、`cmd++`），返回给调用方可执行的提示。
// 边界：纯函数，无平台差异；平台相关的危险组合由 blockedKeyCombos.ts 判断。
// 不变量：含控制字符、格式字符或非 ASCII 空白的描述一律拒绝，否则原生助手与本层会看到不同的键。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
const MODIFIERS = new Set([
  "alt",
  "cmd",
  "cmdorctrl",
  "command",
  "commandorcontrol",
  "control",
  "ctrl",
  "meta",
  "option",
  "shift",
  "super",
  "win",
]);

const HOTKEY_HINT =
  "Hotkey requires a modifier and one key, e.g. CmdOrCtrl+A. Use press-key for a single key.";
const PRESS_KEY_HINT =
  "Press-key accepts one key only, e.g. Return, Escape, Tab, or +. Use hotkey for modifier combinations.";
const CLICK_MODIFIERS_HINT =
  "Click modifiers accept modifier keys only, e.g. CmdOrCtrl or CmdOrCtrl+Shift.";

const MAX_KEY_SPEC_LENGTH = 256;
const MAX_CLICK_MODIFIERS = 4;
const DISALLOWED_CHARACTER = /(?!\t|\r|\n)[\p{Cc}\p{Cf}]|[^\S \t\r\n]/u;

// Native helpers trim ASCII whitespace only, so String.prototype.trim would accept more than they do.
const trimAsciiWhitespace = (value: string): string => {
  let start = 0;
  let end = value.length;
  while (start < end && isAsciiWhitespace(value.charCodeAt(start))) start += 1;
  while (end > start && isAsciiWhitespace(value.charCodeAt(end - 1))) end -= 1;
  return value.slice(start, end);
};

const isAsciiWhitespace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a;

const isUnreadable = (spec: string): boolean =>
  spec.length > MAX_KEY_SPEC_LENGTH || DISALLOWED_CHARACTER.test(spec);

export function splitKeySpec(spec: string): ReadonlyArray<string> | null {
  if (isUnreadable(spec)) return null;
  const trimmed = trimAsciiWhitespace(spec);
  if (trimmed.length === 0) return null;
  if (trimmed === "+") return ["+"];
  const raw = trimmed.split("+").map(trimAsciiWhitespace);
  // A trailing "++" or "+ +" is a literal plus key after the chord separator.
  const parts =
    raw.length >= 3 && raw.at(-1) === "" && raw.at(-2) === "" ? [...raw.slice(0, -2), "+"] : raw;
  return parts.some((part) => part.length === 0) ? null : parts;
}

export function hotkeyProblem(spec: string): string | null {
  const parts = splitKeySpec(spec);
  if (!parts || parts.length < 2) return HOTKEY_HINT;
  const keys = parts.filter((part) => !MODIFIERS.has(part.toLowerCase().replace(/[\s_-]/g, "")));
  return keys.length === 1 ? null : HOTKEY_HINT;
}

export function pressKeyProblem(spec: string): string | null {
  return splitKeySpec(spec)?.length === 1 ? null : PRESS_KEY_HINT;
}

export function clickModifiersProblem(spec: string): string | null {
  if (isUnreadable(spec)) return CLICK_MODIFIERS_HINT;
  const parts = spec.split("+").map(trimAsciiWhitespace);
  return parts.length <= MAX_CLICK_MODIFIERS &&
    parts.every((part) => MODIFIERS.has(part.toLowerCase()))
    ? null
    : CLICK_MODIFIERS_HINT;
}

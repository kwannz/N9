// 职责：提供仅限本机回环请求的原生目录选择对话框适配与严格请求校验。
// 边界与依赖：仅依赖 Node 子进程与异步目录探测 API，被 http.ts 原始路由复用，不耦合 WebSocket/RPC 契约。
// 不变量：严禁 shell 字符串插值（参数仅经 argv 或环境变量传递），任何代理头/非回环地址/非法 Origin 一律 fail-closed 拒绝。
// oxlint-disable effecttsgo/node-builtin-import -- 原生目录选择对话框必须直接调用子进程与异步目录探测 API。
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";

export const LOCAL_PICK_FOLDER_PATH = "/api/local/pick-folder";
export const MAX_PICK_FOLDER_BODY_BYTES = 8 * 1024;
export const MAX_INITIAL_PATH_LENGTH = 4096;
export const PICK_FOLDER_TIMEOUT_MS = 120_000;
export const DEFAULT_PICK_FOLDER_PROMPT = "Select project folder";

const PROXY_HEADERS = [
  "cf-ray",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-real-ip",
  "cf-connecting-ip",
  "forwarded",
] as const;

const LOOPBACK_IDENTITIES = new Set(["127.0.0.1", "::1", "localhost"]);
const DARWIN_CANCEL_PATTERN = /\(-128\)|\buser canceled\b/i;

const DARWIN_APPLESCRIPT = [
  "on run argv",
  "  set promptText to item 1 of argv",
  '  if (count of argv) >= 2 and (item 2 of argv) is not "" then',
  "    set defaultFolder to POSIX file (item 2 of argv)",
  "    set chosenFolder to choose folder with prompt promptText default location defaultFolder",
  "  else",
  "    set chosenFolder to choose folder with prompt promptText",
  "  end if",
  "  return POSIX path of chosenFolder",
  "end run",
].join("\n");

const WIN32_POWERSHELL_SCRIPT = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
  "if ($env:N9_PICK_FOLDER_PROMPT) { $dialog.Description = $env:N9_PICK_FOLDER_PROMPT }",
  "$dialog.ShowNewFolderButton = $true",
  "if ($env:N9_PICK_FOLDER_INITIAL) { $dialog.SelectedPath = $env:N9_PICK_FOLDER_INITIAL }",
  "$result = $dialog.ShowDialog()",
  "if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {",
  "  [Console]::Out.Write($dialog.SelectedPath)",
  "}",
].join("; ");

export type PickerPlatform = "darwin" | "linux" | "win32" | string;

export interface PickerInvocation {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export interface PickNativeFolderResult {
  readonly supported: boolean;
  readonly path: string | null;
}

export interface LoopbackRequestLike {
  readonly headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;
  readonly source?: unknown;
}

export interface ExecFileErrorLike {
  readonly code?: string | number | null | undefined;
  readonly killed?: boolean | undefined;
  readonly signal?: NodeJS.Signals | string | null | undefined;
  readonly message?: string | undefined;
}

export type ExecFileRunner = (
  invocation: PickerInvocation,
  options: {
    readonly timeoutMs: number;
    readonly signal?: AbortSignal | undefined;
  },
) => Promise<{
  readonly error: ExecFileErrorLike | null;
  readonly stdout: string;
  readonly stderr: string;
}>;

export type PickBodyParseResult =
  | { readonly ok: true; readonly initialPath: string | undefined }
  | { readonly ok: false; readonly error: "invalid_request" };

function readHeaderRaw(
  headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>,
  name: string,
): string | ReadonlyArray<string> | undefined {
  if (Object.prototype.hasOwnProperty.call(headers, name)) {
    return headers[name];
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

function readSingleHeader(
  headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>,
  name: string,
): { readonly present: false } | { readonly present: true; readonly value: string | null } {
  const raw = readHeaderRaw(headers, name);
  if (raw === undefined) {
    return { present: false };
  }
  return typeof raw === "string" ? { present: true, value: raw } : { present: true, value: null };
}

function hasAnyProxyHeader(
  headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>,
): boolean {
  for (const proxyHeader of PROXY_HEADERS) {
    if (readHeaderRaw(headers, proxyHeader) !== undefined) {
      return true;
    }
  }
  return false;
}

function readPeerAddress(source: unknown): string | null {
  if (!source || typeof source !== "object") {
    return null;
  }
  const candidate = source as {
    readonly remoteAddress?: unknown;
    readonly socket?: { readonly remoteAddress?: unknown } | null;
  };
  const socketAddress = candidate.socket?.remoteAddress;
  const raw =
    typeof socketAddress === "string"
      ? socketAddress
      : typeof candidate.remoteAddress === "string"
        ? candidate.remoteAddress
        : null;
  if (raw === null) {
    return null;
  }
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/i, "");
  return normalized.length > 0 ? normalized : null;
}

function parsePort(portText: string): string | null {
  if (!/^\d+$/.test(portText)) {
    return null;
  }
  const value = Number(portText);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    return null;
  }
  return String(value);
}

function parseHostHeader(rawHost: string): {
  readonly hostname: string;
  readonly port: string | null;
} | null {
  if (rawHost.length === 0 || rawHost !== rawHost.trim() || /[\s/@?#\\,]/.test(rawHost)) {
    return null;
  }
  if (rawHost.startsWith("[")) {
    const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(rawHost);
    if (!match) {
      return null;
    }
    const hostname = match[1]!.toLowerCase();
    const port = match[2] !== undefined ? parsePort(match[2]) : null;
    if (match[2] !== undefined && port === null) {
      return null;
    }
    return { hostname, port };
  }
  if (rawHost.toLowerCase() === "::1") {
    return { hostname: "::1", port: null };
  }
  const colonIndex = rawHost.indexOf(":");
  if (colonIndex === -1) {
    return { hostname: rawHost.toLowerCase(), port: null };
  }
  if (rawHost.indexOf(":", colonIndex + 1) !== -1) {
    return null;
  }
  const hostname = rawHost.slice(0, colonIndex).toLowerCase();
  const port = parsePort(rawHost.slice(colonIndex + 1));
  if (hostname.length === 0 || port === null) {
    return null;
  }
  return { hostname, port };
}

function isLoopbackIdentity(value: string): boolean {
  const normalized = value.toLowerCase().replace(/^\[([^\]]+)\]$/, "$1");
  return LOOPBACK_IDENTITIES.has(normalized);
}

/** 仅允许无代理头、回环 TCP 对端、回环 Host 及同源或同端口回环 Origin 的请求触发原生对话框。 */
export function isLocalLoopbackPickRequest(request: LoopbackRequestLike): boolean {
  if (hasAnyProxyHeader(request.headers)) {
    return false;
  }

  const peer = readPeerAddress(request.source);
  if (peer === null || !LOOPBACK_IDENTITIES.has(peer)) {
    return false;
  }

  const hostHeader = readSingleHeader(request.headers, "host");
  if (!hostHeader.present || hostHeader.value === null) {
    return false;
  }
  const parsedHost = parseHostHeader(hostHeader.value);
  if (parsedHost === null || !LOOPBACK_IDENTITIES.has(parsedHost.hostname)) {
    return false;
  }

  const secFetchSiteHeader = readSingleHeader(request.headers, "sec-fetch-site");
  if (secFetchSiteHeader.present && secFetchSiteHeader.value === null) {
    return false;
  }
  const secFetchSite = secFetchSiteHeader.present
    ? secFetchSiteHeader.value?.trim().toLowerCase()
    : undefined;
  if (secFetchSite === "cross-site") {
    return false;
  }

  const originHeader = readSingleHeader(request.headers, "origin");
  if (!originHeader.present) {
    return true;
  }
  if (originHeader.value === null) {
    return false;
  }
  const originText = originHeader.value.trim();
  if (originText.length === 0 || originText.toLowerCase() === "null" || originText.endsWith("/")) {
    return false;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originText);
  } catch {
    return false;
  }
  if (
    (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") ||
    parsedOrigin.username.length > 0 ||
    parsedOrigin.password.length > 0 ||
    parsedOrigin.pathname !== "/" ||
    parsedOrigin.search.length > 0 ||
    parsedOrigin.hash.length > 0
  ) {
    return false;
  }
  if (!isLoopbackIdentity(parsedOrigin.hostname)) {
    return false;
  }

  const defaultPort = parsedOrigin.protocol === "https:" ? "443" : "80";
  const originPort = parsedOrigin.port.length > 0 ? parsedOrigin.port : defaultPort;
  const hostPort = parsedHost.port ?? defaultPort;
  return originPort === hostPort;
}

export function sanitizeInitialPath(input: unknown): string | undefined {
  if (typeof input !== "string") {
    return undefined;
  }
  if (input.trim().length === 0 || input.length > MAX_INITIAL_PATH_LENGTH || input.includes("\0")) {
    return undefined;
  }
  return input;
}

export function parsePickFolderBody(rawText: string): PickBodyParseResult {
  if (new TextEncoder().encode(rawText).byteLength > MAX_PICK_FOLDER_BODY_BYTES) {
    return { ok: false, error: "invalid_request" };
  }
  if (rawText.trim().length === 0) {
    return { ok: true, initialPath: undefined };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawText);
  } catch {
    return { ok: false, error: "invalid_request" };
  }
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
    return { ok: false, error: "invalid_request" };
  }
  const record = decoded as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, "initialPath")) {
    return { ok: true, initialPath: undefined };
  }
  const rawInitialPath = record.initialPath;
  if (rawInitialPath === undefined || rawInitialPath === null) {
    return { ok: true, initialPath: undefined };
  }
  if (typeof rawInitialPath !== "string") {
    return { ok: false, error: "invalid_request" };
  }
  if (rawInitialPath.trim().length === 0) {
    return { ok: true, initialPath: undefined };
  }
  const sanitized = sanitizeInitialPath(rawInitialPath);
  if (sanitized === undefined) {
    return { ok: false, error: "invalid_request" };
  }
  return { ok: true, initialPath: sanitized };
}

export function normalizePickedPath(raw: string): string | null {
  const withoutNewlines = raw.replace(/[\r\n]+$/g, "");
  if (withoutNewlines.trim().length === 0) {
    return null;
  }
  if (/^\/+$/.test(withoutNewlines)) {
    return "/";
  }
  if (/^[A-Za-z]:[\\/]+$/.test(withoutNewlines)) {
    return `${withoutNewlines.slice(0, 2)}${withoutNewlines.includes("\\") ? "\\" : "/"}`;
  }
  const isWindowsPath = /^[A-Za-z]:\\|^\\\\/.test(withoutNewlines);
  const withoutTrailing = isWindowsPath
    ? withoutNewlines.replace(/[\\/]+$/, "")
    : withoutNewlines.replace(/\/+$/, "");
  return withoutTrailing.length > 0 ? withoutTrailing : "/";
}

function ensureZenityDirectoryPath(directoryPath: string): string {
  // GTK zenity 对无尾斜杠路径可能选中父目录，补尾斜杠确保打开在目标目录内。
  return directoryPath.endsWith("/") ? directoryPath : `${directoryPath}/`;
}

export function buildPickerInvocations(
  platform: PickerPlatform,
  options?: {
    readonly prompt?: string | undefined;
    readonly initialPath?: string | null | undefined;
  },
): ReadonlyArray<PickerInvocation> {
  const prompt =
    options?.prompt && options.prompt.trim().length > 0 && !options.prompt.includes("\0")
      ? options.prompt
      : DEFAULT_PICK_FOLDER_PROMPT;
  const safeInitialPath = sanitizeInitialPath(options?.initialPath);

  if (platform === "darwin") {
    return [
      {
        command: "osascript",
        args:
          safeInitialPath !== undefined
            ? ["-e", DARWIN_APPLESCRIPT, "--", prompt, safeInitialPath]
            : ["-e", DARWIN_APPLESCRIPT, "--", prompt],
      },
    ];
  }

  if (platform === "linux") {
    return [
      {
        command: "zenity",
        args:
          safeInitialPath !== undefined
            ? [
                "--file-selection",
                "--directory",
                `--title=${prompt}`,
                `--filename=${ensureZenityDirectoryPath(safeInitialPath)}`,
              ]
            : ["--file-selection", "--directory", `--title=${prompt}`],
      },
      {
        command: "kdialog",
        args:
          safeInitialPath !== undefined
            ? ["--getexistingdirectory", safeInitialPath, "--title", prompt]
            : ["--getexistingdirectory", "--title", prompt],
      },
    ];
  }

  if (platform === "win32") {
    return [
      {
        command: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-STA", "-Command", WIN32_POWERSHELL_SCRIPT],
        env: {
          N9_PICK_FOLDER_PROMPT: prompt,
          ...(safeInitialPath !== undefined ? { N9_PICK_FOLDER_INITIAL: safeInitialPath } : {}),
        },
      },
    ];
  }

  return [];
}

export function buildPickerInvocation(
  platform: PickerPlatform,
  options?: {
    readonly prompt?: string | undefined;
    readonly initialPath?: string | null | undefined;
  },
): PickerInvocation | null {
  return buildPickerInvocations(platform, options)[0] ?? null;
}

export function interpretPickerOutcome(
  platform: PickerPlatform,
  outcome: {
    readonly error: ExecFileErrorLike | null;
    readonly stdout: string;
    readonly stderr: string;
  },
): PickNativeFolderResult | "try-next" {
  if (outcome.error === null) {
    return { supported: true, path: normalizePickedPath(outcome.stdout) };
  }

  if (outcome.error.code === "ENOENT") {
    return platform === "linux" ? "try-next" : { supported: false, path: null };
  }

  if (
    outcome.error.killed === true ||
    outcome.error.code === "ETIMEDOUT" ||
    outcome.error.code === "ABORT_ERR"
  ) {
    return { supported: true, path: null };
  }

  if (platform === "darwin") {
    const details = `${outcome.stderr}\n${outcome.error.message ?? ""}`;
    if (outcome.error.code === -128 || DARWIN_CANCEL_PATTERN.test(details)) {
      return { supported: true, path: null };
    }
    return { supported: false, path: null };
  }

  if (platform === "linux") {
    if (outcome.error.code === 1) {
      return { supported: true, path: null };
    }
    return { supported: false, path: null };
  }

  return { supported: false, path: null };
}

const defaultDirectoryExists = async (targetPath: string): Promise<boolean> => {
  try {
    const info = await NodeFSP.stat(targetPath);
    return info.isDirectory();
  } catch {
    return false;
  }
};

const defaultExecFileRunner: ExecFileRunner = (invocation, options) =>
  new Promise((resolve) => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.N9_PICK_FOLDER_INITIAL;
    delete childEnv.N9_PICK_FOLDER_PROMPT;
    if (invocation.env) {
      Object.assign(childEnv, invocation.env);
    }

    NodeChildProcess.execFile(
      invocation.command,
      Array.from(invocation.args),
      {
        env: childEnv,
        timeout: options.timeoutMs,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) => {
        resolve({
          error: error
            ? {
                code: (error as ExecFileErrorLike).code,
                killed: error.killed,
                signal: error.signal,
                message: error.message,
              }
            : null,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });

export async function pickNativeFolder(options: {
  readonly platform: PickerPlatform;
  readonly prompt?: string | undefined;
  readonly initialPath?: string | null | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly directoryExists?: ((path: string) => Promise<boolean>) | undefined;
  readonly runCommand?: ExecFileRunner | undefined;
}): Promise<PickNativeFolderResult> {
  const platform = options.platform;
  const timeoutMs = options.timeoutMs ?? PICK_FOLDER_TIMEOUT_MS;
  const directoryExists = options.directoryExists ?? defaultDirectoryExists;
  const runCommand = options.runCommand ?? defaultExecFileRunner;

  let initialPath = sanitizeInitialPath(options.initialPath);
  if (initialPath !== undefined) {
    const exists = await directoryExists(initialPath);
    if (!exists) {
      initialPath = undefined;
    }
  }

  const invocations = buildPickerInvocations(platform, {
    prompt: options.prompt,
    initialPath,
  });
  if (invocations.length === 0) {
    return { supported: false, path: null };
  }

  for (const invocation of invocations) {
    const outcome = await runCommand(invocation, {
      timeoutMs,
      signal: options.signal,
    });
    const interpreted = interpretPickerOutcome(platform, outcome);
    if (interpreted === "try-next") {
      continue;
    }
    return interpreted;
  }

  return { supported: false, path: null };
}

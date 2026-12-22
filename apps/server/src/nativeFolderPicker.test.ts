// 职责：对 nativeFolderPicker 的回环安全校验、命令构造、路径归一化与平台返回解析执行属性与单元测试。
// 边界与依赖：通过注入假 runCommand/directoryExists 验证全部平台分支，严禁启动真实操作系统 GUI 对话框。
// 不变量：每条安全与注入不变量均配套非空 witness 与 fast-check 全称断言，杜绝假绿。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPickerInvocation,
  buildPickerInvocations,
  interpretPickerOutcome,
  isLocalLoopbackPickRequest,
  MAX_INITIAL_PATH_LENGTH,
  MAX_PICK_FOLDER_BODY_BYTES,
  normalizePickedPath,
  parsePickFolderBody,
  pickNativeFolder,
  type ExecFileRunner,
} from "./nativeFolderPicker.ts";

const PROXY_HEADERS = [
  "cf-ray",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-real-ip",
  "cf-connecting-ip",
  "forwarded",
] as const;

const LOOPBACK_PEERS = ["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1", "::FFFF:127.0.0.1"];
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1", "[::1]"];

const makeLoopbackRequest = (overrides?: {
  readonly headers?: Record<string, string | ReadonlyArray<string> | undefined>;
  readonly remoteAddress?: string | null;
  readonly socketRemoteAddress?: string | null;
}) => ({
  headers: {
    host: "127.0.0.1:5733",
    ...overrides?.headers,
  },
  source:
    overrides && "socketRemoteAddress" in overrides
      ? { socket: { remoteAddress: overrides.socketRemoteAddress } }
      : { socket: { remoteAddress: overrides?.remoteAddress ?? "127.0.0.1" } },
});

describe("isLocalLoopbackPickRequest", () => {
  it("accepts genuine loopback requests with non-vacuous witnesses", () => {
    expect(isLocalLoopbackPickRequest(makeLoopbackRequest())).toBe(true);
    expect(
      isLocalLoopbackPickRequest(
        makeLoopbackRequest({
          headers: {
            host: "127.0.0.1:5733",
            origin: "http://127.0.0.1:5733",
            "sec-fetch-site": "same-origin",
          },
          remoteAddress: "::ffff:127.0.0.1",
        }),
      ),
    ).toBe(true);
    expect(
      isLocalLoopbackPickRequest(
        makeLoopbackRequest({
          headers: {
            host: "[::1]:5733",
            origin: "http://[::1]:5733",
          },
          remoteAddress: "::1",
        }),
      ),
    ).toBe(true);
    expect(
      isLocalLoopbackPickRequest({
        headers: {
          host: "localhost:5733",
          origin: "http://127.0.0.1:5733",
        },
        source: { remoteAddress: "127.0.0.1" },
      }),
    ).toBe(true);
  });

  it("rejects every request carrying any proxy header regardless of value or case", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PROXY_HEADERS),
        fc.string(),
        fc.boolean(),
        fc.constantFrom(...LOOPBACK_PEERS),
        fc.constantFrom(...LOOPBACK_HOSTS),
        (proxyHeader, value, upperCase, peer, host) => {
          const headerName = upperCase ? proxyHeader.toUpperCase() : proxyHeader;
          expect(
            isLocalLoopbackPickRequest(
              makeLoopbackRequest({
                headers: {
                  host: `${host === "::1" ? "[::1]" : host}:5733`,
                  origin: `http://${host === "::1" ? "[::1]" : host}:5733`,
                  [headerName]: value,
                },
                remoteAddress: peer,
              }),
            ),
          ).toBe(false);
        },
      ),
    );
  });

  it("rejects non-loopback or missing peer addresses", () => {
    expect(isLocalLoopbackPickRequest({ headers: { host: "127.0.0.1:5733" } })).toBe(false);
    expect(isLocalLoopbackPickRequest(makeLoopbackRequest({ socketRemoteAddress: null }))).toBe(
      false,
    );

    fc.assert(
      fc.property(
        fc.ipV4().filter((ip) => ip !== "127.0.0.1"),
        (ip) => {
          expect(isLocalLoopbackPickRequest(makeLoopbackRequest({ remoteAddress: ip }))).toBe(
            false,
          );
          expect(
            isLocalLoopbackPickRequest(makeLoopbackRequest({ remoteAddress: `::ffff:${ip}` })),
          ).toBe(false);
        },
      ),
    );
  });

  it("rejects non-loopback, missing, or malformed Host headers", () => {
    const badHosts = [
      undefined,
      "",
      "example.com",
      "127.0.0.1.evil.com:5733",
      "localhost.evil.com",
      "192.168.1.10:5733",
      "10.0.0.1:5733",
      "127.0.0.1:99999",
      "127.0.0.1:abc",
      "[::1",
      "127.0.0.1,evil.com",
      "user@127.0.0.1:5733",
    ];
    for (const host of badHosts) {
      expect(
        isLocalLoopbackPickRequest({
          headers: host === undefined ? {} : { host },
          source: { socket: { remoteAddress: "127.0.0.1" } },
        }),
      ).toBe(false);
    }
    expect(
      isLocalLoopbackPickRequest({
        headers: { host: ["127.0.0.1:5733", "evil.com"] },
        source: { socket: { remoteAddress: "127.0.0.1" } },
      }),
    ).toBe(false);
  });

  it("rejects malformed, non-loopback, or cross-port Origin headers even when sec-fetch-site claims same-origin", () => {
    const rejectedOrigins = [
      "null",
      "not-a-url",
      "https://evil.example",
      "https://evil.example:5733",
      "http://127.0.0.1.evil.example:5733",
      "ftp://127.0.0.1:5733",
      "http://user:pass@127.0.0.1:5733",
      "http://127.0.0.1:5733/path",
      "http://127.0.0.1:5733/",
      "http://127.0.0.1:5733?x=1",
    ];
    for (const origin of rejectedOrigins) {
      expect(
        isLocalLoopbackPickRequest(
          makeLoopbackRequest({
            headers: {
              host: "127.0.0.1:5733",
              origin,
              "sec-fetch-site": "same-origin",
            },
          }),
        ),
      ).toBe(false);
    }

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 65535 }).filter((port) => port !== 5733),
        (otherPort) => {
          expect(
            isLocalLoopbackPickRequest(
              makeLoopbackRequest({
                headers: {
                  host: "127.0.0.1:5733",
                  origin: `http://127.0.0.1:${otherPort}`,
                },
              }),
            ),
          ).toBe(false);
          expect(
            isLocalLoopbackPickRequest(
              makeLoopbackRequest({
                headers: {
                  host: "127.0.0.1:5733",
                  origin: `http://127.0.0.1:${otherPort}`,
                  "sec-fetch-site": "cross-site",
                },
              }),
            ),
          ).toBe(false);
          expect(
            isLocalLoopbackPickRequest(
              makeLoopbackRequest({
                headers: {
                  host: "127.0.0.1:5733",
                  origin: `http://127.0.0.1:${otherPort}`,
                  "sec-fetch-site": "same-origin",
                },
              }),
            ),
          ).toBe(false);
        },
      ),
    );
  });

  it("accepts loopback Origin matching Host port across generated ports", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 65535 }),
        fc.constantFrom("127.0.0.1", "localhost", "[::1]"),
        fc.constantFrom("127.0.0.1", "localhost", "[::1]"),
        (port, hostName, originHost) => {
          expect(
            isLocalLoopbackPickRequest(
              makeLoopbackRequest({
                headers: {
                  host: `${hostName}:${port}`,
                  origin: `http://${originHost}:${port}`,
                },
              }),
            ),
          ).toBe(true);
        },
      ),
    );
  });
});

describe("parsePickFolderBody", () => {
  it("accepts empty body and valid optional initialPath", () => {
    expect(parsePickFolderBody("")).toEqual({ ok: true, initialPath: undefined });
    expect(parsePickFolderBody("   \n")).toEqual({ ok: true, initialPath: undefined });
    expect(parsePickFolderBody("{}")).toEqual({ ok: true, initialPath: undefined });
    expect(parsePickFolderBody(JSON.stringify({ initialPath: null }))).toEqual({
      ok: true,
      initialPath: undefined,
    });
    expect(parsePickFolderBody(JSON.stringify({ initialPath: "/tmp/project" }))).toEqual({
      ok: true,
      initialPath: "/tmp/project",
    });
  });

  it("rejects oversized, malformed, non-object, NUL, and overlong initialPath payloads", () => {
    expect(parsePickFolderBody(" ".repeat(MAX_PICK_FOLDER_BODY_BYTES + 1)).ok).toBe(false);
    expect(parsePickFolderBody("{broken").ok).toBe(false);
    expect(parsePickFolderBody("[]").ok).toBe(false);
    expect(parsePickFolderBody("null").ok).toBe(false);
    expect(parsePickFolderBody(JSON.stringify({ initialPath: 123 })).ok).toBe(false);
    expect(parsePickFolderBody(JSON.stringify({ initialPath: "/tmp/a\0b" })).ok).toBe(false);
    expect(
      parsePickFolderBody(JSON.stringify({ initialPath: "a".repeat(MAX_INITIAL_PATH_LENGTH + 1) }))
        .ok,
    ).toBe(false);
  });
});

describe("buildPickerInvocation", () => {
  it("passes arbitrary shell metacharacters strictly via argv/env and never interpolates into scripts", () => {
    const nastyArbitrary = fc
      .string({ minLength: 1, maxLength: 120 })
      .filter((value) => !value.includes("\0") && value.trim().length > 0)
      .map((suffix) => `/tmp/'; "$(id)" \`uname\` ${suffix}`);

    fc.assert(
      fc.property(nastyArbitrary, (initialPath) => {
        const darwin = buildPickerInvocation("darwin", { initialPath });
        expect(darwin).not.toBeNull();
        expect(darwin!.command).toBe("osascript");
        const scriptIndex = darwin!.args.indexOf("-e");
        expect(scriptIndex).toBe(0);
        expect(darwin!.args[1]).not.toContain(initialPath);
        expect(darwin!.args.at(-1)).toBe(initialPath);
        expect(darwin!.args.includes("--")).toBe(true);

        const linux = buildPickerInvocations("linux", { initialPath });
        expect(linux.map((item) => item.command)).toEqual(["zenity", "kdialog"]);
        expect(linux[0]!.args.at(-1)).toBe(
          initialPath.endsWith("/") ? `--filename=${initialPath}` : `--filename=${initialPath}/`,
        );
        expect(linux[1]!.args).toContain(initialPath);

        const win32 = buildPickerInvocation("win32", { initialPath });
        expect(win32).not.toBeNull();
        expect(win32!.command).toBe("powershell.exe");
        expect(win32!.args).toContain("-NoProfile");
        expect(win32!.args).toContain("-NonInteractive");
        expect(win32!.args).toContain("-STA");
        const psScript = win32!.args.at(-1) ?? "";
        expect(psScript).not.toContain(initialPath);
        expect(psScript).toContain("$env:N9_PICK_FOLDER_INITIAL");
        expect(win32!.env?.N9_PICK_FOLDER_INITIAL).toBe(initialPath);
      }),
    );
  });

  it("drops initialPath containing NUL bytes or exceeding max length on every platform", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string(),
        fc.constantFrom("darwin", "linux", "win32"),
        (prefix, suffix, platform) => {
          const nulPath = `${prefix}\0${suffix}`;
          for (const invocation of buildPickerInvocations(platform, { initialPath: nulPath })) {
            expect(invocation.args.every((arg) => !arg.includes("\0"))).toBe(true);
            expect(invocation.env?.N9_PICK_FOLDER_INITIAL).toBeUndefined();
          }
          const tooLong = "x".repeat(MAX_INITIAL_PATH_LENGTH + 1);
          for (const invocation of buildPickerInvocations(platform, { initialPath: tooLong })) {
            expect(invocation.args.every((arg) => !arg.includes(tooLong))).toBe(true);
            expect(invocation.env?.N9_PICK_FOLDER_INITIAL).toBeUndefined();
          }
        },
      ),
    );
  });

  it("returns empty invocations for unsupported platforms", () => {
    expect(buildPickerInvocations("freebsd")).toEqual([]);
    expect(buildPickerInvocation("freebsd")).toBeNull();
  });
});

describe("normalizePickedPath", () => {
  it("strips trailing newlines and trailing slashes while preserving root and empty->null", () => {
    expect(normalizePickedPath("")).toBeNull();
    expect(normalizePickedPath("   \r\n")).toBeNull();
    expect(normalizePickedPath("/\n")).toBe("/");
    expect(normalizePickedPath("///\r\n")).toBe("/");
    expect(normalizePickedPath("/Users/dev/project/\n")).toBe("/Users/dev/project");
    expect(normalizePickedPath("/Users/dev/project///")).toBe("/Users/dev/project");
    expect(normalizePickedPath("C:\\\r\n")).toBe("C:\\");
    expect(normalizePickedPath("C:\\Users\\dev\\project\\\r\n")).toBe("C:\\Users\\dev\\project");
  });

  it("is idempotent and never returns whitespace-only or trailing-newline strings", () => {
    fc.assert(
      fc.property(fc.string(), (raw) => {
        const first = normalizePickedPath(raw);
        if (first === null) {
          return;
        }
        expect(first.trim().length).toBeGreaterThan(0);
        expect(first.endsWith("\n") || first.endsWith("\r")).toBe(false);
        expect(normalizePickedPath(first)).toBe(first);
      }),
    );
  });
});

describe("interpretPickerOutcome and pickNativeFolder", () => {
  it("maps cancel, unsupported ENOENT, timeout, and success correctly across platforms", () => {
    expect(
      interpretPickerOutcome("darwin", {
        error: { message: "execution error: User canceled. (-128)" },
        stdout: "",
        stderr: "execution error: User canceled. (-128)",
      }),
    ).toEqual({ supported: true, path: null });
    expect(
      interpretPickerOutcome("darwin", { error: { code: "ENOENT" }, stdout: "", stderr: "" }),
    ).toEqual({ supported: false, path: null });
    expect(
      interpretPickerOutcome("darwin", { error: null, stdout: "/Users/me/repo/\n", stderr: "" }),
    ).toEqual({ supported: true, path: "/Users/me/repo" });
    expect(
      interpretPickerOutcome("linux", { error: { code: "ENOENT" }, stdout: "", stderr: "" }),
    ).toBe("try-next");
    expect(interpretPickerOutcome("linux", { error: { code: 1 }, stdout: "", stderr: "" })).toEqual(
      { supported: true, path: null },
    );
    expect(interpretPickerOutcome("win32", { error: null, stdout: "", stderr: "" })).toEqual({
      supported: true,
      path: null,
    });
    expect(
      interpretPickerOutcome("win32", { error: { killed: true }, stdout: "", stderr: "" }),
    ).toEqual({ supported: true, path: null });
  });

  it("falls back from zenity to kdialog on ENOENT, stops on cancel, and omits missing initialPath", async () => {
    const seen: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    const missingInitialRunner: ExecFileRunner = async (invocation) => {
      seen.push({ command: invocation.command, args: invocation.args });
      if (invocation.command === "zenity") {
        return { error: { code: "ENOENT" }, stdout: "", stderr: "" };
      }
      return { error: null, stdout: "/home/dev/repo/\n", stderr: "" };
    };

    const result = await pickNativeFolder({
      platform: "linux",
      initialPath: "/does/not/exist",
      directoryExists: async () => false,
      runCommand: missingInitialRunner,
    });
    expect(result).toEqual({ supported: true, path: "/home/dev/repo" });
    expect(seen.map((entry) => entry.command)).toEqual(["zenity", "kdialog"]);
    expect(seen[0]!.args.every((arg) => !arg.includes("/does/not/exist"))).toBe(true);
    expect(seen[1]!.args.every((arg) => !arg.includes("/does/not/exist"))).toBe(true);

    const cancelSeen: string[] = [];
    const cancelResult = await pickNativeFolder({
      platform: "linux",
      directoryExists: async () => true,
      runCommand: async (invocation) => {
        cancelSeen.push(invocation.command);
        return { error: { code: 1 }, stdout: "", stderr: "" };
      },
    });
    expect(cancelResult).toEqual({ supported: true, path: null });
    expect(cancelSeen).toEqual(["zenity"]);

    const unsupportedResult = await pickNativeFolder({
      platform: "linux",
      directoryExists: async () => false,
      runCommand: async () => ({ error: { code: "ENOENT" }, stdout: "", stderr: "" }),
    });
    expect(unsupportedResult).toEqual({ supported: false, path: null });
  });
});

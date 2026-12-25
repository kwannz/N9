// 职责：验证厂商 CLI 安装命令、Windows 安装目录推导以及 APPDATA/npm prefix 补充路径。
// 边界与依赖：纯 env 字符串逻辑，不访问文件系统；覆盖 POSIX 与 Windows 大小写/分隔符差异。
// 核心不变量：Windows 环境变量名大小写不敏感且空值被忽略；路径去重不区分大小写与尾部分隔符。

import { describe, expect, it } from "vite-plus/test";

import {
  vendorCliBinary,
  vendorCliInstallCommand,
  vendorCliInstallDirectories,
} from "./vendorCliInstall.ts";

const windowsEnv = {
  USERPROFILE: "C:\\Users\\ada",
  LOCALAPPDATA: "D:\\Local",
};

describe("vendor CLI install commands", () => {
  it("selects the platform command and binary per driver", () => {
    expect(vendorCliBinary("claudeAgent")).toBe("claude");
    expect(vendorCliBinary("codex")).toBe("codex");
    expect(vendorCliBinary("antigravity")).toBe("agy");
    expect(vendorCliInstallCommand("claudeAgent", "darwin")).toContain("claude.ai/install.sh");
    expect(vendorCliInstallCommand("claudeAgent", "windows")).toContain("claude.ai/install.ps1");
    expect(vendorCliInstallCommand("codex", "linux")).toContain("CODEX_NON_INTERACTIVE=1");
    expect(vendorCliInstallCommand("codex", "windows")).toContain("CODEX_NON_INTERACTIVE='1'");
    expect(vendorCliInstallCommand("antigravity", "unknown")).toContain(
      "antigravity.google/cli/install.sh",
    );
    expect(vendorCliInstallCommand("antigravity", "windows")).toContain(
      "antigravity.google/cli/install.ps1",
    );
    expect(vendorCliBinary("pi")).toBe("pi");
    // The prefix is what puts `pi` in ~/.local/bin, the folder every provider's PATH ends with.
    expect(vendorCliInstallCommand("pi", "linux")).toContain('--prefix "$HOME/.local"');
  });
});

describe("vendor CLI install directories", () => {
  it("uses HOME on POSIX and ignores Windows-only npm variables there", () => {
    expect(
      vendorCliInstallDirectories({
        platform: "linux",
        home: "/home/ada",
        env: { HOME: "/srv/work", APPDATA: "C:\\Users\\ada\\AppData\\Roaming" },
      }),
    ).toEqual(["/srv/work/.local/bin"]);
    expect(
      vendorCliInstallDirectories({
        platform: "darwin",
        home: "/Users/ada",
        env: { HOME: "  " },
      }),
    ).toEqual(["/Users/ada/.local/bin"]);
  });

  it("keeps the existing three Windows driver directories without extra npm variables", () => {
    expect(
      vendorCliInstallDirectories({
        platform: "win32",
        home: "/home/ada",
        env: windowsEnv,
      }),
    ).toEqual([
      "C:\\Users\\ada\\.local\\bin",
      "D:\\Local\\Programs\\OpenAI\\Codex\\bin",
      "D:\\Local\\agy\\bin",
    ]);
  });

  it("derives profile and local app data fallbacks like path.win32", () => {
    expect(
      vendorCliInstallDirectories({
        platform: "win32",
        home: "C:\\Users\\ada\\",
        env: {},
      }),
    ).toEqual([
      "C:\\Users\\ada\\.local\\bin",
      "C:\\Users\\ada\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin",
      "C:\\Users\\ada\\AppData\\Local\\agy\\bin",
    ]);
    expect(
      vendorCliInstallDirectories({
        platform: "win32",
        home: "/home/ada",
        env: { USERPROFILE: "c:/users/ada/", LOCALAPPDATA: "D:/Local/" },
      }),
    ).toEqual([
      "c:\\users\\ada\\.local\\bin",
      "D:\\Local\\Programs\\OpenAI\\Codex\\bin",
      "D:\\Local\\agy\\bin",
    ]);
  });

  it("adds %APPDATA%\\npm and npm_config_prefix on Windows", () => {
    expect(
      vendorCliInstallDirectories({
        platform: "win32",
        home: "C:\\Users\\ada",
        env: {
          ...windowsEnv,
          APPDATA: "C:\\Users\\ada\\AppData\\Roaming",
          npm_config_prefix: "D:/NodeJS/",
        },
      }),
    ).toEqual([
      "C:\\Users\\ada\\.local\\bin",
      "D:\\Local\\Programs\\OpenAI\\Codex\\bin",
      "D:\\Local\\agy\\bin",
      "C:\\Users\\ada\\AppData\\Roaming\\npm",
      "D:\\NodeJS",
    ]);
  });

  it("reads Windows env names case-insensitively and skips blank values", () => {
    expect(
      vendorCliInstallDirectories({
        platform: "win32",
        home: "C:\\Users\\ada",
        env: {
          userprofile: "C:\\Users\\ada",
          localappdata: "D:\\Local",
          APPDATA: "C:\\Users\\ada\\AppData\\Roaming",
          NPM_CONFIG_PREFIX: "E:\\npm-global",
        },
      }),
    ).toEqual([
      "C:\\Users\\ada\\.local\\bin",
      "D:\\Local\\Programs\\OpenAI\\Codex\\bin",
      "D:\\Local\\agy\\bin",
      "C:\\Users\\ada\\AppData\\Roaming\\npm",
      "E:\\npm-global",
    ]);
    expect(
      vendorCliInstallDirectories({
        platform: "win32",
        home: "C:\\Users\\ada",
        env: {
          ...windowsEnv,
          APPDATA: "   ",
          npm_config_prefix: "\t",
        },
      }),
    ).toEqual([
      "C:\\Users\\ada\\.local\\bin",
      "D:\\Local\\Programs\\OpenAI\\Codex\\bin",
      "D:\\Local\\agy\\bin",
    ]);
  });

  it("deduplicates npm directories case-insensitively against driver directories", () => {
    expect(
      vendorCliInstallDirectories({
        platform: "win32",
        home: "C:\\Users\\ada",
        env: {
          ...windowsEnv,
          APPDATA: "C:\\Users\\ada\\AppData\\Roaming",
          npm_config_prefix: "c:/users/ada/appdata/roaming/npm/",
        },
      }),
    ).toEqual([
      "C:\\Users\\ada\\.local\\bin",
      "D:\\Local\\Programs\\OpenAI\\Codex\\bin",
      "D:\\Local\\agy\\bin",
      "C:\\Users\\ada\\AppData\\Roaming\\npm",
    ]);
    expect(
      vendorCliInstallDirectories({
        platform: "win32",
        home: "C:\\Users\\ada",
        env: {
          ...windowsEnv,
          npm_config_prefix: "c:\\users\\ada\\.local\\bin\\",
        },
      }),
    ).toEqual([
      "C:\\Users\\ada\\.local\\bin",
      "D:\\Local\\Programs\\OpenAI\\Codex\\bin",
      "D:\\Local\\agy\\bin",
    ]);
  });
});

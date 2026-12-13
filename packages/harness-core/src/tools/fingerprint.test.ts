// oxlint-disable effecttsgo/node-builtin-import -- path normalization is exactly what this test covers.
// 职责：守住文件指纹：内容哈希是唯一判据，真实路径把软链接与大小写变体归一成同一会话键。
// 边界：纯逻辑测试，用内存文件系统注入；不依赖宿主软链接权限或 /tmp。
// 不变量：同一文件的任意路径写法得到同一键；内容变则哈希变；表按会话隔离。

import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  FingerprintTable,
  canonicalPath,
  contentHash,
  formattingLineage,
  normalizeToolPath,
  snapshotFile,
  type FileSnapshotIo,
} from "./fingerprint.ts";

class MemoryFileIo implements FileSnapshotIo {
  readonly files = new Map<string, string>();
  readonly links = new Map<string, string>();
  readonly entries = new Map<string, ReadonlyArray<string>>();
  caseInsensitive = true;

  async realpath(path: string): Promise<string> {
    const linked = this.links.get(path);
    if (linked !== undefined) return linked;
    if (this.files.has(path) || this.entries.has(path)) return path;
    // Simulate a case-insensitive filesystem whose realpath preserves the input spelling.
    if (this.caseInsensitive) {
      const folded = path.toLowerCase();
      for (const known of [...this.files.keys(), ...this.entries.keys()]) {
        if (known.toLowerCase() === folded) return path;
      }
    }
    const parent = path.slice(0, path.lastIndexOf("/")) || "/";
    const linkedParent = this.links.get(parent);
    if (linkedParent !== undefined) {
      return `${linkedParent}/${path.slice(parent.length + 1)}`;
    }
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  }

  async readdir(path: string): Promise<ReadonlyArray<string>> {
    return this.entries.get(path) ?? [];
  }

  async readFile(path: string): Promise<Uint8Array> {
    const real = this.links.get(path) ?? path;
    const content = this.files.get(real);
    if (content === undefined) {
      throw Object.assign(new Error(`ENOENT: ${real}`), { code: "ENOENT" });
    }
    return Buffer.from(content, "utf8");
  }
}

/** 固定种子的 xorshift32，给属性测试提供可复现的任意输入。 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

const pick = <T>(random: () => number, values: ReadonlyArray<T>): T =>
  values[Math.floor(random() * values.length)]!;

function workspaceIo(): MemoryFileIo {
  const io = new MemoryFileIo();
  io.entries.set("/", ["ws"]);
  io.entries.set("/ws", ["src", "link.ts", "pkg"]);
  io.entries.set("/ws/src", ["App.ts", "other.ts"]);
  io.files.set("/ws/src/App.ts", "export const app = 1;\n");
  io.files.set("/ws/src/other.ts", "export const other = 2;\n");
  io.links.set("/ws/link.ts", "/ws/src/App.ts");
  io.links.set("/ws/pkg", "/ws/src");
  return io;
}

describe("content fingerprint", () => {
  it("hashes bytes and text to the same sha-256 and ignores the path", () => {
    const text = "export const app = 1;\n";
    expect(contentHash(text)).toMatch(/^[0-9a-f]{64}$/);
    expect(contentHash(Buffer.from(text, "utf8"))).toBe(contentHash(text));
    expect(contentHash(text + "\n")).not.toBe(contentHash(text));
  });

  it("keeps the same hash across arbitrary content spellings that encode the same bytes", () => {
    const random = seededRandom(7);
    for (let run = 0; run < 50; run++) {
      const length = Math.floor(random() * 200);
      const characters = Array.from({ length }, () =>
        pick(random, ["a", "b", "\n", " ", "→", "é", "中"]),
      );
      const text = characters.join("");
      const bytes = Buffer.from(text, "utf8");
      expect(contentHash(text)).toBe(contentHash(new Uint8Array(bytes)));
    }
  });
});

describe("formattingLineage", () => {
  it("keeps one lineage across whitespace, quote, comma and semicolon formatting", () => {
    expect(formattingLineage('const value = "one";\n')).toBe(
      formattingLineage("const value = 'one'\n"),
    );
    expect(formattingLineage("[\n  a,\n  b,\n]\n")).toBe(formattingLineage("[a b]"));
  });

  it("changes lineage when the tokens change", () => {
    expect(formattingLineage("const value = 2;\n")).not.toBe(
      formattingLineage("const value = 1;\n"),
    );
    // 引号只统一风格不删除：字符串字面量变成标识符是语义变化，不能当成格式化。
    expect(formattingLineage('foo("a")')).not.toBe(formattingLineage("foo(a)"));
  });
});

describe("canonical path identity", () => {
  it("normalizes relative paths against cwd", async () => {
    const io = workspaceIo();
    expect(await canonicalPath({ path: "src/./App.ts", cwd: "/ws" }, io)).toBe("/ws/src/App.ts");
    expect(await canonicalPath({ path: "/ws/src/../src/App.ts", cwd: "/" }, io)).toBe(
      "/ws/src/App.ts",
    );
  });

  it("resolves a symlinked file to its target identity", async () => {
    const io = workspaceIo();
    expect(await canonicalPath({ path: "/ws/link.ts", cwd: "/ws" }, io)).toBe("/ws/src/App.ts");
  });

  it("resolves a symlinked directory and the spelling inside it", async () => {
    const io = workspaceIo();
    expect(await canonicalPath({ path: "/ws/pkg/App.ts", cwd: "/ws" }, io)).toBe("/ws/src/App.ts");
  });

  it("folds case variants onto the on-disk name", async () => {
    const io = workspaceIo();
    const spellings = ["/ws/src/App.ts", "/ws/src/app.ts", "/ws/SRC/APP.TS", "/WS/Src/aPp.Ts"];
    const identities = await Promise.all(
      spellings.map((path) => canonicalPath({ path, cwd: "/" }, io)),
    );
    expect(new Set(identities)).toEqual(new Set(["/ws/src/App.ts"]));
  });

  it("keeps case-distinct files apart when the directory lists both exact names", async () => {
    const io = new MemoryFileIo();
    io.entries.set("/", ["ws"]);
    io.entries.set("/ws", ["A.ts", "a.ts"]);
    io.files.set("/ws/A.ts", "upper");
    io.files.set("/ws/a.ts", "lower");
    expect(await canonicalPath({ path: "/ws/a.ts", cwd: "/" }, io)).toBe("/ws/a.ts");
    expect(await canonicalPath({ path: "/ws/A.ts", cwd: "/" }, io)).toBe("/ws/A.ts");
  });

  it("does not fold a new file's case onto an existing case-sensitive sibling", async () => {
    const io = new MemoryFileIo();
    io.caseInsensitive = false;
    io.entries.set("/", ["ws"]);
    io.entries.set("/ws", ["src"]);
    io.entries.set("/ws/src", ["App.ts"]);
    io.files.set("/ws/src/App.ts", "upper");
    expect(await canonicalPath({ path: "/ws/src/APP.TS", cwd: "/" }, io)).toBe("/ws/src/APP.TS");
  });

  it("resolves the parent real path for a file that does not exist yet", async () => {
    const io = workspaceIo();
    io.links.set("/ws/out", "/ws/src");
    expect(await canonicalPath({ path: "/ws/out/new.ts", cwd: "/" }, io)).toBe("/ws/src/new.ts");
  });

  it("expands the same path forms Pi accepts before building the identity", async () => {
    const io = workspaceIo();
    expect(await canonicalPath({ path: "@/ws/src/App.ts", cwd: "/" }, io)).toBe("/ws/src/App.ts");
    expect(await canonicalPath({ path: "@src/App.ts", cwd: "/ws" }, io)).toBe("/ws/src/App.ts");
    expect(await canonicalPath({ path: "file:///ws/src/App.ts", cwd: "/" }, io)).toBe(
      "/ws/src/App.ts",
    );
    expect(normalizeToolPath("~/notes.txt", "/ws")).toBe(
      NodePath.join(NodeOS.homedir(), "notes.txt"),
    );
  });

  it("normalizes invisible spaces like Pi before resolving", async () => {
    const io = workspaceIo();
    io.entries.set("/ws/src", ["App.ts", "with space.ts"]);
    io.files.set("/ws/src/with space.ts", "spaced");
    // U+202F narrow no-break space stands in for the plain space Pi normalizes.
    expect(await canonicalPath({ path: "/ws/src/with space.ts", cwd: "/" }, io)).toBe(
      "/ws/src/with space.ts",
    );
  });

  it("rejects a NUL byte instead of resolving a different file", () => {
    expect(() => normalizeToolPath("/ws/src/app.ts\0evil", "/ws")).toThrow(/NUL/u);
  });
});

describe("snapshotFile", () => {
  it("snapshots through a symlink with the target's content hash", async () => {
    const io = workspaceIo();
    const direct = await snapshotFile("/ws/src/App.ts", io);
    const linked = await snapshotFile("/ws/link.ts", io);
    expect(linked.hash).toBe(direct.hash);
    expect(linked.bytes).toBe(Buffer.byteLength(io.files.get("/ws/src/App.ts")!, "utf8"));
  });
});

describe("FingerprintTable", () => {
  it("keys snapshots by session, so another session's read does not authorize an edit", () => {
    const table = new FingerprintTable();
    table.record("session-a", "/ws/src/App.ts", "hash-1");
    expect(table.latest("session-a", "/ws/src/App.ts")).toBe("hash-1");
    expect(table.latest("session-b", "/ws/src/App.ts")).toBeUndefined();
  });

  it("replaces the latest snapshot and forgets a session without touching others", () => {
    const table = new FingerprintTable();
    table.record("session-a", "/ws/src/App.ts", "hash-1");
    table.record("session-a", "/ws/src/App.ts", "hash-2");
    table.record("session-b", "/ws/src/App.ts", "hash-3");
    expect(table.latest("session-a", "/ws/src/App.ts")).toBe("hash-2");
    table.forgetSession("session-a");
    expect(table.latest("session-a", "/ws/src/App.ts")).toBeUndefined();
    expect(table.latest("session-b", "/ws/src/App.ts")).toBe("hash-3");
  });
});

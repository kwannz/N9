// oxlint-disable effecttsgo/node-builtin-import -- creates temp paths for containment checks and spies on node:fs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { symlinksSupported } from "@n9tools/shared/testing/symlinks";
import { vi } from "vite-plus/test";

import {
  appendMissingSuffix,
  canonicalizeExistingLocalPath,
  isRealPathWithinRoot,
  joinPhysical,
  normalizePhysicalRoot,
  resolveExistingLocalPath,
  resolveLocalPathForScan,
} from "./ThreadAccessPolicyPort.ts";

describe("ThreadAccessPolicyPort isRealPathWithinRoot network guard", () => {
  it("rejects UNC and network paths before touching the filesystem", () => {
    const realpathNative = vi.spyOn(NodeFS.realpathSync, "native");
    try {
      expect(isRealPathWithinRoot("//attacker/share/x", "/tmp")).toBe(false);
      expect(isRealPathWithinRoot("\\\\attacker\\share\\x", "/tmp")).toBe(false);
      expect(isRealPathWithinRoot("/tmp/x", "//attacker/share")).toBe(false);
      expect(isRealPathWithinRoot("/tmp/x", "\\\\attacker\\share")).toBe(false);
      expect(realpathNative).not.toHaveBeenCalled();
    } finally {
      realpathNative.mockRestore();
    }
  });

  it("rejects a double-slash path that would resolve inside the root if touched", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-network-guard-"));
    try {
      const file = NodePath.join(directory, "file.png");
      NodeFS.writeFileSync(file, "");
      expect(isRealPathWithinRoot(`//${file.slice(1)}`, directory)).toBe(false);
      expect(isRealPathWithinRoot(file, `//${directory.slice(1)}`)).toBe(false);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(!symlinksSupported)(
    "rejects in-root symlinks targeting UNC or network paths without calling realpathSync.native",
    () => {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-network-symlink-"));
      try {
        const allowed = NodePath.join(directory, "allowed");
        NodeFS.mkdirSync(allowed);
        const file = NodePath.join(allowed, "ok.png");
        NodeFS.writeFileSync(file, "");
        const forwardLink = NodePath.join(allowed, "forward.png");
        NodeFS.symlinkSync("//attacker/share/leak.png", forwardLink, "file");
        const backslashLink = NodePath.join(allowed, "backslash.png");
        NodeFS.symlinkSync("\\\\attacker\\share\\leak.png", backslashLink, "file");
        const mixedLink = NodePath.join(allowed, "mixed.png");
        NodeFS.symlinkSync("/\\attacker/share/leak.png", mixedLink, "file");
        const rootLink = NodePath.join(allowed, "root-link");
        NodeFS.symlinkSync("//attacker/share/root", rootLink, "file");
        const realpathNative = vi.spyOn(NodeFS.realpathSync, "native");
        try {
          expect(isRealPathWithinRoot(forwardLink, allowed)).toBe(false);
          expect(isRealPathWithinRoot(backslashLink, allowed)).toBe(false);
          expect(isRealPathWithinRoot(mixedLink, allowed)).toBe(false);
          expect(realpathNative).not.toHaveBeenCalled();
          expect(isRealPathWithinRoot(file, rootLink)).toBe(false);
          expect(isRealPathWithinRoot(NodePath.join(rootLink, "leak.png"), rootLink)).toBe(false);
          expect(isRealPathWithinRoot(file, allowed)).toBe(true);
          for (const [called] of realpathNative.mock.calls) {
            expect(String(called)).not.toMatch(/attacker|root-link/u);
          }
        } finally {
          realpathNative.mockRestore();
        }
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!symlinksSupported)(
    "rejects a symlink to a UNC path with appended components without probing children",
    () => {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-network-order-"));
      try {
        const allowed = NodePath.join(directory, "allowed");
        NodeFS.mkdirSync(allowed);
        const rootLink = NodePath.join(allowed, "root-link");
        NodeFS.symlinkSync("//attacker/share/root", rootLink, "file");
        expect(isRealPathWithinRoot(NodePath.join(rootLink, "leak.png"), allowed)).toBe(false);
        expect(canonicalizeExistingLocalPath(NodePath.join(rootLink, "leak.png"))).toBe(null);
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("canonicalizes existing local paths and fails closed on missing or UNC symlink paths", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-canonical-"));
    try {
      const file = NodePath.join(directory, "ok.png");
      NodeFS.writeFileSync(file, "");
      const expectedFile = NodeFS.realpathSync(file);
      const missing = NodePath.join(directory, "missing.png");
      const realpathNative = vi.spyOn(NodeFS.realpathSync, "native");
      try {
        expect(canonicalizeExistingLocalPath("//attacker/share/x")).toBe(null);
        expect(canonicalizeExistingLocalPath("\\\\attacker\\share\\x")).toBe(null);
        expect(realpathNative).not.toHaveBeenCalled();
        expect(canonicalizeExistingLocalPath(file)).toBe(expectedFile);
        expect(realpathNative).toHaveBeenCalledTimes(1);
        expect(canonicalizeExistingLocalPath(missing)).toBe(null);
      } finally {
        realpathNative.mockRestore();
      }
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(!symlinksSupported)(
    "fails closed on symlinks targeting UNC shares without calling realpathSync.native",
    () => {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-symlink-"));
      try {
        const allowed = NodePath.join(directory, "allowed");
        NodeFS.mkdirSync(allowed);
        const target = NodePath.join(allowed, "target.png");
        NodeFS.writeFileSync(target, "");
        const expectedTarget = NodeFS.realpathSync(target);
        const forwardLink = NodePath.join(allowed, "forward.png");
        NodeFS.symlinkSync("//attacker/share/leak.png", forwardLink, "file");
        const backslashLink = NodePath.join(allowed, "backslash.png");
        NodeFS.symlinkSync("\\\\attacker\\share\\leak.png", backslashLink, "file");
        const realpathNative = vi.spyOn(NodeFS.realpathSync, "native");
        try {
          expect(canonicalizeExistingLocalPath(forwardLink)).toBe(null);
          expect(canonicalizeExistingLocalPath(backslashLink)).toBe(null);
          expect(realpathNative).not.toHaveBeenCalled();
          expect(canonicalizeExistingLocalPath(target)).toBe(expectedTarget);
          expect(canonicalizeExistingLocalPath(NodePath.join(directory, "missing.png"))).toBe(null);
        } finally {
          realpathNative.mockRestore();
        }
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});

describe("ThreadAccessPolicyPort physical path resolution", () => {
  it("only treats backslash as a separator for Windows paths", () => {
    expect(normalizePhysicalRoot("/", "\\")).toBe("\\");
    expect(joinPhysical("/", "attacker", "\\")).toBe("\\attacker");
    expect(joinPhysical("\\", "attacker", "\\")).toBe("\\attacker");
    expect(joinPhysical("/", "attacker", "\\")).not.toContain("/\\attacker");
    expect(joinPhysical("/root/evil\\", "secret", "/")).toBe("/root/evil\\/secret");
    expect(appendMissingSuffix("/root", "\\evil", "/")).toBe("/root/\\evil");
    expect(appendMissingSuffix("/root", "/evil\\/ok.txt", "/")).toBe("/root/evil\\/ok.txt");
    expect(appendMissingSuffix("C:\\root", "\\tail", "\\")).toBe("C:\\root\\tail");
  });

  it.skipIf(!symlinksSupported || NodePath.sep !== "/")(
    "treats a trailing backslash directory name on POSIX as a literal filename",
    () => {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-backslash-dir-"));
      try {
        const root = NodePath.join(directory, "root");
        const backslashDir = NodePath.join(root, "evil\\");
        const outside = NodePath.join(directory, "outside");
        NodeFS.mkdirSync(backslashDir, { recursive: true });
        NodeFS.mkdirSync(outside);
        const outsideTarget = NodePath.join(outside, "secret.txt");
        NodeFS.writeFileSync(outsideTarget, "secret");
        const realOutsideTarget = NodeFS.realpathSync(outsideTarget);
        const secretLink = NodePath.join(backslashDir, "secret");
        NodeFS.symlinkSync(outsideTarget, secretLink, "file");
        const okFile = NodePath.join(backslashDir, "ok.txt");
        NodeFS.writeFileSync(okFile, "ok");
        const realOkFile = NodeFS.realpathSync(okFile);
        expect(isRealPathWithinRoot(secretLink, root)).toBe(false);
        expect(canonicalizeExistingLocalPath(secretLink)).toBe(realOutsideTarget);
        expect(resolveExistingLocalPath(secretLink)).toEqual({
          kind: "found",
          path: realOutsideTarget,
        });
        expect(isRealPathWithinRoot(okFile, root)).toBe(true);
        expect(canonicalizeExistingLocalPath(okFile)).toBe(realOkFile);
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("reports missing for missing ancestry, non-directory traversal, trailing dot, and trailing slash", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-resolve-"));
    try {
      const root = NodePath.join(directory, "root");
      NodeFS.mkdirSync(root);
      const page = NodePath.join(root, "page.html");
      const file = NodePath.join(root, "file.txt");
      NodeFS.writeFileSync(page, "<p>page</p>");
      NodeFS.writeFileSync(file, "file");
      const realPage = NodeFS.realpathSync(page);
      const realRoot = NodeFS.realpathSync(root);
      const sep = NodePath.sep;
      expect(resolveExistingLocalPath(page)).toEqual({ kind: "found", path: realPage });
      expect(resolveExistingLocalPath(`${root}${sep}`)).toEqual({
        kind: "found",
        path: realRoot,
      });
      for (const candidate of [
        `${root}${sep}missing${sep}..${sep}page.html`,
        `${root}${sep}file.txt${sep}..${sep}page.html`,
        `${root}${sep}file.txt${sep}.`,
        `${page}${sep}`,
      ]) {
        expect(resolveExistingLocalPath(candidate)).toEqual({ kind: "missing" });
        expect(canonicalizeExistingLocalPath(candidate)).toBe(null);
      }
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(!symlinksSupported)(
    "reports missing when a symlink target traverses a missing component",
    () => {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-symlink-missing-"));
      try {
        const root = NodePath.join(directory, "root");
        NodeFS.mkdirSync(root);
        const page = NodePath.join(root, "page.html");
        NodeFS.writeFileSync(page, "<p>page</p>");
        const link = NodePath.join(root, "link.html");
        NodeFS.symlinkSync(`nope${NodePath.sep}..${NodePath.sep}page.html`, link, "file");
        expect(resolveExistingLocalPath(link)).toEqual({ kind: "missing" });
        expect(canonicalizeExistingLocalPath(link)).toBe(null);
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});

describe("ThreadAccessPolicyPort symlink edges", () => {
  it.skipIf(!symlinksSupported)(
    "resolves repeated symlink components and trailing-slash symlink targets physically",
    () => {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-repeat-link-"));
      try {
        const root = NodePath.join(directory, "root");
        const dir = NodePath.join(root, "dir");
        NodeFS.mkdirSync(dir, { recursive: true });
        const file = NodePath.join(dir, "SKILL.md");
        NodeFS.writeFileSync(file, "x");
        const realFile = NodeFS.realpathSync(file);
        const link = NodePath.join(root, "link");
        NodeFS.symlinkSync("dir", link);
        expect(resolveLocalPathForScan(`${root}/link/../link/SKILL.md`)).toEqual({
          kind: "found",
          path: realFile,
        });
        expect(resolveExistingLocalPath(`${root}/link/../link/SKILL.md`)).toEqual({
          kind: "found",
          path: realFile,
        });
        const regular = NodePath.join(root, "regular");
        NodeFS.writeFileSync(regular, "x");
        const slashTarget = NodePath.join(root, "slash-target");
        NodeFS.symlinkSync("regular/", slashTarget);
        expect(resolveLocalPathForScan(slashTarget)).toEqual({
          kind: "missing",
          path: NodeFS.realpathSync(regular),
        });
        expect(resolveLocalPathForScan("")).toEqual({ kind: "denied" });
        expect(resolveExistingLocalPath("")).toEqual({ kind: "denied" });
        expect(canonicalizeExistingLocalPath("")).toBe(null);
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!symlinksSupported)(
    "rejects containment for paths that traverse a non-directory",
    () => {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-containment-"));
      try {
        const root = NodePath.join(directory, "root");
        const sub = NodePath.join(root, "sub");
        const outside = NodePath.join(root, "outside");
        NodeFS.mkdirSync(sub, { recursive: true });
        NodeFS.mkdirSync(outside, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(sub, "file.txt"), "");
        NodeFS.writeFileSync(NodePath.join(outside, "page.html"), "<p></p>");
        const linkFile = NodePath.join(root, "linkFile");
        NodeFS.symlinkSync("sub/file.txt", linkFile, "file");
        const candidate = `${root}/linkFile/../../outside/page.html`;
        expect(isRealPathWithinRoot(candidate, root)).toBe(false);
        expect(canonicalizeExistingLocalPath(candidate)).toBe(null);
        expect(resolveExistingLocalPath(candidate)).toEqual({ kind: "missing" });
        expect(resolveLocalPathForScan(linkFile).kind).toBe("found");
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});

describe("ThreadAccessPolicyPort EACCES pending resolution", () => {
  it.skipIf(!symlinksSupported || (process.getuid?.() ?? 1) === 0)(
    "does not ascend above the failed component",
    () => {
      const directory = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-eacces-pending-")),
      );
      try {
        const skills = NodePath.join(directory, "skills");
        const priv = NodePath.join(skills, "private");
        const sub = NodePath.join(priv, "sub");
        const victim = NodePath.join(skills, "victim");
        const outsideVictim = NodePath.join(directory, "victim");
        NodeFS.mkdirSync(sub, { recursive: true });
        NodeFS.mkdirSync(victim, { recursive: true });
        NodeFS.mkdirSync(outsideVictim, { recursive: true });
        NodeFS.symlinkSync("private/sub/../..", NodePath.join(skills, "bad"));
        NodeFS.symlinkSync("private/sub/../../../victim", NodePath.join(skills, "bad-sibling"));
        NodeFS.chmodSync(priv, 0o000);
        try {
          const result = resolveLocalPathForScan(NodePath.join(skills, "bad"));
          expect(result).toEqual({ kind: "unreadable", path: sub });
          expect(resolveLocalPathForScan(NodePath.join(skills, "bad-sibling"))).toEqual({
            kind: "unreadable",
            path: sub,
          });
        } finally {
          NodeFS.chmodSync(priv, 0o755);
        }
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!symlinksSupported)(
    "does not treat a TOCTOU ENOTDIR during canonicalization as resolved",
    () => {
      const directory = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-toctou-enotdir-")),
      );
      try {
        const file = NodePath.join(directory, "file.txt");
        NodeFS.writeFileSync(file, "");
        const realpathNative = vi.spyOn(NodeFS.realpathSync, "native").mockImplementation(() => {
          throw Object.assign(new Error("notdir"), { code: "ENOTDIR" });
        });
        try {
          expect(isRealPathWithinRoot(file, directory)).toBe(false);
          expect(canonicalizeExistingLocalPath(file)).toBe(null);
          expect(resolveExistingLocalPath(file)).toEqual({ kind: "missing" });
          expect(resolveLocalPathForScan(file)).toEqual({ kind: "missing", path: file });
        } finally {
          realpathNative.mockRestore();
        }
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    },
  );
  it("does not treat a TOCTOU ENOENT during canonicalization as resolved", () => {
    const directory = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-toctou-")),
    );
    try {
      const file = NodePath.join(directory, "file.txt");
      NodeFS.writeFileSync(file, "");
      const realpathNative = vi.spyOn(NodeFS.realpathSync, "native").mockImplementation(() => {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      });
      try {
        expect(isRealPathWithinRoot(file, directory)).toBe(false);
        expect(canonicalizeExistingLocalPath(file)).toBe(null);
        expect(resolveExistingLocalPath(file)).toEqual({ kind: "missing" });
        expect(resolveLocalPathForScan(file)).toEqual({ kind: "missing", path: file });
      } finally {
        realpathNative.mockRestore();
      }
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("ThreadAccessPolicyPort directory search permission edges", () => {
  it.skipIf(!symlinksSupported || (process.getuid?.() ?? 1) === 0)(
    "classifies dot and dot-dot traversal under an unsearchable directory as unreadable",
    () => {
      const directory = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-search-perm-")),
      );
      try {
        const root = NodePath.join(directory, "root");
        const secret = NodePath.join(root, "secret");
        const ok = NodePath.join(root, "ok.txt");
        NodeFS.mkdirSync(secret, { recursive: true });
        NodeFS.writeFileSync(ok, "ok");
        NodeFS.chmodSync(secret, 0o000);
        try {
          const sep = NodePath.sep;
          expect(resolveLocalPathForScan(`${root}${sep}secret${sep}..${sep}ok.txt`)).toEqual({
            kind: "unreadable",
            path: secret,
          });
          expect(resolveLocalPathForScan(`${root}${sep}secret${sep}.${sep}ok.txt`)).toEqual({
            kind: "unreadable",
            path: secret,
          });
          expect(resolveExistingLocalPath(`${root}${sep}secret${sep}..${sep}ok.txt`)).toEqual({
            kind: "denied",
          });
        } finally {
          NodeFS.chmodSync(secret, 0o755);
        }
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!symlinksSupported)(
    "reports missing when a missing ancestor precedes a looping symlink",
    () => {
      const directory = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-search-missing-")),
      );
      try {
        const root = NodePath.join(directory, "root");
        NodeFS.mkdirSync(root, { recursive: true });
        NodeFS.symlinkSync("loop", NodePath.join(root, "loop"));
        const candidate = `${root}${NodePath.sep}missing${NodePath.sep}..${NodePath.sep}loop`;
        expect(resolveLocalPathForScan(candidate)).toEqual({
          kind: "missing",
          path: NodePath.join(root, "loop"),
        });
        expect(resolveExistingLocalPath(candidate)).toEqual({ kind: "missing" });
        expect(canonicalizeExistingLocalPath(candidate)).toBe(null);
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});

// oxlint-disable effecttsgo/node-builtin-import -- creates temp paths for containment checks and spies on node:fs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { isRealPathWithinRoot } from "./ThreadAccessPolicyPort.ts";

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
});

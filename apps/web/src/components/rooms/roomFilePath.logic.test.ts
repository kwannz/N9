import { describe, expect, it } from "vite-plus/test";

import { formatQuotedFileSnippet, resolveSafeRoomPreviewPath } from "./roomFilePath.logic";

describe("roomFilePath.logic", () => {
  const root = "/workspace/n9-app";

  it("allows safe relative and in-root absolute paths", () => {
    expect(resolveSafeRoomPreviewPath("src/index.ts", root)).toBe("src/index.ts");
    expect(resolveSafeRoomPreviewPath("./src/rooms/RoomView.tsx", root)).toBe(
      "src/rooms/RoomView.tsx",
    );
    expect(resolveSafeRoomPreviewPath("src/a/../b.ts", root)).toBe("src/b.ts");
    expect(resolveSafeRoomPreviewPath("/workspace/n9-app/apps/web/src/App.tsx", root)).toBe(
      "apps/web/src/App.tsx",
    );
  });

  it("rejects null bytes, tilde paths, UNC/network paths, parent traversal, out-of-root paths, secrets/files, and missing root", () => {
    expect(resolveSafeRoomPreviewPath("src/a\0.ts", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("~", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("~/.ssh/config", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("~\\.ssh\\id_rsa", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("~root/.bashrc", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("./~/.ssh/config", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("src/../~/.ssh/config", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("//fileserver/share/secret.ts", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("\\\\fileserver\\share\\secret.ts", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("C:secret.ts", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("C:/workspace/n9-app/src/index.ts", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("src/index.ts", "~/workspace")).toBeNull();
    expect(resolveSafeRoomPreviewPath("../outside.ts", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("src/../../outside.ts", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("/etc/passwd", root)).toBeNull();
    expect(resolveSafeRoomPreviewPath("/workspace/n9-app-other/a.ts", root)).toBeNull();
    expect(
      resolveSafeRoomPreviewPath("secrets/files/0123456789abcdef0123456789abcdef", root),
    ).toBeNull();
    expect(
      resolveSafeRoomPreviewPath(
        "/workspace/n9-app/secrets/files/0123456789abcdef0123456789abcdef",
        root,
      ),
    ).toBeNull();
    expect(resolveSafeRoomPreviewPath("src/index.ts", undefined)).toBeNull();
  });

  it("formats single-line and multi-line file quote snippets", () => {
    expect(
      formatQuotedFileSnippet({
        path: "src/index.ts",
        startLine: 12,
        endLine: 12,
        contents: "const x = 1;",
      }),
    ).toBe("`src/index.ts:L12`\n> const x = 1;");

    expect(
      formatQuotedFileSnippet({
        path: "src/index.ts",
        startLine: 10,
        endLine: 11,
        contents: "line 10\nline 11\n",
      }),
    ).toBe("`src/index.ts:L10-L11`\n> line 10\n> line 11");
  });
});

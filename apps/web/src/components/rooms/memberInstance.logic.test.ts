// 职责：验证成员实例纯逻辑：目录子集编辑、升级字段格式化。
import { describe, expect, it } from "vite-plus/test";
import type { MemberFolderAccess } from "@n9tools/contracts";

import {
  formatUpgradeFieldValue,
  roomMemberUpgradeFieldValue,
  setSubsetFolderAccess,
  startSubsetAccess,
  toggleSubsetFolder,
} from "./memberInstance.logic";

const projectA = "project:a" as never;
const projectB = "project:b" as never;
const mountA = { projectId: projectA, access: "read-write" as const };
const mountB = { projectId: projectB, access: "read-only" as const };

describe("memberInstance.logic", () => {
  it("starts subset access with every mounted folder granted", () => {
    expect(startSubsetAccess([mountA, mountB])).toEqual({
      kind: "subset",
      folders: [mountA, mountB],
    });
  });

  it("toggles subset grants on and off", () => {
    const initial = startSubsetAccess([mountA, mountB]);
    expect(toggleSubsetFolder(initial, mountB, false)).toEqual({
      kind: "subset",
      folders: [mountA],
    });
    expect(toggleSubsetFolder({ kind: "none" }, mountA, true)).toEqual({
      kind: "subset",
      folders: [mountA],
    });
  });

  it("updates a folder grant access mode", () => {
    const initial: MemberFolderAccess = startSubsetAccess([mountA, mountB]);
    expect(setSubsetFolderAccess(initial, projectA, "read-only")).toEqual({
      kind: "subset",
      folders: [
        { projectId: projectA, access: "read-only" },
        { projectId: projectB, access: "read-only" },
      ],
    });
  });

  it("formats upgrade field values", () => {
    expect(formatUpgradeFieldValue(null)).toBe("-");
    expect(formatUpgradeFieldValue(true)).toBe("true");
    expect(formatUpgradeFieldValue({ instanceId: "n9", model: "deepseek-chat" })).toBe(
      "deepseek-chat · n9",
    );
    expect(roomMemberUpgradeFieldValue({ persona: "p" } as never, "persona")).toBe("p");
  });
});

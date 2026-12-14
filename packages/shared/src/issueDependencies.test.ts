/**
 * 职责：守护本地 issue 新建与依赖编辑的纯逻辑：key 规范化、候选过滤、可建目标筛选与单字段补丁。
 * 边界：只测纯函数；夹具是手写的最小契约值，不经过 RPC、存储或渲染层。
 * 核心不变量：blocker 去自环、去空、大小写无关去重且保序；候选与目标只含当前可见的合法项；
 *             单字段补丁只带被编辑的键，`blockedBy` 绝不带 `body` / `title`。
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  blockerCandidates,
  buildIssueFieldUpdatePatch,
  initialCreateTarget,
  localCreateTargets,
  normalizeBlockerKey,
  normalizeBlockerKeys,
  parseBlockerKeyText,
  toggleBlockerKey,
  type BlockerSourceRow,
  type LocalCreateProject,
} from "./issueDependencies.ts";

const row = (input: {
  readonly key: string;
  readonly scope?: string;
  readonly title?: string;
}): BlockerSourceRow => ({
  key: input.key,
  displayKey: `#${input.key}`,
  title: input.title ?? `Issue ${input.key}`,
  stateName: "Todo",
  scope: input.scope ?? "proj-1",
});

describe("normalizeBlockerKey", () => {
  it("strips the display hash and whitespace", () => {
    expect(normalizeBlockerKey("  #12 ")).toBe("12");
    expect(normalizeBlockerKey("##7")).toBe("7");
    expect(normalizeBlockerKey("ENG-3")).toBe("ENG-3");
    expect(normalizeBlockerKey("   ")).toBeNull();
    expect(normalizeBlockerKey("#")).toBeNull();
  });

  it("never returns a value containing only a hash", () => {
    fc.assert(
      fc.property(fc.string(), (raw) => {
        const key = normalizeBlockerKey(raw);
        if (key !== null) {
          expect(key.trim()).toBe(key);
          expect(key.startsWith("#")).toBe(false);
          expect(key.length).toBeGreaterThan(0);
        }
      }),
    );
  });
});

describe("normalizeBlockerKeys", () => {
  it("drops blanks, the issue itself and case-insensitive repeats, keeping first order", () => {
    expect(normalizeBlockerKeys(["3", " #5 ", "3", "proj-1", "5", ""], "PROJ-1")).toEqual([
      "3",
      "5",
    ]);
  });

  it("is idempotent and always self-loop free for any input", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 6 }), { maxLength: 12 }),
        fc.string({ maxLength: 4 }),
        (entries, ownKey) => {
          const once = normalizeBlockerKeys(entries, ownKey);
          expect(normalizeBlockerKeys(once, ownKey)).toEqual(once);
          const own = normalizeBlockerKey(ownKey)?.toLowerCase();
          for (const key of once) {
            expect(key).not.toBe("");
            expect(key.toLowerCase()).not.toBe(own);
          }
          expect(new Set(once.map((key) => key.toLowerCase())).size).toBe(once.length);
          const uniqueInput = new Set(entries.map((entry) => entry.trim()).filter(Boolean));
          expect(once.length).toBeLessThanOrEqual(uniqueInput.size);
        },
      ),
    );
  });

  it("parses comma, semicolon and newline separated text the same way", () => {
    expect(parseBlockerKeyText("#4, 6\n9; 4", "1")).toEqual(["4", "6", "9"]);
    fc.assert(
      fc.property(fc.array(fc.stringMatching(/^#?[0-9]{0,3}$/u), { maxLength: 8 }), (parts) => {
        const text = parts.join(parts.length % 2 === 0 ? ", " : "\n");
        expect(parseBlockerKeyText(text, "1")).toEqual(normalizeBlockerKeys(parts, "1"));
      }),
    );
  });

  it("toggles a key on and off without touching the rest", () => {
    expect(toggleBlockerKey(["2"], "3", "1")).toEqual(["2", "3"]);
    expect(toggleBlockerKey(["2", "3"], "#3", "1")).toEqual(["2"]);
    expect(toggleBlockerKey(["2"], "1", "1")).toEqual(["2"]);
    expect(toggleBlockerKey(["2"], "  ", "1")).toEqual(["2"]);
  });
});

describe("buildIssueFieldUpdatePatch", () => {
  it("writes only the edited title, trimmed", () => {
    expect(buildIssueFieldUpdatePatch("title", "  New title ", "1")).toEqual({
      title: "New title",
    });
  });

  it("keeps the body byte for byte, leading spaces included", () => {
    expect(buildIssueFieldUpdatePatch("body", "\n    code block\n", "1")).toEqual({
      body: "\n    code block\n",
    });
  });

  it("parses blocked by text instead of writing it anywhere else", () => {
    expect(buildIssueFieldUpdatePatch("blockedBy", "#4, 6\n9; 4", "9")).toEqual({
      blockedBy: ["4", "6"],
    });
  });

  it("∀ field and text: the patch carries exactly one key, and only blockedBy is self-loop free", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("title" as const, "body" as const, "blockedBy" as const),
        fc.string(),
        fc.stringMatching(/^[0-9]{1,3}$/u),
        (field, value, selfKey) => {
          const patch = buildIssueFieldUpdatePatch(field, value, selfKey);
          expect(Object.keys(patch)).toEqual([field]);
          if (field === "blockedBy") {
            expect(patch).not.toHaveProperty("body");
            expect(patch).not.toHaveProperty("title");
            const keys = (patch as { readonly blockedBy: ReadonlyArray<string> }).blockedBy;
            expect(keys).toEqual(normalizeBlockerKeys(value.split(/[\s,;]+/u), selfKey));
            expect(new Set(keys.map((key) => key.toLowerCase())).size).toBe(keys.length);
            for (const key of keys) expect(key.toLowerCase()).not.toBe(selfKey.toLowerCase());
            // No blank key survives: the tracker would refuse the whole set.
            for (const key of keys) expect(key.trim()).toBe(key);
            expect(keys.every((key) => key.length > 0)).toBe(true);
          }
        },
      ),
    );
  });
});

describe("blockerCandidates", () => {
  it("keeps only other issues of the same scope that are not picked yet", () => {
    const candidates = blockerCandidates({
      rows: [
        row({ key: "1" }),
        row({ key: "2" }),
        row({ key: "3", scope: "proj-2" }),
        row({ key: "2", title: "duplicate" }),
        row({ key: "4" }),
      ],
      scope: "proj-1",
      ownKey: "1",
      selected: ["4"],
    });
    expect(candidates.map((candidate) => candidate.key)).toEqual(["2"]);
  });

  it("never offers the issue itself, a picked key or another scope", () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[0-9]{1,3}$/u), { maxLength: 15 }),
        fc.stringMatching(/^[0-9]{1,3}$/u),
        fc.uniqueArray(fc.stringMatching(/^[0-9]{1,3}$/u), { maxLength: 5 }),
        (keys, ownKey, selected) => {
          const rows = keys.map((key) => row({ key }));
          const candidates = blockerCandidates({
            rows,
            scope: "proj-1",
            ownKey,
            selected,
          });
          const picked = new Set(selected.map((key) => key.toLowerCase()));
          const ids = candidates.map((candidate) => candidate.key.toLowerCase());
          expect(new Set(ids).size).toBe(ids.length);
          for (const id of ids) {
            expect(id).not.toBe(ownKey.toLowerCase());
            expect(picked.has(id)).toBe(false);
          }
          expect(ids.length).toBeLessThanOrEqual(new Set(keys).size);
        },
      ),
    );
  });
});

describe("localCreateTargets", () => {
  const project = (environmentId: string, projectId: string): LocalCreateProject => ({
    environmentId,
    projectId,
    title: `${environmentId}/${projectId}`,
  });

  it("keeps permitted environments that have a project", () => {
    const targets = localCreateTargets({
      environments: [
        { environmentId: "env-a", label: "A" },
        { environmentId: "env-b", label: "B" },
        { environmentId: "env-c", label: "C" },
      ],
      permitted: new Set(["env-a", "env-c"]),
      projects: [project("env-a", "p1"), project("env-b", "p2")],
    });
    expect(targets.map((target) => target.environment.environmentId)).toEqual(["env-a"]);
    expect(targets[0]!.projects.map((entry) => entry.projectId)).toEqual(["p1"]);
  });

  it("opens on the asked target when it is still offered, else the first", () => {
    const targets = localCreateTargets({
      environments: [
        { environmentId: "env-a", label: "A" },
        { environmentId: "env-b", label: "B" },
      ],
      permitted: new Set(["env-a", "env-b"]),
      projects: [project("env-a", "p1"), project("env-a", "p2"), project("env-b", "p3")],
    });
    expect(initialCreateTarget(targets, { environmentId: "env-a", projectId: "p2" })).toMatchObject(
      {
        environment: { environmentId: "env-a" },
        project: { projectId: "p2" },
      },
    );
    expect(initialCreateTarget(targets, { environmentId: "gone", projectId: "x" })).toMatchObject({
      environment: { environmentId: "env-a" },
      project: { projectId: "p1" },
    });
    expect(initialCreateTarget([], {})).toBeNull();
  });

  it("only ever returns permitted environments and their own projects", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^env-[a-c]$/u), { maxLength: 3 }),
        fc.array(fc.stringMatching(/^env-[a-c]$/u), { maxLength: 3 }),
        fc.uniqueArray(fc.stringMatching(/^p[0-9]$/u), { maxLength: 6 }),
        (environmentIds, permittedIds, projectIds) => {
          const environments = environmentIds.map((environmentId) => ({
            environmentId,
            label: environmentId,
          }));
          const projects = projectIds.map((projectId, index) =>
            project(
              environmentIds[index % Math.max(environmentIds.length, 1)] ?? "env-x",
              projectId,
            ),
          );
          const targets = localCreateTargets({
            environments,
            permitted: new Set(permittedIds),
            projects,
          });
          for (const target of targets) {
            expect(permittedIds).toContain(target.environment.environmentId);
            expect(target.projects.length).toBeGreaterThan(0);
            for (const entry of target.projects) {
              expect(entry.environmentId).toBe(target.environment.environmentId);
            }
          }
        },
      ),
    );
  });
});

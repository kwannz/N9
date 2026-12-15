// 职责：验证 Issue 写入的纯逻辑：token 解析去重与上限、可创建 scope 过滤、阻塞依赖增删。
// 边界：只测纯函数与契约值，不发请求、不依赖 React。
// 不变量：token 保序去重且不含空项；非法上限返回 invalid；依赖集合增删幂等且保留原顺序。
import { IssueTrackerKind } from "@n9tools/contracts";
import type { EnvironmentId, IssueListResult, ProjectId } from "@n9tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  creatableIssueScopes,
  issueBlockersAfterAdd,
  parseIssueTokens,
  withIssueBlocker,
  withoutIssueBlocker,
  type IssueTokenLimits,
} from "./issueWrite.logic";

const LIMITS: IssueTokenLimits = { maxItems: 3, maxLength: 8 };

describe("parseIssueTokens", () => {
  it("trims, drops blanks, and keeps the first occurrence in order", () => {
    fc.assert(
      fc.property(fc.array(fc.string({ maxLength: 12 }), { maxLength: 8 }), (parts) => {
        const text = parts.join(",");
        const parsed = parseIssueTokens(text, {
          maxItems: 100,
          maxLength: 12,
        });
        for (const value of parsed.values) {
          expect(value.length).toBeGreaterThan(0);
          expect(value).toBe(value.trim());
        }
        expect(new Set(parsed.values).size).toBe(parsed.values.length);
        // Every kept token is one of the typed segments, in its first-appearance order.
        const firstAppearance = [
          ...new Set(
            text
              .split(/[,\n\t]+/u)
              .map((part) => part.trim())
              .filter(Boolean),
          ),
        ];
        expect(parsed.values).toEqual(firstAppearance);
        expect(parsed.valid).toBe(parsed.values.every((value) => value.length <= 12));
      }),
    );
  });

  it("is invalid past the item or length limit", () => {
    expect(parseIssueTokens("a,b,c", LIMITS).valid).toBe(true);
    expect(parseIssueTokens("a,b,c,d", LIMITS).valid).toBe(false);
    expect(parseIssueTokens("toolongvalue", LIMITS).valid).toBe(false);
    expect(parseIssueTokens("a, a ,b", LIMITS).values).toEqual(["a", "b"]);
    expect(parseIssueTokens("", LIMITS)).toEqual({ values: [], valid: true });
  });
});

describe("issue blockers", () => {
  it("adds a key once without reordering the set", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 999 }).map(String), { maxLength: 10 }),
        fc.string({ maxLength: 10 }),
        (keys, extra) => {
          let current: ReadonlyArray<string> = [];
          for (const key of keys) current = withIssueBlocker(current, key);
          const added = withIssueBlocker(current, extra);
          expect(added.length).toBeGreaterThanOrEqual(current.length);
          expect(added.slice(0, current.length)).toEqual(current);
          expect(new Set(added).size).toBe(added.length);
          expect(added).not.toContain("");
          expect(withIssueBlocker(added, extra)).toEqual(added);
        },
      ),
    );
  });

  it("removes every occurrence of a key and leaves the rest", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 999 }).map(String), { maxLength: 10 }),
        fc.integer({ min: 1, max: 999 }).map(String),
        (keys, removed) => {
          let current: ReadonlyArray<string> = [];
          for (const key of keys) current = withIssueBlocker(current, key);
          const next = withoutIssueBlocker(current, removed);
          expect(next).not.toContain(removed);
          expect(next).toEqual(current.filter((key) => key !== removed));
        },
      ),
    );
  });

  it("rejects a typed batch that cannot be sent", () => {
    expect(issueBlockersAfterAdd(["1"], "2,3")).toEqual(["1", "2", "3"]);
    expect(issueBlockersAfterAdd(["1"], "x".repeat(65))).toBeNull();
    expect(issueBlockersAfterAdd(["1"], "2, 2")).toEqual(["1", "2"]);
  });
});

const environmentId = "env-1" as EnvironmentId;
const projectA = "project-a" as ProjectId;

const answer = (input: {
  readonly create: boolean;
  readonly scopes: ReadonlyArray<{ readonly projectId: string; readonly scope: string }>;
}): IssueListResult => ({
  viewers: {},
  trackers: [
    {
      tracker: IssueTrackerKind.make("local"),
      host: "local",
      projectCount: 1,
      capabilities: {
        create: input.create,
        edit: true,
        comment: true,
        labels: true,
        assignees: true,
        reactions: false,
        templates: false,
        linkedPullRequests: false,
        events: false,
        search: true,
        dependencies: true,
      },
      configured: true,
      detail: null,
    },
  ],
  entries: [],
  errors: [],
  nextCursors: {},
  scopes: input.scopes.map((scope) => ({
    projectId: scope.projectId as ProjectId,
    tracker: IssueTrackerKind.make("local"),
    host: "local",
    scope: scope.scope,
  })),
});

describe("creatableIssueScopes", () => {
  it("keeps only scopes whose tracker can create, once each", () => {
    const scopes = creatableIssueScopes({
      answers: [
        [
          environmentId,
          answer({
            create: true,
            scopes: [
              { projectId: projectA, scope: "a" },
              { projectId: projectA, scope: "a" },
              { projectId: projectA, scope: "b" },
            ],
          }),
        ],
      ],
      projects: [{ id: projectA, title: "Project A", environmentId }],
    });
    expect(scopes.map((scope) => scope.scope)).toEqual(["a", "b"]);
    expect(scopes[0]?.projectTitle).toBe("Project A");
  });

  it("offers nothing when the tracker cannot create", () => {
    expect(
      creatableIssueScopes({
        answers: [
          [environmentId, answer({ create: false, scopes: [{ projectId: projectA, scope: "a" }] })],
        ],
        projects: [],
      }),
    ).toEqual([]);
  });
});

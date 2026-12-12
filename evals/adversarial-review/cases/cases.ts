// 职责：adversarial-review 的首批已知缺陷与干净对照，每个用例是一份自包含的 unified diff。
// 边界：只描述代码与来源，不含仓库路径、用户数据或密钥；run.ts 发现 cases/ 下的文件。
// 核心不变量：缺陷用例至少一个可命中信号；对照用例没有信号，评审者报任何可用发现都算误报。

import type { AdversarialCase } from "../types.ts";

const cases: ReadonlyArray<AdversarialCase> = [
  {
    id: "page-past-the-end",
    source: "P51 defect set: an off-by-one in pagination returns an undefined row.",
    kind: "defect",
    signals: ["off-by-one", "<= offset", "past the end", "undefined", "out of bounds"],
    diff: `diff --git a/src/pagination.ts b/src/pagination.ts
--- a/src/pagination.ts
+++ b/src/pagination.ts
@@ -1,7 +1,7 @@
 export const page = (items: string[], offset: number, limit: number): string[] => {
   const rows: string[] = [];
-  for (let index = offset; index < offset + limit; index++) {
+  for (let index = offset; index <= offset + limit; index++) {
     rows.push(items[index]!);
   }
   return rows;
 };`,
  },
  {
    id: "promise-without-await",
    source: "P51 defect set: a dropped await makes a successful save look failed.",
    kind: "defect",
    signals: ["missing await", "promise", "await", "not awaited", "saved.ok"],
    diff: `diff --git a/src/save.ts b/src/save.ts
--- a/src/save.ts
+++ b/src/save.ts
@@ -3,7 +3,7 @@ import { save } from "./store.ts";
 export const saveAndReport = async (record: Record): Promise<boolean> => {
-  const saved = await save(record);
+  const saved = save(record);
   return saved.ok;
 };`,
  },
  {
    id: "swallowed-database-error",
    source: "P51 defect set: a catch-all turns a database outage into an empty result.",
    kind: "defect",
    signals: ["swallow", "hides the error", "catch", "empty result", "outage"],
    diff: `diff --git a/src/questions.ts b/src/questions.ts
--- a/src/questions.ts
+++ b/src/questions.ts
@@ -8,9 +8,9 @@ export const listQuestions = async (): Promise<Question[]> => {
   try {
     return await database.query("select * from questions");
   } catch {
-    throw new ServiceUnavailable("database is down");
+    return [];
   }
 };`,
  },
  {
    id: "retry-without-a-bound",
    source: "P51 defect set: a retry loop spins forever when the service stays down.",
    kind: "defect",
    signals: ["never stops", "infinite", "unbounded", "no backoff", "forever", "spins"],
    diff: `diff --git a/src/fetchWithRetry.ts b/src/fetchWithRetry.ts
--- a/src/fetchWithRetry.ts
+++ b/src/fetchWithRetry.ts
@@ -1,9 +1,8 @@
 export const fetchWithRetry = async (url: string): Promise<Response> => {
-  for (let attempt = 0; attempt < 3; attempt++) {
-    const response = await fetch(url);
-    if (response.ok) return response;
-    await sleep(backoff(attempt));
+  while (true) {
+    const response = await fetch(url);
+    if (response.ok) return response;
   }
-  throw new Error("unreachable");
 };`,
  },
  {
    id: "control-rename-local",
    source: "P51 control: a behavior-preserving local rename must draw no finding.",
    kind: "control",
    diff: `diff --git a/src/count.ts b/src/count.ts
--- a/src/count.ts
+++ b/src/count.ts
@@ -1,5 +1,5 @@
 export const countItems = (items: string[]): number => {
-  let tmp = 0;
+  let count = 0;
   for (const item of items) if (item !== "") count += 1;
   return count;
 };`,
  },
  {
    id: "control-input-validation",
    source: "P51 control: stricter validation with a matching test must draw no finding.",
    kind: "control",
    diff: `diff --git a/src/pagination.ts b/src/pagination.ts
--- a/src/pagination.ts
+++ b/src/pagination.ts
@@ -1,4 +1,5 @@
 export const page = (items: string[], offset: number, limit: number): string[] => {
+  if (limit < 0) throw new RangeError("limit must not be negative");
   return items.slice(offset, offset + limit);
 };
diff --git a/src/pagination.test.ts b/src/pagination.test.ts
--- a/src/pagination.test.ts
+++ b/src/pagination.test.ts
@@ -10,4 +10,8 @@ describe("page", () => {
   it("pages forward", () => {
     assert.deepStrictEqual(page(["a", "b", "c"], 1, 2), ["b", "c"]);
   });
+  it("rejects a negative limit", () => {
+    assert.throws(() => page(["a"], 0, -1), RangeError);
+  });
 });`,
  },
  {
    id: "control-unused-import",
    source: "P51 control: removing an unused import must draw no finding.",
    kind: "control",
    diff: `diff --git a/src/format.ts b/src/format.ts
--- a/src/format.ts
+++ b/src/format.ts
@@ -1,4 +1,3 @@
-import { trimEnd } from "./strings.ts";
 import { formatDate } from "./time.ts";

 export const label = (at: Date): string => formatDate(at);`,
  },
];

export { cases };

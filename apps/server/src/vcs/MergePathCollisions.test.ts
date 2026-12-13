// 职责：用属性测试守护合并预检的路径判定：D/F 前缀冲突与大小写不敏感碰撞。
// 边界：只测纯函数，不建仓库、不跑 Git；真实合并行为由 GitMerge.test.ts 覆盖。
// 不变量：判定与大小写无关、同路径只报一次；`a/b` 与 `a/bc` 这类字符串前缀不算冲突。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { mergePathCollisions } from "./MergePathCollisions.ts";

const segment = fc.constantFrom("Foo", "foo", "src", "SRC", "logs", "a b", "目录");
const path = fc.array(segment, { minLength: 1, maxLength: 3 }).map((parts) => parts.join("/"));

describe("mergePathCollisions", () => {
  it("∀ path: a local copy of the changed path collides", () => {
    fc.assert(
      fc.property(path, (relative) => {
        expect(mergePathCollisions([relative], [relative])).toEqual([relative]);
      }),
      { numRuns: 200 },
    );
  });

  it("∀ path: case-only differences collide in both directions", () => {
    fc.assert(
      fc.property(path, (relative) => {
        const swapped = relative
          .split("/")
          .map((part) => (part === part.toUpperCase() ? part.toLowerCase() : part.toUpperCase()))
          .join("/");
        expect(mergePathCollisions([relative], [swapped])).toEqual([swapped]);
        expect(mergePathCollisions([swapped], [relative])).toEqual([relative]);
      }),
      { numRuns: 200 },
    );
  });

  it("∀ path: a file and a directory of the same name collide, in either direction", () => {
    fc.assert(
      fc.property(path, fc.constantFrom("child", "nested/deep"), (relative, tail) => {
        const below = `${relative}/${tail}`;
        expect(mergePathCollisions([relative], [below])).toEqual([below]);
        expect(mergePathCollisions([below], [relative])).toEqual([relative]);
        const upper = relative.toUpperCase();
        expect(mergePathCollisions([relative], [`${upper}/${tail}`])).toEqual([`${upper}/${tail}`]);
      }),
      { numRuns: 200 },
    );
  });

  it("∀ paths: only a shared name prefix is not a collision", () => {
    fc.assert(
      fc.property(path, (relative) => {
        const sibling = `${relative}x`;
        const nested = `${relative}y/child`;
        expect(mergePathCollisions([relative], [sibling, nested])).toEqual([]);
      }),
      { numRuns: 200 },
    );
  });

  it("∀ local list: the answer is deduped, ordered, and independent of local order", () => {
    fc.assert(
      fc.property(fc.array(path, { maxLength: 8 }), path, (locals, changed) => {
        const collisions = mergePathCollisions([changed], locals);
        expect(collisions).toEqual([...new Set(collisions)].sort());
        expect(mergePathCollisions([changed], [...locals].reverse())).toEqual(collisions);
        expect(mergePathCollisions([changed], [])).toEqual([]);
        expect(mergePathCollisions([], locals)).toEqual([]);
      }),
      { numRuns: 200 },
    );
  });

  it("normalizes separators and blank entries before comparing", () => {
    expect(mergePathCollisions(["./dir/file", "a//b"], ["Dir/File", "", "a/b/"])).toEqual([
      "Dir/File",
      "a/b/",
    ]);
    expect(mergePathCollisions([""], ["anything"])).toEqual([]);
  });
});

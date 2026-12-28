// 职责：记录用户对一个文件夹“信任 / 不信任”的回答。
// 边界：信任写进机主的 Git 全局配置（与 Git 自带程序的信任是同一处），拒绝写进 folder_trust 表。
// 不变量：只有真人会话调用的 RPC（ws.ts）可以导入本模块，Agent 能触达的代码不得导入。
import { FolderTrustError } from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { TRUSTED_REPOSITORY_KEY } from "../vcs/repositoryPrograms.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makeTrustLocator } from "./FolderTrust.ts";

export class FolderTrustWrites extends Context.Service<
  FolderTrustWrites,
  {
    readonly set: (input: {
      readonly cwd: string;
      readonly trusted: boolean;
    }) => Effect.Effect<void, FolderTrustError>;
  }
>()("n9/workspace/FolderTrustWrites") {}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const vcs = yield* VcsProcess.VcsProcess;
  const locator = yield* makeTrustLocator;
  // Git fails at once when another process holds the settings file, and two clients can answer together.
  const oneAtATime = yield* Semaphore.make(1);

  const failed = (cause: { readonly message: string }) =>
    new FolderTrustError({
      detail: `Could not save the answer for this folder. ${cause.message}`,
      cause,
    });
  const editConfig = (args: ReadonlyArray<string>) =>
    vcs
      .run({
        operation: "FolderTrustWrites.set",
        command: "git",
        cwd: locator.home,
        args: ["config", "--global", ...args],
      })
      .pipe(Effect.mapError(failed));

  return FolderTrustWrites.of({
    set: Effect.fn("FolderTrustWrites.set")(function* ({ cwd, trusted }) {
      const located = yield* locator.locate(cwd);
      const separate = yield* sql`
        SELECT folder FROM folder_trust WHERE folder = ${located.checkout} AND separate_from IS NOT NULL
      `.pipe(Effect.mapError(failed));
      if (separate.length > 0) {
        // The repository's own Git settings are the main checkout's, so Git needs no answer here.
        yield* sql`
          UPDATE folder_trust SET state = ${trusted ? "trusted" : "declined"}
          WHERE folder = ${located.checkout}
        `.pipe(Effect.mapError(failed));
        return;
      }
      const covering = yield* locator.coveredBy(located);
      if (trusted) {
        if (covering === undefined)
          yield* editConfig(["--add", TRUSTED_REPOSITORY_KEY, located.folder]);
        yield* sql`DELETE FROM folder_trust WHERE folder = ${located.folder}`.pipe(
          Effect.mapError(failed),
        );
        return;
      }
      // Recorded first: it outranks an entry for a wider folder, which stays for the others in it.
      // Git reads only its own settings, so under such an entry it still runs this folder's programs.
      yield* sql`
        INSERT INTO folder_trust (folder, state, files) VALUES (${located.folder}, 'declined', NULL)
        ON CONFLICT (folder) DO UPDATE SET state = excluded.state, files = NULL
      `.pipe(Effect.mapError(failed));
      if (covering?.resolved === located.folder) {
        yield* editConfig([
          "--unset-all",
          TRUSTED_REPOSITORY_KEY,
          `^${escapeRegex(covering.value)}$`,
        ]);
      }
    }, oneAtATime.withPermit),
  });
});

export const layer = Layer.effect(FolderTrustWrites, make).pipe(Layer.provide(VcsProcess.layer));

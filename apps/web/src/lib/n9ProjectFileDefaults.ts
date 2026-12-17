import {
  PROJECT_FILE_NAME,
  type EnvironmentId,
  type ProjectReadFileResult,
  type N9ProjectFile,
} from "@n9tools/contracts";
import { parseN9ProjectFile } from "@n9tools/shared/n9ProjectFile";
import { executeAtomQuery } from "@n9tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

/** The file's contents when it exists, `null` when it is absent or unreadable. */
function projectFileContents(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  fileName: string,
  result: ProjectReadFileResult | null,
): string | null {
  const data = resolveProjectFileQueryData(environmentId, workspaceRoot, fileName, result);
  if (data === null || data.exists === false || data.truncated) return null;
  return data.contents;
}

// Matches the destination read bound used when a draft changes project or machine.
const REFRESH_WAIT_MS = 5_000;

/** The project's `n9.json`. */
export async function readN9ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<N9ProjectFile | null> {
  const query = getProjectFileQueryAtom(environmentId, workspaceRoot, PROJECT_FILE_NAME);
  // A refresh that fails, or stalls on a reconnecting host, keeps the last file read.
  const lastRead = Option.getOrNull(AsyncResult.value(appAtomRegistry.get(query)));
  const refreshWait = AbortSignal.timeout(REFRESH_WAIT_MS);
  const result = await executeAtomQuery(appAtomRegistry, query, {
    reportDefect: false,
    reportFailure: false,
    signal:
      lastRead === null ? signal : AbortSignal.any(signal ? [signal, refreshWait] : [refreshWait]),
  });
  const contents = projectFileContents(
    environmentId,
    workspaceRoot,
    PROJECT_FILE_NAME,
    result._tag === "Success" ? result.value : lastRead,
  );
  return contents === null ? null : parseN9ProjectFile(contents);
}

/** The project's settled file, or `undefined` while none has loaded or a refresh is in flight. */
export function peekN9ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): N9ProjectFile | null | undefined {
  const result = appAtomRegistry.get(
    getProjectFileQueryAtom(environmentId, workspaceRoot, PROJECT_FILE_NAME),
  );
  if (!AsyncResult.isSuccess(result) || result.waiting) return undefined;
  const contents = projectFileContents(
    environmentId,
    workspaceRoot,
    PROJECT_FILE_NAME,
    result.value,
  );
  return contents === null ? null : parseN9ProjectFile(contents);
}

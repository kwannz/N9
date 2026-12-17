import {
  PROJECT_FILE_NAME,
  type EnvironmentId,
  type N9ProjectFile,
  type N9ProjectFileScript,
} from "@n9tools/contracts";
import { parseN9ProjectFile } from "@n9tools/shared/n9ProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<N9ProjectFileScript> = [];

export interface N9ProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid";
  file: N9ProjectFile | null;
  scripts: ReadonlyArray<N9ProjectFileScript>;
  refresh: () => void;
}

export function useN9ProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): N9ProjectFileState {
  const query = useProjectFileQuery(environmentId, cwd ?? "", PROJECT_FILE_NAME, cwd !== null);
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  const refresh = query.refresh;
  if (contents === null) {
    return {
      status: query.isPending ? "loading" : "missing",
      file: null,
      scripts: NO_SCRIPTS,
      refresh,
    } as const;
  }
  const file = parseN9ProjectFile(contents);
  if (file === null) {
    return { status: "invalid", file: null, scripts: NO_SCRIPTS, refresh } as const;
  }
  return {
    status: "valid",
    file,
    scripts: file.scripts ?? NO_SCRIPTS,
    refresh,
  } as const;
}

import { N9_HOME_DIRNAME } from "@n9tools/shared/n9Home";
import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(n9Home: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(n9Home)) {
    return Option.none();
  }
  const trimmed = n9Home.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly n9Home: Option.Option<string>;
}): string {
  return Option.getOrElse(normalizeConfiguredBaseDir(input.n9Home), () =>
    input.joinPath(input.homeDirectory, N9_HOME_DIRNAME),
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly n9Home: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.n9Home));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}

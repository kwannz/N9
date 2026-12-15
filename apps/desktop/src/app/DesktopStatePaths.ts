import { LEGACY_HOME_DIRNAME, N9_HOME_DIRNAME, pickN9Home } from "@n9tools/shared/n9Home";
import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(t4Home: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(t4Home)) {
    return Option.none();
  }
  const trimmed = t4Home.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly t4Home: Option.Option<string>;
  readonly pathExists?: (path: string) => boolean;
}): string {
  return Option.getOrElse(normalizeConfiguredBaseDir(input.t4Home), () => {
    const n9Home = input.joinPath(input.homeDirectory, N9_HOME_DIRNAME);
    const legacyHome = input.joinPath(input.homeDirectory, LEGACY_HOME_DIRNAME);
    const exists = input.pathExists ?? (() => false);
    return pickN9Home({
      n9Home,
      legacyHome,
      n9Exists: exists(n9Home),
      legacyExists: exists(legacyHome),
    });
  });
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly t4Home: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.t4Home));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}

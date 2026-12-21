import { compareSemverVersions, parseSemver } from "@n9tools/shared/semver";

// A non-semver installed version counts any other release as an update.
const isNewer = (candidate: string, current: string) =>
  parseSemver(candidate) && parseSemver(current)
    ? compareSemverVersions(candidate, current) > 0
    : candidate !== current;

/**
 * Picks the release a managed installation's `start` downloads. A fresh install
 * gets N9's pinned release; an existing one moves to the newest known
 * release above it. Null means nothing newer is known, so `start` re-checks the
 * installed runtime instead of downgrading it.
 */
export function selectManagedRelease<Release extends { readonly version: string }>(
  installedVersion: string | null,
  pinned: Release | null,
  upstream: Release | null,
): Release | null {
  if (installedVersion === null) return pinned;
  let selected: Release | null = null;
  for (const candidate of [pinned, upstream]) {
    if (candidate && isNewer(candidate.version, selected?.version ?? installedVersion)) {
      selected = candidate;
    }
  }
  return selected;
}

/** Whether `tar -tzf` and `tar -tvzf` output lists links, devices, or paths outside the archive. */
export function hasUnsafeTarEntries(names: string, details: string): boolean {
  const entries = names.trim().split(/\r?\n/u);
  const types = details.trim().split(/\r?\n/u);
  return (
    entries.length > 10000 ||
    entries.length !== types.length ||
    types.some((line) => !["-", "d"].includes(line[0] ?? "")) ||
    entries.some((entry) => {
      const parts = entry.replace(/\/$/u, "").split("/");
      return (
        !entry ||
        entry.includes("\\") ||
        entry.startsWith("/") ||
        parts.some((part) => part === ".." || part === "." || part === "" || part.includes(":"))
      );
    })
  );
}

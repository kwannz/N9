import type { PullRequestChangeBreakdown } from "@n9tools/contracts";
import { summarizeChangedFiles } from "@n9tools/shared/changedFileKind";
import type { ProviderFileStats } from "@n9tools/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}

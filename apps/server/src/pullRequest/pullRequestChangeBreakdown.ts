import type { PullRequestChangeBreakdown } from "@t4tools/contracts";
import { summarizeChangedFiles } from "@t4tools/shared/changedFileKind";
import type { ProviderFileStats } from "@t4tools/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}

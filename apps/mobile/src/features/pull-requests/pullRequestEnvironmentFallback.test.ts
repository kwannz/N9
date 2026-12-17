import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentProject } from "@n9tools/client-runtime/state/models";
import type { EnvironmentConnectionPhase } from "@n9tools/client-runtime/connection";
import { EnvironmentId } from "@n9tools/contracts";
import { pullRequestFallbackEnvironment } from "./pullRequestEnvironmentFallback";

const project = (environmentId: string, id: string, canonicalKey: string) =>
  ({
    environmentId,
    id,
    repositoryIdentity: { canonicalKey },
  }) as unknown as EnvironmentProject;

const projects = [
  project("laptop", "n9", "github.com/pingdotgg/n9code"),
  project("desktop", "other", "github.com/pingdotgg/other"),
  project("server", "n9-copy", "github.com/pingdotgg/n9code"),
];
const target = {
  environmentId: "laptop",
  projectId: "n9",
  repository: "pingdotgg/n9code",
  host: "github.com",
};
const environment = (
  environmentId: string,
  connectionState: EnvironmentConnectionPhase = "connected",
  isEnabled = true,
) => ({ environmentId: EnvironmentId.make(environmentId), connectionState, isEnabled });

describe("pullRequestFallbackEnvironment", () => {
  it("moves to a connected copy of the repository when the original is down", () => {
    expect(
      pullRequestFallbackEnvironment(target, projects, [
        environment("desktop"),
        environment("server"),
      ]),
    ).toEqual({ environmentId: "server", projectId: "n9-copy" });
  });

  it("stays put while the original is connected or nothing else holds the repository", () => {
    expect(
      pullRequestFallbackEnvironment(target, projects, [
        environment("laptop"),
        environment("server"),
      ]),
    ).toBe(null);
    expect(pullRequestFallbackEnvironment(target, projects, [environment("desktop")])).toBe(null);
  });
});

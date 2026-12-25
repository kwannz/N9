import type { EnvironmentId } from "@n9tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "~/components/ui/toast";

import { createScratchProjectActions } from "./useScratchProject";

const local = "local" as EnvironmentId;
const remote = "remote" as EnvironmentId;
const other = "other" as EnvironmentId;

function scratchEnvironment(environmentId: EnvironmentId, scratchWorkspaceRoot: string | null) {
  return {
    environmentId,
    label: `${environmentId} machine`,
    connection: { phase: scratchWorkspaceRoot === null ? "offline" : "connected" },
    serverConfig: { scratchWorkspaceRoot },
  } as never;
}

function actions(
  primary: EnvironmentId | null,
  localRoot: string | null,
  remoteRoot: string | null = "/remote/scratch",
) {
  const environments = [
    scratchEnvironment(local, localRoot),
    scratchEnvironment(remote, remoteRoot),
    scratchEnvironment(other, "/other/scratch"),
  ];
  return createScratchProjectActions({
    environments: () => environments,
    primaryEnvironmentId: () => primary,
    registry: AtomRegistry.make(),
    handleNewThread: async () => null,
  });
}

describe("scratchEnvironmentId", () => {
  it("stays on the environment on screen, and picks the primary only without one", () => {
    expect(actions(local, "/local/scratch").scratchEnvironmentId(remote)).toBe(remote);
    expect(actions(local, "/local/scratch", null).scratchEnvironmentId(remote)).toBe(remote);
    expect(actions(local, "/local/scratch").scratchEnvironmentId(null)).toBe(local);
  });

  it("names the unreachable machine instead of starting elsewhere", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    const { openScratchProject } = actions(local, "/local/scratch", null);
    expect(await openScratchProject(remote)).toBeNull();
    expect(add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "error",
        description: "remote machine is not connected. Reconnect it or choose another machine.",
      }),
    );
    add.mockClear();
    expect(await openScratchProject("removed" as EnvironmentId)).toBeNull();
    expect(add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "error",
        description: expect.stringContaining("no connection to that machine"),
      }),
    );
    add.mockRestore();
  });
});

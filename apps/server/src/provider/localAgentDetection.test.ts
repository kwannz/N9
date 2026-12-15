import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProviderDriverKind } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import { detectLocalAgents } from "./localAgentDetection.ts";

it.layer(NodeServices.layer)("detectLocalAgents", (it) => {
  it.effect("reports commands on PATH, omits absent ones and drivers the policy blocks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: "t4-local-agents-" });
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t4-local-agents-home-" });
      // `agy` sits only in a vendor install folder, which drivers search even when PATH omits it.
      yield* fs.makeDirectory(path.join(home, ".local", "bin"), { recursive: true });
      yield* fs.writeFileString(path.join(home, ".local", "bin", "agy"), "#!/bin/sh\n");
      yield* fs.chmod(path.join(home, ".local", "bin", "agy"), 0o755);
      for (const command of ["claude", "gemini"]) {
        yield* fs.writeFileString(path.join(bin, command), "#!/bin/sh\n");
        yield* fs.chmod(path.join(bin, command), 0o755);
      }
      const env = { PATH: bin };
      const detect = (policy: Parameters<typeof detectLocalAgents>[0]) =>
        detectLocalAgents(policy, env).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );

      expect((yield* detect(undefined)).agents).toEqual([
        { command: "claude", path: path.join(bin, "claude") },
        { command: "agy", path: path.join(home, ".local", "bin", "agy") },
        { command: "gemini", path: path.join(bin, "gemini") },
      ]);
      const onlyClaude = yield* detect({
        organization: "Acme",
        lockedSettings: [],
        limits: { providers: { allowedDrivers: [ProviderDriverKind.make("claudeAgent")] } },
      });
      expect(onlyClaude.agents.map((agent) => agent.command)).toEqual(["claude"]);
    }),
  );
});

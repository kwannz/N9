import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@n9tools/contracts";
import { createModelCapabilities } from "@n9tools/shared/model";
import { assert, it } from "@effect/vitest";
import * as fc from "fast-check";

import { hydrateCachedProvider, orderProviderSnapshots } from "./providerStatusCache.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const makeProvider = (
  provider: ProviderDriverKind,
  overrides?: Partial<ServerProvider>,
): ServerProvider => ({
  instanceId: defaultInstanceIdForDriver(provider),
  driver: provider,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-11T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

it.layer(NodeServices.layer)("providerStatusCache", (it) => {
  it("hydrates cached provider status while preserving current settings-derived models", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "gpt-5-mini",
          name: "GPT-5 Mini",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Cached message",
      skills: [
        {
          name: "github:gh-fix-ci",
          path: "/tmp/skills/gh-fix-ci/SKILL.md",
          enabled: true,
          displayName: "CI Debug",
        },
      ],
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Pending refresh",
    });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      {
        ...fallbackCodex,
        models: [
          ...fallbackCodex.models,
          {
            slug: "gpt-5-mini",
            name: "GPT-5 Mini",
            isCustom: false,
            capabilities: emptyCapabilities,
          },
        ],
        installed: cachedCodex.installed,
        version: cachedCodex.version,
        status: cachedCodex.status,
        auth: cachedCodex.auth,
        checkedAt: cachedCodex.checkedAt,
        slashCommands: cachedCodex.slashCommands,
        skills: cachedCodex.skills,
        message: cachedCodex.message,
      },
    );
  });
});

// Clients default new threads to the first healthy group in this order.
it("orders Claude Code instances first and Codex second for any provider set", () => {
  const drivers = ["claudeAgent", "codex", "cursor", "opencode", "kiro", "acpRegistry"] as const;
  fc.assert(
    fc.property(
      fc.array(fc.record({ driver: fc.constantFrom(...drivers), id: fc.nat() }), {
        maxLength: 10,
      }),
      (input) => {
        const ordered = orderProviderSnapshots(
          input.map(({ driver, id }) =>
            makeProvider(ProviderDriverKind.make(driver), {
              instanceId: ProviderInstanceId.make(`${driver}-${id}`),
            }),
          ),
        ).map((provider) => provider.driver);
        const rank = (driver: string) =>
          driver === "claudeAgent" ? 0 : driver === "codex" ? 1 : 2;
        assert.deepStrictEqual(
          ordered.map(rank),
          ordered.map(rank).toSorted((left, right) => left - right),
        );
      },
    ),
  );
});

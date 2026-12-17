import {
  isBerserkInstanceId,
  isNoexpInstanceId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@n9tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { groupWelcomeAgents } from "./welcomePage.logic";

function provider(name: string, overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(name.toLowerCase()),
    driver: ProviderDriverKind.make(name.toLowerCase()),
    displayName: name,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-08-23T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const nameOf = (entry: ServerProvider) => entry.displayName ?? entry.driver;
const names = (entries: ReadonlyArray<ServerProvider>) => entries.map(nameOf);
const allowAll = () => true;

describe("groupWelcomeAgents", () => {
  it("lists agents on the computer by state, then name, and everything else by name", () => {
    const groups = groupWelcomeAgents(
      [
        provider("Zeta", { auth: { status: "unauthenticated" }, status: "error" }),
        provider("Kiro"),
        provider("Pi", { enabled: false, status: "disabled" }),
        provider("Grok", { installed: false, status: "error", auth: { status: "unknown" } }),
        provider("Claude"),
        provider("Cursor", { installed: false, status: "warning", auth: { status: "unknown" } }),
        // Dev servers always have this one ready; it must not count as a set-up agent.
        { ...provider("Replay"), instanceId: ProviderInstanceId.make("devReplay") },
      ],
      undefined,
      nameOf,
      allowAll,
    );

    expect(names(groups.found)).toEqual(["Claude", "Kiro", "Zeta"]);
    // Cursor is still being checked; it stays listed instead of disappearing.
    expect(names(groups.available)).toEqual(["Cursor", "Grok", "Pi", "Replay"]);
    expect(groups.checking).toBe(true);
    expect(groups.readyCount).toBe(2);
  });

  it("puts Claude Code, Codex, and Antigravity first in that order, whatever their state", () => {
    const named = (name: string, driver: string, overrides: Partial<ServerProvider> = {}) =>
      provider(name, { driver: ProviderDriverKind.make(driver), ...overrides });
    const groups = groupWelcomeAgents(
      [
        named("Antigravity", "antigravity", { enabled: false, status: "disabled" }),
        // A second Codex account is listed like any other agent; the default instance leads.
        named("Codex_Work", "codex"),
        named("Codex", "codex", {
          instanceId: ProviderInstanceId.make("codex"),
          installed: false,
          status: "error",
          auth: { status: "unknown" },
        }),
        named("Claude", "claudeAgent", { instanceId: ProviderInstanceId.make("claudeAgent") }),
        provider("Pi"),
      ],
      undefined,
      nameOf,
      allowAll,
    );

    expect(names(groups.firstClass)).toEqual(["Claude", "Codex", "Antigravity"]);
    expect(names(groups.found)).toEqual(["Codex_Work", "Pi"]);
    expect(groups.readyCount).toBe(3);
  });

  it("lists NOEXP instances in their own group, never as first-class or local agents", () => {
    const named = (id: string, driver: string, overrides: Partial<ServerProvider> = {}) =>
      provider(id, {
        instanceId: ProviderInstanceId.make(id),
        driver: ProviderDriverKind.make(driver),
        ...overrides,
      });
    const groups = groupWelcomeAgents(
      [
        // Without a default Claude instance, a NOEXP one must not stand in for it.
        named("noexp-claude-7", "claudeAgent"),
        named("codex", "codex"),
        named("noexp-codex-7", "codex", { enabled: false, status: "disabled" }),
      ],
      undefined,
      nameOf,
      allowAll,
    );

    expect(groups.noexp.map((entry) => entry.instanceId)).toEqual(["noexp-claude-7"]);
    expect(groups.firstClass.map((entry) => entry.instanceId)).toEqual(["codex"]);
    expect([...groups.found, ...groups.available]).toEqual([]);
    expect(groups.readyCount).toBe(2);
  });

  it("∀ provider lists: NOEXP and BerserkAPI instances leave every other group exactly as without them", () => {
    const entry = fc
      .record({
        gateway: fc.constantFrom("local", "noexp", "berserk"),
        driver: fc.constantFrom("claudeAgent", "codex", "antigravity", "t4Harness", "pi"),
        suffix: fc.nat({ max: 5 }),
        state: fc.constantFrom("ready", "disabled", "signIn", "install", "checking"),
      })
      .map(({ gateway, driver, suffix, state }) => {
        const id =
          gateway !== "local"
            ? `${gateway}-${driver}-${suffix}`
            : suffix === 0
              ? driver
              : `${driver}-${suffix}`;
        const overrides: Partial<ServerProvider> =
          state === "disabled"
            ? { enabled: false, status: "disabled" }
            : state === "signIn"
              ? { auth: { status: "unauthenticated" }, status: "error" }
              : state === "install"
                ? { installed: false, status: "error", auth: { status: "unknown" } }
                : state === "checking"
                  ? { installed: false, status: "warning", auth: { status: "unknown" } }
                  : {};
        return provider(id, {
          instanceId: ProviderInstanceId.make(id),
          driver: ProviderDriverKind.make(driver),
          ...overrides,
        });
      });
    fc.assert(
      fc.property(
        fc.uniqueArray(entry, { selector: (item) => item.instanceId, maxLength: 12 }),
        (providers) => {
          const local = providers.filter(
            (item) => !isNoexpInstanceId(item.instanceId) && !isBerserkInstanceId(item.instanceId),
          );
          const noexpInput = providers.filter((item) => isNoexpInstanceId(item.instanceId));
          const berserkInput = providers.filter((item) => isBerserkInstanceId(item.instanceId));
          const all = groupWelcomeAgents(providers, undefined, nameOf, allowAll);
          const base = groupWelcomeAgents(local, undefined, nameOf, allowAll);

          expect(all.firstClass).toEqual(base.firstClass);
          expect(all.found).toEqual(base.found);
          expect(all.available).toEqual(base.available);
          expect(all.noexp).toEqual(noexpInput.filter((item) => item.enabled));
          expect(all.berserk).toEqual(berserkInput.filter((item) => item.enabled));
          expect(all.readyCount).toBe(
            base.readyCount +
              [...noexpInput, ...berserkInput].filter(
                (item) => item.enabled && item.status === "ready",
              ).length,
          );
        },
      ),
    );
  });
});

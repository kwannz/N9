// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小 query/command 替身隔离 WebSocket 运行时，验证 bots.create 载荷与门控。
import { EnvironmentId, ProviderInstanceId } from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  templates: [] as ReadonlyArray<unknown>,
  versions: [] as ReadonlyArray<{ readonly version: number }>,
  calls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
}));

vi.mock(
  import("../../state/query"),
  () =>
    ({
      useEnvironmentQuery: (atom: { readonly kind?: string } | null) => {
        if (atom === null) {
          return { data: null, error: null, isPending: false, refresh: () => {} };
        }
        return {
          data:
            atom.kind === "template-list"
              ? { templates: state.templates }
              : { versions: state.versions },
          error: null,
          isPending: false,
          refresh: () => {},
        };
      },
    }) as never,
);

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      botEnvironment: {
        create: { __key: "createBot", permissionAtom: () => Atom.make(true) },
      },
      botTemplateEnvironment: {
        list: (input: unknown) => ({ kind: "template-list", input }),
        listVersions: (input: unknown) => ({ kind: "template-versions", input }),
      },
    }) as never,
);

vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand:
        () => (value: { readonly environmentId: string; readonly input: unknown }) => {
          state.calls.push(value);
          return Promise.resolve(
            AsyncResult.success({
              botId: "bot:created",
              name: "Scout",
              status: "active",
              templateId: "tpl:1",
              pinnedVersion: 1,
              baseline: {
                persona: "Engineer",
                defaultModel: { instanceId: "n9", model: "m1" },
                runtimeModeLimit: "approval-required",
                allowMcp: true,
                skills: [],
                seedNotes: [],
              },
              standaloneThreadId: null,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            }),
          );
        },
    }) as never,
);

import "~/index.css";
import { render } from "../../../test/render";
import { BotCreateDialog } from "./BotCreateDialog";

const environmentId = EnvironmentId.make("env");

describe("BotCreateDialog", () => {
  it("creates an instantiated Bot from the chosen template version", async () => {
    state.templates = [
      {
        templateId: "tpl:1",
        name: "Builder",
        status: "active",
        headVersion: 1,
        spec: {
          persona: "Engineer",
          defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "m1" },
          runtimeModeLimit: "approval-required",
          allowMcp: true,
          skills: [],
          seedNotes: [],
        },
        source: { kind: "manual" },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
      },
    ];
    state.versions = [{ version: 1 }];
    state.calls = [];
    const onCreated = vi.fn();
    await using _screen = await render(
      <BotCreateDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={onCreated}
      />,
    );
    await userEvent.click(page.getByRole("combobox", { name: "Template" }));
    await userEvent.click(page.getByRole("option", { name: "Builder" }));
    const nameInput = page.getByRole("textbox", { name: "Name" });
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "Scout");
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toEqual({
      environmentId,
      input: {
        templateId: "tpl:1",
        pinnedVersion: 1,
        name: "Scout",
      },
    });
    expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ botId: expect.stringMatching(/^bot:/u) }),
    );
  });
});

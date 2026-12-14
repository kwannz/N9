import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { ProviderEnvironmentSection } from "./ProviderInstanceCard";

const savedSecret = {
  name: "FAKE_API_KEY",
  value: "",
  sensitive: true,
  valueRedacted: true,
} as const;

describe("ProviderEnvironmentSection saved secrets", () => {
  it("requires a replacement before renaming or unlocking a stored secret", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[savedSecret]} onChange={onChange} />,
    );
    const name = screen.getByRole("textbox", { name: "Environment variable name 1" });
    const value = screen.getByLabelText("Environment variable value 1");
    const lock = screen.getByRole("button", {
      name: "Mark environment variable FAKE_API_KEY as sensitive",
    });

    await expect.element(name).toBeDisabled();
    await expect.element(lock).toBeDisabled();
    await userEvent.fill(value, "unused-draft");
    await userEvent.clear(value);
    await userEvent.tab();
    expect(onChange).not.toHaveBeenCalled();
    await expect.element(name).toBeDisabled();
    await expect.element(lock).toBeDisabled();

    await userEvent.fill(value, "fake-replacement");
    await userEvent.tab();
    expect(onChange).toHaveBeenLastCalledWith([
      { ...savedSecret, value: "fake-replacement", valueRedacted: false },
    ]);
    await expect.element(name).toBeEnabled();
    await expect.element(lock).toBeEnabled();
    await userEvent.fill(name, "RENAMED_KEY");
    await userEvent.tab();
    await userEvent.click(
      screen.getByRole("button", { name: "Mark environment variable RENAMED_KEY as sensitive" }),
    );
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "RENAMED_KEY", value: "fake-replacement", sensitive: false, valueRedacted: false },
    ]);
    await userEvent.click(
      screen.getByRole("button", { name: "Remove environment variable RENAMED_KEY" }),
    );
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});

describe("ProviderEnvironmentSection external settings writes", () => {
  it("does not duplicate a redacted published row on the sibling reseed", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[]} onChange={onChange} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Environment variable name 1" }),
      "STORE_ME",
    );
    await userEvent.fill(screen.getByLabelText("Environment variable value 1"), "fake-secret");
    await userEvent.tab();
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "STORE_ME", value: "fake-secret", sensitive: true, valueRedacted: false },
    ]);

    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.type(
      screen.getByRole("textbox", { name: "Environment variable name 2" }),
      "UNPUBLISHED_ONE",
    );

    // The stored secret comes back redacted, so the rows reseed without matching the echo.
    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[{ name: "STORE_ME", value: "", sensitive: true, valueRedacted: true }]}
        onChange={onChange}
      />,
    );

    await expect
      .element(screen.getByRole("textbox", { name: "Environment variable name 1" }))
      .toHaveValue("STORE_ME");
    await expect
      .element(screen.getByRole("textbox", { name: "Environment variable name 2" }))
      .toHaveValue("UNPUBLISHED_ONE");
  });

  it("keeps a half-typed value in its row when a variable above it is removed elsewhere", async () => {
    const onChange = vi.fn();
    const environment = [
      { name: "ALPHA", value: "1", sensitive: false },
      { name: "BETA", value: "2", sensitive: false },
      { name: "GAMMA", value: "3", sensitive: false },
    ];
    await using screen = await render(
      <ProviderEnvironmentSection environment={environment} onChange={onChange} />,
    );

    await userEvent.type(screen.getByLabelText("Environment variable value 2"), "X");
    await screen.rerender(
      <ProviderEnvironmentSection environment={environment.slice(1)} onChange={onChange} />,
    );

    const beta = screen.getByLabelText("Environment variable value 1");
    await expect.element(beta).toHaveValue("2X");
    await expect.element(beta).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "BETA", value: "2X", sensitive: false, valueRedacted: false },
      { name: "GAMMA", value: "3", sensitive: false },
    ]);
  });

  it("does not hand a half-typed value to a variable another tab renamed to its old name", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection
        environment={[
          { name: "ALPHA", value: "1", sensitive: false },
          { name: "BETA", value: "2", sensitive: false },
        ]}
        onChange={onChange}
      />,
    );

    await userEvent.fill(
      screen.getByRole("textbox", { name: "Environment variable name 1" }),
      "GAMMA",
    );
    await userEvent.tab();
    await userEvent.type(screen.getByLabelText("Environment variable value 1"), "X");
    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[
          { name: "GAMMA", value: "1", sensitive: false },
          { name: "ALPHA", value: "2", sensitive: false },
        ]}
        onChange={onChange}
      />,
    );

    await expect.element(screen.getByLabelText("Environment variable value 1")).toHaveValue("1X");
    await expect.element(screen.getByLabelText("Environment variable value 2")).toHaveValue("2");
  });

  it("keeps a half-typed value on its own duplicate when another tab edits the first", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderEnvironmentSection
        environment={[
          { name: "DUP", value: "1", sensitive: false },
          { name: "DUP", value: "2", sensitive: false },
        ]}
        onChange={onChange}
      />,
    );

    await userEvent.type(screen.getByLabelText("Environment variable value 2"), "X");
    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[
          { name: "DUP", value: "2", sensitive: false },
          { name: "DUP", value: "2", sensitive: false },
        ]}
        onChange={onChange}
      />,
    );

    await userEvent.keyboard("{Enter}");
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "DUP", value: "2", sensitive: false },
      { name: "DUP", value: "2X", sensitive: false, valueRedacted: false },
    ]);
  });
});

describe("ProviderInstanceCard progressive disclosure and local rollback", () => {
  it("folds low-frequency sections and shows a local pending and rollback notice", async () => {
    const { ProviderInstanceCard } = await import("./ProviderInstanceCard");
    const { RegistryContext } = await import("@effect/atom-react");
    const { appAtomRegistry } = await import("../../rpc/atomRegistry");
    const { ProviderDriverKind, ProviderInstanceId } = await import("@t4tools/contracts");
    const { providerClients } = await import("./providerDriverMeta");
    let resolveUpdate!: (value: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      resolveUpdate = resolve;
    });
    const onUpdate = vi.fn(() => pending);
    const driver = ProviderDriverKind.make("codex");
    const props = {
      instanceId: ProviderInstanceId.make("codex_work"),
      instance: { driver, enabled: true, displayName: "Work" },
      driverOption: providerClients.get(driver),
      liveProvider: undefined,
      mode: "editor" as const,
      onUpdate,
      hiddenModels: [],
      favoriteModels: [],
      modelOrder: [],
      onHiddenModelsChange: () => {},
      onFavoriteModelsChange: () => {},
      onToggleFavorite: () => {},
      onModelOrderChange: () => {},
    };
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ProviderInstanceCard {...props} />
      </RegistryContext.Provider>,
      { router: false },
    );
    for (const title of ["Runtime", "Environment", "Models"]) {
      const trigger = screen.getByRole("button", { name: new RegExp(`^${title}`) });
      await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    }
    await screen.getByRole("button", { name: /^Environment/ }).click();
    await expect
      .element(screen.getByRole("button", { name: /^Environment/ }))
      .toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByRole("button", { name: "Add variable" })).toBeVisible();

    const input = screen.container.querySelector<HTMLInputElement>(
      "#provider-instance-codex_work-display-name",
    )!;
    await userEvent.fill(input, "Renamed");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(
        page.elementLocator(
          screen.container.querySelector<HTMLElement>('[data-provider-instance-saving="true"]')!,
        ),
      )
      .toBeVisible();
    await act(async () => {
      resolveUpdate(false);
      await pending;
    });
    await expect.element(screen.getByText("Changes were not saved")).toBeVisible();
    await expect
      .element(screen.getByText("The previous settings are still active. Try again."))
      .toBeVisible();
  });
});

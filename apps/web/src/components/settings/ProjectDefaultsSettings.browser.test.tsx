// oxlint-disable n9code/no-mock-soup-in-tests -- 验证默认模型设置真实 SettingsRow 与页面布局的默认模型设置锚点。
import { DEFAULT_SERVER_SETTINGS } from "@n9tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@n9tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";

vi.mock(
  import("./settingsSearch"),
  () =>
    ({
      useSearchableSetting: () => (id: string) => ({ id }),
    }) as never,
);
vi.mock(
  import("./SettingsScopeContext"),
  () =>
    ({
      useSettingsScope: () => ({
        scope: { kind: "environment" },
        target: null,
        targets: [],
        connectedEnvironments: [],
      }),
      useOptionalSettingsScope: () => null,
    }) as never,
);
vi.mock(
  import("./useScopedSettings"),
  () =>
    ({
      useScopedSettings: () => DEFAULT_SERVER_SETTINGS,
      useScopedSettingsMixed: () => false,
      useScopedSettingSource: () => "environment",
      useUpdateScopedSettings: () => () => {},
      useClearScopedSettings: () => () => {},
      useClearProjectOverrides: () => () => {},
    }) as never,
);
vi.mock(
  import("./useScopedModelAvailability"),
  () =>
    ({
      useScopedModelDisabledReason: () => () => undefined,
    }) as never,
);
vi.mock(
  import("../../hooks/useSettings"),
  () =>
    ({
      useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
      usePrimarySettingsAvailable: () => true,
    }) as never,
);
vi.mock(
  import("../../state/environments"),
  () =>
    ({
      useEnvironments: () => ({ environments: [] }),
      useEnvironmentProviders: () => new Map(),
      usePrimaryEnvironmentId: () => null,
      usePrimaryEnvironment: () => null,
    }) as never,
);
vi.mock(
  import("../chat/ProviderModelPicker"),
  () =>
    ({
      ProviderModelPicker: () => <div data-testid="provider-model-picker" />,
    }) as never,
);
vi.mock(import("../chat/TraitsPicker"), () => ({ TraitsPicker: () => null }) as never);
vi.mock(
  import("../../state/session"),
  () =>
    ({
      useEnvironmentScope: () => true,
      useEnvironmentsWithScope: () => new Set(),
      readEnvironmentScope: () => true,
    }) as never,
);
vi.mock(
  import("../../state/entities"),
  () =>
    ({
      useServerConfigs: () => new Map(),
    }) as never,
);
vi.mock(
  import("../../state/server"),
  () =>
    ({
      EMPTY_SERVER_PROVIDERS: [],
      serverEnvironment: {},
    }) as never,
);
vi.mock(
  import("./SettingsScopeSentence"),
  () =>
    ({
      SettingsScopeSentence: () => null,
    }) as never,
);
vi.mock(
  import("./LabsSettingsPanel"),
  () =>
    ({
      ProcessModelRow: () => null,
    }) as never,
);

import "~/index.css";
import { render } from "../../../test/render";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { SettingsPageContainer } from "./settingsLayout";

it("renders the default model setting control anchored at default-model", async () => {
  await using screen = await render(<ProjectDefaultsSettings category="general" />);
  const row = screen.container.querySelector("#default-model");
  expect(row).not.toBeNull();
  expect(row?.getAttribute("data-slot")).toBe("settings-row");
  expect(row?.textContent).toContain("Model");
  expect(row?.textContent).toContain("No providers available");
});

it("focuses the real settings row from the default-model hash", async () => {
  await using screen = await render(
    <SettingsPageContainer>
      <ProjectDefaultsSettings category="general" />
    </SettingsPageContainer>,
    { router: "/settings/threads#default-model" },
  );
  const row = screen.container.querySelector("#default-model");
  expect(row).not.toBeNull();
  expect(row?.getAttribute("data-slot")).toBe("settings-row");
  expect(row?.closest("section")).not.toBeNull();
  await expect.poll(() => document.activeElement).toBe(row);
});

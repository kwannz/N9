// oxlint-disable n9code/no-mock-soup-in-tests -- 验证默认模型设置控件锚点；以最小设置作用域与行组件替身隔离重型面板。
import { DEFAULT_SERVER_SETTINGS } from "@n9tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@n9tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";

vi.mock(
  import("./settingsLayout"),
  () =>
    ({
      SettingsSection: ({
        id,
        title,
        children,
      }: {
        readonly id?: string;
        readonly title: string;
        readonly children?: unknown;
      }) => (
        <section id={id}>
          <h2>{title}</h2>
          {children as never}
        </section>
      ),
      SettingsRow: ({
        id,
        title,
        control,
      }: {
        readonly id?: string;
        readonly title: string;
        readonly control?: unknown;
      }) => (
        <div id={id} data-testid={id === undefined ? undefined : `setting-${id}`}>
          <span>{title}</span>
          {control as never}
        </div>
      ),
      SettingResetButton: () => null,
      SETTINGS_PICKER_TRIGGER_CLASSNAME: "",
    }) as never,
);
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
    }) as never,
);
vi.mock(
  import("../../state/environments"),
  () =>
    ({
      useEnvironments: () => ({ environments: [] }),
      useEnvironmentProviders: () => new Map(),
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
  import("./LabsSettingsPanel"),
  () =>
    ({
      ProcessModelRow: () => null,
    }) as never,
);

import "~/index.css";
import { render } from "../../../test/render";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";

it("renders the default model setting control anchored at default-model", async () => {
  await using screen = await render(<ProjectDefaultsSettings category="general" />);
  const row = screen.container.querySelector("#default-model");
  expect(row).not.toBeNull();
  expect(row?.textContent).toContain("Model");
  expect(row?.textContent).toContain("No providers available");
});

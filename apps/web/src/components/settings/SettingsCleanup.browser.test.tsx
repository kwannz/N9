import { DEFAULT_CLIENT_SETTINGS } from "@n9tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { persistClientSettingsPatch } from "../../hooks/useSettings";
import { BrowserSettingsPanel } from "./IntegrationsSettings";
import { LabsSettingsPanel } from "./LabsSettingsPanel";
import { ProjectsSettings } from "./ProjectsSettings";
import { GeneralSettingsPanel, MaintenanceSettingsPanel } from "./SettingsPanels";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { ShareUsageDataSettingsRow } from "./ShareUsageDataSettingsRow";

const noop = () => undefined;

async function resetClientSettings(
  overrides: Parameters<typeof persistClientSettingsPatch>[0] = {},
) {
  localStorage.removeItem("n9code:rooms-labs-enabled");
  await persistClientSettingsPatch({
    sidebarGroupByProject: DEFAULT_CLIENT_SETTINGS.sidebarGroupByProject,
    sidebarWorkingShelfEnabled: DEFAULT_CLIENT_SETTINGS.sidebarWorkingShelfEnabled,
    ...overrides,
  });
}

describe("settings cleanup UI regressions", () => {
  it("B2 & D5: disables Working section when Group by project is on, and moves Rooms from Labs to General > Sidebar", async () => {
    await resetClientSettings({ sidebarGroupByProject: true });
    await using generalOn = await render(
      <SettingsScopeProvider search={{}} onChange={noop} deviceOnly>
        <GeneralSettingsPanel />
      </SettingsScopeProvider>,
    );
    await expect
      .element(page.getByRole("switch", { name: "Working section" }))
      .toHaveAttribute("aria-disabled", "true");
    await expect.element(page.getByText("Unavailable while Group by project is on.")).toBeVisible();
    await expect.element(page.getByRole("switch", { name: "Rooms" })).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Show the Rooms entry in the sidebar to gather multiple agent threads on one shared timeline. Saved on this device.",
        ),
      )
      .toBeVisible();
    await generalOn[Symbol.asyncDispose]();

    await resetClientSettings({ sidebarGroupByProject: false });
    await using generalOff = await render(
      <SettingsScopeProvider search={{}} onChange={noop} deviceOnly>
        <GeneralSettingsPanel />
      </SettingsScopeProvider>,
    );
    await expect.element(page.getByRole("switch", { name: "Working section" })).toBeEnabled();
    await expect
      .element(page.getByText("Unavailable while Group by project is on."))
      .not.toBeInTheDocument();
    await generalOff[Symbol.asyncDispose]();

    await using _labs = await render(
      <SettingsScopeProvider search={{}} onChange={noop}>
        <LabsSettingsPanel />
      </SettingsScopeProvider>,
    );
    await expect.element(page.getByRole("switch", { name: "Rooms" })).not.toBeInTheDocument();
  });

  it("D1, D6, M8: hides Share usage data without telemetry capability, omits Install agents on first run, and renders Environment defaults reset", async () => {
    await using telemetryScreen = await render(
      <SettingsScopeProvider search={{}} onChange={noop}>
        <ShareUsageDataSettingsRow />
      </SettingsScopeProvider>,
    );
    await expect
      .element(page.getByRole("switch", { name: "Share usage data" }))
      .not.toBeInTheDocument();
    await telemetryScreen[Symbol.asyncDispose]();

    await using _maintenanceScreen = await render(
      <SettingsScopeProvider search={{}} onChange={noop}>
        <MaintenanceSettingsPanel />
      </SettingsScopeProvider>,
    );
    await expect.element(page.getByText("Install agents on first run")).not.toBeInTheDocument();
    await expect.element(page.getByRole("heading", { name: "Environment defaults" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Reset defaults" })).toBeDisabled();
  });

  it("F3: collapses desktop-only browser settings on web while keeping Agent browser access and Search engine visible", async () => {
    await using _screen = await render(
      <SettingsScopeProvider search={{}} onChange={noop}>
        <BrowserSettingsPanel />
      </SettingsScopeProvider>,
    );
    await expect.element(page.getByRole("switch", { name: "Agent browser access" })).toBeVisible();
    await expect.element(page.getByRole("combobox", { name: "Search engine" })).toBeVisible();

    const foldTrigger = page.getByRole("button", { name: /Desktop browser settings/ });
    await expect.element(foldTrigger).toBeVisible();
    await expect.element(foldTrigger).toHaveAttribute("aria-expanded", "false");

    await userEvent.click(foldTrigger);
    await expect.element(foldTrigger).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("Browser profiles")).toBeVisible();
    await expect.element(page.getByText("Browser recording frame rate")).toBeVisible();
  });

  it("P2-1: web search jump to #browser-profiles and #browser-default-profile auto-expands the F3 fold", async () => {
    for (const hash of ["browser-profiles", "browser-default-profile"]) {
      await using screen = await render(
        <SettingsScopeProvider search={{}} onChange={noop}>
          <BrowserSettingsPanel />
        </SettingsScopeProvider>,
        { router: `/settings/browser#${hash}` },
      );
      const foldTrigger = page.getByRole("button", { name: /Desktop browser settings/ });
      await expect.element(foldTrigger).toHaveAttribute("aria-expanded", "true");
      await expect.element(page.getByText("Browser profiles")).toBeVisible();
      await vi.waitFor(() => expect(screen.router?.state.location.hash).toBe(""));
    }
  });

  it("P2-2: redirected #provider-health-check-interval resolves to #background-activity on Maintenance", async () => {
    await using screen = await render(
      <SettingsScopeProvider search={{}} onChange={noop}>
        <MaintenanceSettingsPanel />
      </SettingsScopeProvider>,
      { router: "/settings/maintenance#provider-health-check-interval" },
    );
    await vi.waitFor(() => expect(document.activeElement?.id).toBe("background-activity"));
    await vi.waitFor(() => expect(screen.router?.state.location.hash).toBe(""));
  });

  it("M5: shows New projects settings on Projects page in global scope", async () => {
    await using _screen = await render(
      <SettingsScopeProvider search={{}} onChange={noop}>
        <ProjectsSettings />
      </SettingsScopeProvider>,
    );
    await expect.element(page.getByRole("heading", { name: "New projects" })).toBeVisible();
    await expect.element(page.getByLabelText("Add project base directory")).toBeVisible();
    await expect
      .element(page.getByRole("switch", { name: "Clone into host folders" }))
      .toBeVisible();
  });
});

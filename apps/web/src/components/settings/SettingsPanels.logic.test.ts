import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
} from "@n9tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  autoSettleDaysField,
  type AutoSettleDaysField,
  commitAutoSettleDaysField,
  DEVICE_DEFAULT_SETTINGS_PATCH,
  editAutoSettleDaysField,
  getChangedDeviceSettingLabels,
  getChangedServerEnvironmentSettingLabels,
  SERVER_ENVIRONMENT_DEFAULT_SETTINGS_PATCH,
  syncAutoSettleDaysField,
} from "./SettingsPanels.logic";

describe("auto-settle days field", () => {
  const type = (field: AutoSettleDaysField, ...drafts: string[]) =>
    drafts.reduce(editAutoSettleDaysField, field);

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(autoSettleDaysField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitAutoSettleDaysField(typed);
    expect(committed.submit).toBe(30);
    expect(commitAutoSettleDaysField(committed.field).submit).toBeNull();

    const confirmed = syncAutoSettleDaysField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["0", "91"])("restores the saved value for %j", (draft) => {
    const committed = commitAutoSettleDaysField(type(autoSettleDaysField(14), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });
});

describe("device vs server environment default resets", () => {
  it("keeps device default reset strictly within ClientSettings and never writes ServerSettings", () => {
    const clientKeys = new Set<string>(Object.keys(ClientSettingsSchema.fields));
    const serverKeys = new Set<string>(Object.keys(ServerSettings.fields));
    const devicePatchKeys = Object.keys(DEVICE_DEFAULT_SETTINGS_PATCH);
    expect(devicePatchKeys.length).toBeGreaterThan(0);
    expect(devicePatchKeys.filter((key) => !clientKeys.has(key))).toEqual([]);
    expect(devicePatchKeys.filter((key) => serverKeys.has(key))).toEqual([]);

    const serverPatchKeys = Object.keys(SERVER_ENVIRONMENT_DEFAULT_SETTINGS_PATCH);
    expect(serverPatchKeys.length).toBeGreaterThan(0);
    expect(serverPatchKeys.filter((key) => !serverKeys.has(key))).toEqual([]);
    expect(serverPatchKeys.filter((key) => clientKeys.has(key))).toEqual([]);
  });

  it("reports changed device and server environment labels independently", () => {
    expect(
      getChangedDeviceSettingLabels({
        settings: DEFAULT_CLIENT_SETTINGS,
        hiddenNavigationEntries: [],
        resizeImageAttachments: true,
        roomsEnabled: true,
        theme: "system",
        followSystem: true,
        themeHalves: null,
      }),
    ).toEqual([]);

    expect(
      getChangedDeviceSettingLabels({
        settings: {
          ...DEFAULT_CLIENT_SETTINGS,
          chatWidth: "full",
          sidebarGroupByProject: false,
        },
        hiddenNavigationEntries: ["usage"],
        resizeImageAttachments: false,
        roomsEnabled: false,
        theme: "dark",
        followSystem: false,
        themeHalves: null,
      }),
    ).toEqual(
      expect.arrayContaining([
        "Navigation entries",
        "Rooms",
        "Theme",
        "Follow system",
        "Chat width",
        "Group by project",
        "Resize image attachments",
      ]),
    );

    expect(getChangedServerEnvironmentSettingLabels(DEFAULT_SERVER_SETTINGS)).toEqual([]);
    expect(
      getChangedServerEnvironmentSettingLabels({
        ...DEFAULT_SERVER_SETTINGS,
        addProjectBaseDirectory: "/workspace",
        enableAgentBrowserAccess: false,
        enableAgentComputerUse: false,
      }),
    ).toEqual(
      expect.arrayContaining([
        "Add project base directory",
        "Agent browser access",
        "Agent computer use",
      ]),
    );
  });
});

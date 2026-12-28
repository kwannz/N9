import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
  TELEMETRY_NOTICE_VERSION,
} from "@n9tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { needsTelemetryNotice } from "./TelemetryNotice";

const settings = (patch: Partial<ServerSettings>, id = "berserk-claude-1", enabled = true) => ({
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make(id)]: { driver: ProviderDriverKind.make("claudeAgent"), enabled },
  },
  ...patch,
});

describe("needsTelemetryNotice", () => {
  it("asks a signed-in user who has not answered, with the switch at its default", () => {
    expect(needsTelemetryNotice({ telemetryAvailable: true, settings: settings({}) })).toBe(true);
  });

  it("does not ask when nothing could be sent, or the answer is already known", () => {
    const quiet = [
      null,
      { settings: settings({}) },
      { telemetryAvailable: false, settings: settings({}) },
      { telemetryAvailable: true, settings: settings({ productAnalyticsEnabled: false }) },
      {
        telemetryAvailable: true,
        settings: settings({ telemetryNoticeSeen: TELEMETRY_NOTICE_VERSION }),
      },
      { telemetryAvailable: true, settings: settings({}, "noexp-claude-1") },
      { telemetryAvailable: true, settings: settings({}, "berserk-claude-1", false) },
    ];
    for (const config of quiet) expect(needsTelemetryNotice(config)).toBe(false);
  });
});

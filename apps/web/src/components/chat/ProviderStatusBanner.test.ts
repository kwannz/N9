import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentConnectionPhase } from "@n9tools/client-runtime/connection";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@n9tools/contracts";
import type { EnvironmentPresentation } from "../../state/environments";
import {
  dismissProviderStatusBannerForSession,
  getProviderStatusBannerKey,
  getProviderStatusDismissalKey,
  isProviderStatusBannerDismissedForSession,
  ProviderConnectionDegradation,
  providerRecoveryCode,
  shouldShowProviderStatusBanner,
  welcomeSetupFor,
} from "./ProviderStatusBanner";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex-work"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-22T00:00:00Z",
  models: [],
  skills: [],
  slashCommands: [],
  compatibilityAdvisory: {
    status: "unsupported",
    message: "Unsupported version. Use 2.0.0.",
    recommendedVersion: "2.0.0",
    recommendedRange: null,
  },
};

function shownAfterDismissing(dismissed: ServerProvider, shown: ServerProvider): boolean {
  return shouldShowProviderStatusBanner(
    shown,
    getProviderStatusBannerKey(shown) === getProviderStatusBannerKey(dismissed),
  );
}

describe("compatibility banners", () => {
  it("shows and dismisses a warning on a healthy provider, then clears it after policy relaxation", () => {
    expect(shouldShowProviderStatusBanner(provider, false)).toBe(true);
    expect(shownAfterDismissing(provider, provider)).toBe(false);
    expect(shownAfterDismissing(provider, { ...provider, version: "1.0.1" })).toBe(true);
    const relaxed: ServerProvider = {
      ...provider,
      compatibilityAdvisory: {
        ...provider.compatibilityAdvisory!,
        status: "supported",
        message: null,
      },
    };
    expect(getProviderStatusBannerKey(relaxed)).toBeNull();
    expect(getProviderStatusBannerKey({ ...provider, status: "disabled" })).toBeNull();
    expect(
      getProviderStatusBannerKey({
        ...provider,
        compatibilityAdvisory: { ...provider.compatibilityAdvisory!, status: "graceful" },
      }),
    ).toBeNull();
  });
});

describe("banner dismissal", () => {
  const { compatibilityAdvisory: _advisory, ...healthy } = provider;
  const failing: ServerProvider = {
    ...healthy,
    instanceId: ProviderInstanceId.make("codex-dismissal"),
    status: "error",
    message: "Could not start Codex CLI.",
  };

  it("keeps a dismissed status hidden in other views until the status changes", () => {
    const key = getProviderStatusDismissalKey("environment-a", failing);
    expect(isProviderStatusBannerDismissedForSession(key)).toBe(false);

    dismissProviderStatusBannerForSession(key);

    expect(
      isProviderStatusBannerDismissedForSession(
        getProviderStatusDismissalKey("environment-a", failing),
      ),
    ).toBe(true);
    expect(
      isProviderStatusBannerDismissedForSession(
        getProviderStatusDismissalKey("environment-a", { ...failing, message: "Codex exited." }),
      ),
    ).toBe(false);
  });
});

describe("welcomeSetupFor", () => {
  it("sends a CLI that was never installed, or a signed-out one, to Welcome when the server can set it up", () => {
    const canSetUp = { canInstall: true, canAuthenticate: true };
    const missing = { installed: false, status: "error", auth: { status: "unknown" } } as const;
    const signedOut = { status: "error", auth: { status: "unauthenticated" } } as const;
    expect(welcomeSetupFor({ ...provider, ...missing, setup: canSetUp })).toBe("install");
    expect(welcomeSetupFor({ ...provider, ...signedOut, setup: canSetUp })).toBe("signIn");
    // An older server keeps the usual banner with its PATH advice.
    expect(welcomeSetupFor({ ...provider, ...missing })).toBe(null);
    expect(welcomeSetupFor({ ...provider, ...signedOut })).toBe(null);
    expect(welcomeSetupFor({ ...provider, setup: canSetUp })).toBe(null);
  });
});

describe("provider recovery codes", () => {
  it("maps provider failures to executable recovery action codes", () => {
    const { compatibilityAdvisory: _advisory, ...healthy } = provider;
    expect(
      providerRecoveryCode(
        { ...healthy, installed: false, setup: { canInstall: true, canAuthenticate: false } },
        true,
      ),
    ).toBe("install_provider");
    expect(providerRecoveryCode({ ...healthy, auth: { status: "unauthenticated" } }, true)).toBe(
      "sign_in_provider",
    );
    expect(
      providerRecoveryCode(
        {
          ...healthy,
          status: "ready",
          compatibilityAdvisory: provider.compatibilityAdvisory!,
        },
        true,
      ),
    ).toBe("update_provider");
    expect(providerRecoveryCode({ ...healthy, status: "error" }, true)).toBe(
      "refresh_provider_status",
    );
    expect(providerRecoveryCode({ ...healthy, status: "warning" }, true)).toBe(
      "check_provider_status",
    );
  });
});

describe("connection notice", () => {
  it("promises drafts are kept until the connection returns only while it is gone", () => {
    const notice = (phase: EnvironmentConnectionPhase) =>
      ProviderConnectionDegradation({
        environment: { connection: { phase } } as EnvironmentPresentation,
      });
    expect(notice("connected")).toBeNull();
    for (const phase of ["offline", "connecting", "reconnecting", "error"] as const) {
      expect(notice(phase)).not.toBeNull();
    }
  });
});

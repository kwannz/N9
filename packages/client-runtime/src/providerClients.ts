import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  isProviderDriverKind,
  ProviderDriverKind,
  type GatewayAccountId,
} from "@n9tools/contracts";
import { acpRegistryClient } from "@n9tools/provider-acp-registry/client";
import { makeProviderClientRegistry, type ProviderIcon } from "@n9tools/provider-core/client";
import { modelShortName } from "@n9tools/provider-core/modelShortName";
import { cursorClient } from "@n9tools/provider-cursor/client";
import { fxClient } from "@n9tools/provider-fx/client";
import { kiroClient } from "@n9tools/provider-kiro/client";
import { museClient } from "@n9tools/provider-muse/client";
import { openCodeClient } from "@n9tools/provider-opencode/client";
import { piClient } from "@n9tools/provider-pi/client";
import { n9HarnessClient } from "@n9tools/provider-n9/client";

// OpenRouter's Ink and Cloud glyphs from https://openrouter.ai/brand.
export const openRouterIcon: ProviderIcon = {
  viewBox: "0 0 1024 730",
  fill: { light: "#03080A", dark: "#FCFCFE" },
  paths: [
    {
      d: "M795.893 0C915.776 0 1012.95 97.9963 1012.95 218.88C1012.95 339.764 915.776 437.76 795.893 437.76L1011.2 654.869C1038.55 682.447 1019.18 729.6 980.504 729.6H361.77C161.97 729.6 0 566.273 0 364.8C0 163.327 161.97 0 361.77 0L795.893 0ZM361.77 145.92C241.89 145.92 144.708 243.916 144.708 364.8C144.708 485.684 241.89 583.68 361.77 583.68C481.649 583.68 578.831 485.684 578.831 364.8C578.831 243.916 481.649 145.92 361.77 145.92Z",
    },
  ],
};

// ElevenLabs' two-bar mark from https://elevenlabs.io/brand.
export const elevenLabsIcon: ProviderIcon = {
  viewBox: "0 0 24 24",
  fill: { light: "#000000", dark: "#FFFFFF" },
  paths: [{ d: "M7 3h3.5v18H7zM13.5 3H17v18h-3.5z" }],
};

// xAI's mark, used by its speech APIs.
export const xaiIcon: ProviderIcon = {
  viewBox: "0 0 24 24",
  fill: { light: "#0F0F0F", dark: "#F5F5F5" },
  paths: [
    {
      d: "M9.26905 15.284L17.2479 9.36086C17.6391 9.07047 18.1981 9.18374 18.3845 9.63478C19.3655 12.0135 18.9272 14.8721 16.9755 16.8349C15.0238 18.7976 12.3082 19.228 9.8261 18.2477L7.1146 19.5102C11.0037 22.1834 15.7263 21.5223 18.6774 18.5525C21.0182 16.1985 21.7432 12.9897 21.0653 10.0961L21.0714 10.1023C20.0884 5.85143 21.3131 4.15233 23.8218 0.677913C23.8812 0.595532 23.9406 0.513151 24 0.428711L20.6987 3.74866V3.73836L9.267 15.2861",
    },
    {
      d: "M7.62249 16.7237C4.83113 14.0422 5.3124 9.89222 7.69417 7.49905C9.45541 5.72786 12.341 5.00497 14.86 6.06768L17.5653 4.81138C17.0779 4.45714 16.4533 4.07613 15.7365 3.80839C12.4966 2.46764 8.6178 3.13492 5.98413 5.78141C3.45081 8.32904 2.65415 12.2463 4.02219 15.5889C5.04412 18.0871 3.36889 19.8541 1.68137 21.6377C1.08337 22.2699 0.483318 22.9022 0 23.5716L7.62045 16.7257",
    },
  ],
};

// The gateways' own marks (served by each gateway, viewBox 0 0 64 64); their stroke is a filled capsule.
export const noexpIcon: ProviderIcon = {
  viewBox: "0 0 64 64",
  fill: { light: "#f4f4f2", dark: "#f4f4f2" },
  paths: [
    {
      d: "M10 0h44a10 10 0 0 1 10 10v44a10 10 0 0 1-10 10H10A10 10 0 0 1 0 54V10A10 10 0 0 1 10 0z",
      fill: { light: "#121312", dark: "#121312" },
    },
    { d: "M16 50V18l9 12v20z" },
    { d: "M39 14h9v32l-9-12z" },
    {
      d: "M18.5 14h6.8l10.2 14.5-3.2 4.5 13.2 17h-6.8L28.5 35.5l3.2-4.5z",
      fill: { light: "#18bc42", dark: "#18bc42" },
    },
    {
      d: "M16 16.5 18.5 14l13.2 17-3.2 4.5-12.5-16.5z",
      fill: { light: "#0b7a38", dark: "#0b7a38" },
    },
    {
      d: "M48 47.5 45.5 50l-13.2-17 3.2-4.5L48 45z",
      fill: { light: "#0b7a38", dark: "#0b7a38" },
    },
  ],
};

export const berserkIcon: ProviderIcon = {
  viewBox: "0 0 64 64",
  fill: { light: "#f2f4f7", dark: "#f2f4f7" },
  paths: [
    {
      d: "M14 0h36a14 14 0 0 1 14 14v36a14 14 0 0 1-14 14H14A14 14 0 0 1 0 50V14A14 14 0 0 1 14 0z",
      fill: { light: "#111318", dark: "#111318" },
    },
    {
      d: "M18 14h17c8 0 13 4 13 10.5 0 4.3-2.4 7.3-6.2 8.6 4.6 1.1 7.7 4.5 7.7 9.4C49.5 49.6 44 54 35.4 54H18zm9 7v9.6h7c3.6 0 5.6-1.8 5.6-4.8S37.6 21 34 21zm0 16.3V47h7.8c4 0 6.2-1.9 6.2-4.9s-2.2-4.8-6.2-4.8z",
    },
    {
      d: "M11.93 54.526 23.93 10.526A2 2 0 0 0 20.07 9.474L8.07 53.474A2 2 0 0 0 11.93 54.526z",
      fill: { light: "#e5484d", dark: "#e5484d" },
    },
  ],
};

export const gatewayAccountIcons: Readonly<Record<GatewayAccountId, ProviderIcon>> = {
  noexp: noexpIcon,
  berserk: berserkIcon,
};

export const providerClients = makeProviderClientRegistry([
  {
    driverKind: ProviderDriverKind.make("codex"),
    label: "Codex",
    modelFamilies: ["GPT-", "GPT "],
    acpRegistryAgentIds: ["codex-acp"],
    settingsSchema: CodexSettings,
  },
  {
    driverKind: ProviderDriverKind.make("claudeAgent"),
    label: "Claude",
    modelFamilies: ["Claude "],
    acpRegistryAgentIds: ["claude-acp"],
    settingsSchema: ClaudeSettings,
  },
  cursorClient,
  fxClient,
  openCodeClient,
  {
    driverKind: ProviderDriverKind.make("antigravity"),
    label: "Antigravity",
    modelFamilies: ["Gemini "],
    acpRegistryAgentIds: ["antigravity-acp"],
    settingsSchema: AntigravitySettings,
    nativeCommandsShadowSkills: true,
  },
  kiroClient,
  museClient,
  piClient,
  n9HarnessClient,
  acpRegistryClient,
]);

export function getProviderClient(driver: string | null | undefined) {
  return isProviderDriverKind(driver) ? providerClients.get(driver) : undefined;
}

export function resolveModelShortName(
  model: { readonly name: string; readonly shortName?: string | undefined },
  driverKind: ProviderDriverKind | null | undefined,
): string | undefined {
  if (model.shortName) return model.shortName;
  const families = driverKind ? providerClients.get(driverKind)?.modelFamilies : undefined;
  return modelShortName(model.name, families ?? []);
}

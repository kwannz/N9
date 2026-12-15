import { createFileRoute } from "@tanstack/react-router";
import { GlobalInstructionsSettingsPanel } from "../components/settings/GlobalInstructionsSettingsPanel";

export const Route = createFileRoute("/_chat/settings/global-instructions")({
  component: GlobalInstructionsSettingsPanel,
});

import { createFileRoute } from "@tanstack/react-router";

import { BotsSettingsPanel } from "../components/settings/BotsSettingsPanel";
import { validateEventSettingsSearch } from "../components/settings/eventSettingsSearch";

function SettingsBotsRoute() {
  const target = Route.useSearch();
  return <BotsSettingsPanel {...target} />;
}

export const Route = createFileRoute("/_chat/settings/bots")({
  validateSearch: validateEventSettingsSearch,
  component: SettingsBotsRoute,
});

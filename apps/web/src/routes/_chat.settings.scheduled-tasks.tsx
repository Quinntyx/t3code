import { createFileRoute } from "@tanstack/react-router";

import { BotsSettingsPanel } from "../components/settings/BotsSettingsPanel";
import { validateScheduledTasksSearch } from "../components/settings/scheduledTasksSettings.logic";

function SettingsScheduledTasksRoute() {
  const target = Route.useSearch();
  return <BotsSettingsPanel {...target} />;
}

export const Route = createFileRoute("/_chat/settings/scheduled-tasks")({
  validateSearch: validateScheduledTasksSearch,
  component: SettingsScheduledTasksRoute,
});

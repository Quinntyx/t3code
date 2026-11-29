import { createFileRoute } from "@tanstack/react-router";

import { EventQueueSettingsPanel } from "../components/settings/EventQueueSettingsPanel";
import { validateScheduledTasksSearch } from "../components/settings/scheduledTasksSettings.logic";

function SettingsScheduledTasksRoute() {
  const target = Route.useSearch();
  return <EventQueueSettingsPanel {...target} />;
}

export const Route = createFileRoute("/_chat/settings/scheduled-tasks")({
  validateSearch: validateScheduledTasksSearch,
  component: SettingsScheduledTasksRoute,
});

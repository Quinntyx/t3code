import { createFileRoute } from "@tanstack/react-router";

import { EventSourcesSettingsPanel } from "../components/settings/EventSourcesSettingsPanel";
import { validateScheduledTasksSearch } from "../components/settings/scheduledTasksSettings.logic";

function SettingsEventSourcesRoute() {
  const target = Route.useSearch();
  return <EventSourcesSettingsPanel {...target} />;
}

export const Route = createFileRoute("/_chat/settings/event-sources")({
  validateSearch: validateScheduledTasksSearch,
  component: SettingsEventSourcesRoute,
});

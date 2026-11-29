import { createFileRoute } from "@tanstack/react-router";

import { EventSourcesSettingsPanel } from "../components/settings/EventSourcesSettingsPanel";
import { validateScheduledTasksSearch } from "../components/settings/scheduledTasksSettings.logic";

function validateEventSourcesSearch(search: Record<string, unknown>) {
  const base = validateScheduledTasksSearch(search);
  const rawSourceId = typeof search.sourceId === "string" ? search.sourceId.trim() : "";
  return {
    ...base,
    ...(rawSourceId ? { sourceId: rawSourceId } : {}),
  };
}

function SettingsEventSourcesRoute() {
  const target = Route.useSearch();
  return <EventSourcesSettingsPanel {...target} />;
}

export const Route = createFileRoute("/_chat/settings/event-sources")({
  validateSearch: validateEventSourcesSearch,
  component: SettingsEventSourcesRoute,
});

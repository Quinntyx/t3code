import { createFileRoute } from "@tanstack/react-router";

import { EventQueueSettingsPanel } from "../components/settings/EventQueueSettingsPanel";
import { validateEventSettingsSearch } from "../components/settings/eventSettingsSearch";

function SettingsEventQueueRoute() {
  const target = Route.useSearch();
  return <EventQueueSettingsPanel {...target} />;
}

export const Route = createFileRoute("/_chat/settings/event-queue")({
  validateSearch: validateEventSettingsSearch,
  component: SettingsEventQueueRoute,
});

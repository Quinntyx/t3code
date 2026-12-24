import { createFileRoute } from "@tanstack/react-router";
import { AutomationId } from "@t3tools/contracts";

import { AutomationInspectPanel } from "../components/settings/AutomationInspectPanel";
import { validateEventSettingsSearch } from "../components/settings/eventSettingsSearch";

function AutomationInspectRoute() {
  const { automationId } = Route.useParams();
  const search = Route.useSearch();
  return (
    <AutomationInspectPanel
      automationId={AutomationId.make(automationId)}
      environmentId={search.environmentId}
    />
  );
}

export const Route = createFileRoute("/_chat/settings/automations/$automationId")({
  validateSearch: validateEventSettingsSearch,
  component: AutomationInspectRoute,
});

import { EnvironmentId, StreamEventId } from "@t3tools/contracts";

/** Shared search params for the bot, event-source, and event-queue settings pages. */
export function validateEventSettingsSearch(raw: Record<string, unknown>) {
  return {
    ...(typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId) }
      : {}),
    ...(typeof raw.eventId === "string" && raw.eventId.trim()
      ? { eventId: StreamEventId.make(raw.eventId) }
      : {}),
  };
}

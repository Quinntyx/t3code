import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
}

const ENDPOINT_KEY = /^[0-9a-f]{16}$/;

export function relayHookBaseUrl(input: {
  readonly relayUrl: string;
  readonly tunnelName: string | undefined;
}): string | null {
  const endpointKey = input.tunnelName?.split("-").at(-1);
  const relayUrl = input.relayUrl.replace(/\/+$/, "");
  if (relayUrl === "" || endpointKey === undefined || !ENDPOINT_KEY.test(endpointKey)) {
    return null;
  }
  return `${relayUrl}/v1/hooks/${endpointKey}`;
}

export class WebhookOriginService extends Context.Reference<Effect.Effect<WebhookOrigin>>(
  "t3/webhooks/WebhookOriginService",
  {
    defaultValue: () => Effect.succeed({ relayHookBaseUrl: null }),
  },
) {}

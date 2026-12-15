import { defineRule } from "@oxlint/plugins";

const isWsFile = (filename: string): boolean => {
  const normalized = filename.replaceAll("\\", "/");
  return normalized.endsWith("/apps/server/src/ws.ts") || normalized === "apps/server/src/ws.ts";
};

const isGuardedBoundaryFile = (filename: string): boolean => {
  const normalized = filename.replaceAll("\\", "/");
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(normalized)) return false;
  return (
    isWsFile(normalized) ||
    normalized.includes("/apps/server/src/mcp/") ||
    normalized.startsWith("apps/server/src/mcp/")
  );
};

const TWO_ARG_AUTHORITY_METHODS = new Set([
  "emit",
  "emitBatch",
  "cancelEvent",
  "upsertListener",
  "setListenerEnabled",
  "deleteListener",
  "upsertSource",
  "setSourceEnabled",
  "deleteSource",
  "rotateWebhookToken",
  "triggerSourceNow",
  "attachHeartbeatPreset",
  "attachDreamingPreset",
  "createBotSchedule",
]);

function getObjectPropertyValue(node: unknown, name: string): Record<string, unknown> | null {
  if (
    typeof node !== "object" ||
    node === null ||
    !("type" in node) ||
    (node as { type: string }).type !== "ObjectExpression" ||
    !("properties" in node) ||
    !Array.isArray((node as { properties: unknown[] }).properties)
  ) {
    return null;
  }
  for (const prop of (node as { properties: Array<Record<string, unknown>> }).properties) {
    if (prop.type !== "Property") continue;
    const key = prop.key as { type?: string; name?: string; value?: unknown } | undefined;
    if (
      (key?.type === "Identifier" && key.name === name) ||
      (key?.type === "Literal" && key.value === name)
    ) {
      return (prop.value as Record<string, unknown> | null) ?? null;
    }
  }
  return null;
}

function isSystemAuthorityObject(node: unknown): boolean {
  const kindValue = getObjectPropertyValue(node, "kind");
  return kindValue?.type === "Literal" && kindValue.value === "system";
}

function objectHasAuthorityProperty(node: unknown): boolean {
  if (
    typeof node !== "object" ||
    node === null ||
    !("type" in node) ||
    (node as { type: string }).type !== "ObjectExpression" ||
    !("properties" in node) ||
    !Array.isArray((node as { properties: unknown[] }).properties)
  ) {
    return false;
  }
  return (node as { properties: Array<Record<string, unknown>> }).properties.some((prop) => {
    if (prop.type === "SpreadElement") return true;
    if (prop.type !== "Property") return false;
    const key = prop.key as { type?: string; name?: string; value?: unknown } | undefined;
    if (key?.type === "Identifier" && key.name === "authority") return true;
    if (key?.type === "Literal" && key.value === "authority") return true;
    return false;
  });
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require explicit caller authority on Event Bus write calls inside WebSocket RPC and MCP handler boundaries.",
    },
  },
  create(context) {
    if (!isGuardedBoundaryFile(context.filename)) return {};

    return {
      CallExpression(node) {
        if (node.callee.type !== "MemberExpression" || node.callee.computed) return;
        const prop = node.callee.property;
        if (prop.type !== "Identifier") return;

        // Only match eventBus receivers (e.g. `eventBus.emit(...)`, `eventBusOption.value.emit(...)`).
        const obj = node.callee.object;
        const isEventBusReceiver =
          (obj.type === "Identifier" && /eventBus/i.test(obj.name)) ||
          (obj.type === "MemberExpression" &&
            !obj.computed &&
            obj.property.type === "Identifier" &&
            (obj.property.name === "value" || /eventBus/i.test(obj.property.name)) &&
            obj.object.type === "Identifier" &&
            /eventBus/i.test(obj.object.name));
        if (!isEventBusReceiver) return;

        if (TWO_ARG_AUTHORITY_METHODS.has(prop.name)) {
          const secondArg = node.arguments[1];
          if (
            secondArg === undefined ||
            (secondArg.type === "ObjectExpression" && !objectHasAuthorityProperty(secondArg))
          ) {
            context.report({
              node,
              message: `Pass an explicit options/guard argument with \`authority\` to eventBus.${prop.name}() in RPC and MCP handlers.`,
            });
          } else if (
            isWsFile(context.filename) &&
            secondArg.type === "ObjectExpression" &&
            isSystemAuthorityObject(getObjectPropertyValue(secondArg, "authority"))
          ) {
            context.report({
              node: secondArg,
              message: `Do not pass \`authority: { kind: "system" }\` to eventBus.${prop.name}() inside ws.ts RPC handlers; use \`{ kind: "user" }\`.`,
            });
          }
        } else if (prop.name === "editEvent") {
          const thirdArg = node.arguments[2];
          if (thirdArg === undefined) {
            context.report({
              node,
              message:
                "Pass an explicit EventCallerAuthority as the third argument to eventBus.editEvent() in RPC and MCP handlers.",
            });
          } else if (isWsFile(context.filename) && isSystemAuthorityObject(thirdArg)) {
            context.report({
              node: thirdArg,
              message:
                'Do not pass `{ kind: "system" }` authority to eventBus.editEvent() inside ws.ts RPC handlers; use `{ kind: "user" }`.',
            });
          }
        } else if (prop.name === "cancelCallerOwnedEvent") {
          const firstArg = node.arguments[0];
          if (
            firstArg === undefined ||
            (firstArg.type === "ObjectExpression" && !objectHasAuthorityProperty(firstArg))
          ) {
            context.report({
              node,
              message:
                "Pass `authority` in eventBus.cancelCallerOwnedEvent({ ..., authority }) in RPC and MCP handlers.",
            });
          }
        }
      },
    };
  },
});

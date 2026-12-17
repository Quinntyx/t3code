import { defineRule } from "@oxlint/plugins";

const EFFECT_CODEC_CALL_NAMES = new Set([
  "encodeAction",
  "encodeFilters",
  "encodeSourceConfig",
  "decodeAction",
  "decodeFilters",
  "decodeSourceConfig",
]);

const SCHEMA_EFFECT_HELPER_NAMES = new Set([
  "encodeEffect",
  "encodeUnknownEffect",
  "decodeEffect",
  "decodeUnknownEffect",
]);

const EQUALITY_OPERATORS = new Set(["===", "!==", "==", "!="]);

const isUnyieldedEffectCall = (node: unknown): boolean => {
  if (!node || typeof node !== "object") return false;
  const expr = node as {
    readonly type?: string;
    readonly callee?: {
      readonly type?: string;
      readonly name?: string;
      readonly object?: { readonly type?: string; readonly name?: string };
      readonly property?: { readonly type?: string; readonly name?: string };
      readonly callee?: unknown;
    };
  };
  if (expr.type !== "CallExpression" || !expr.callee) return false;
  if (expr.callee.type === "Identifier" && expr.callee.name !== undefined) {
    return EFFECT_CODEC_CALL_NAMES.has(expr.callee.name);
  }
  // Matches direct `Schema.encodeUnknownEffect(schema)(value)` or `Schema.decodeUnknownEffect(schema)(value)`.
  if (expr.callee.type === "CallExpression") {
    const inner = expr.callee as {
      readonly callee?: {
        readonly type?: string;
        readonly object?: { readonly type?: string; readonly name?: string };
        readonly property?: { readonly type?: string; readonly name?: string };
      };
    };
    if (
      inner.callee?.type === "MemberExpression" &&
      inner.callee.object?.type === "Identifier" &&
      inner.callee.object.name === "Schema" &&
      inner.callee.property?.type === "Identifier" &&
      inner.callee.property.name !== undefined &&
      SCHEMA_EFFECT_HELPER_NAMES.has(inner.callee.property.name)
    ) {
      return true;
    }
  }
  return false;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow comparing unyielded Effect values returned by Schema/EventBus Effect codecs with === / !==; yield* the Effect first.",
    },
  },
  create(context) {
    const unyieldedBindings = new Set<string>();

    const isUnyieldedOperand = (node: unknown): boolean => {
      if (isUnyieldedEffectCall(node)) return true;
      if (
        node &&
        typeof node === "object" &&
        (node as { readonly type?: string }).type === "Identifier"
      ) {
        const name = (node as { readonly name?: string }).name;
        return name !== undefined && unyieldedBindings.has(name);
      }
      return false;
    };

    return {
      VariableDeclarator(node) {
        if (
          node.id.type === "Identifier" &&
          node.init !== null &&
          isUnyieldedEffectCall(node.init)
        ) {
          unyieldedBindings.add(node.id.name);
        }
      },
      BinaryExpression(node) {
        if (!EQUALITY_OPERATORS.has(node.operator)) return;
        if (isUnyieldedOperand(node.left) || isUnyieldedOperand(node.right)) {
          context.report({
            node,
            message:
              "Do not compare unyielded Effect values by reference. Use `yield*` to resolve the Effect before comparing.",
          });
        }
      },
    };
  },
});

import { defineRule } from "@oxlint/plugins";

const RAW_SYSTEM_EVENT_ID_PREFIX =
  /^(?:evtsrc:(?:pr|pr_watch|thread_watch|quota_refill|peer_link):|evtlis:(?:pr|thread_watch|quota_resume|snooze|lifetime):)/u;

const isAllowedFile = (filename: string): boolean => {
  const normalized = filename.replaceAll("\\", "/");
  return (
    normalized.endsWith("/packages/contracts/src/eventBus.ts") ||
    normalized === "packages/contracts/src/eventBus.ts" ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(normalized)
  );
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow raw system Event Bus source/listener ID prefix literals outside packages/contracts/src/eventBus.ts; import the typed ID constructors and predicates from @t3tools/contracts.",
    },
  },
  create(context) {
    if (isAllowedFile(context.filename)) return {};

    const checkValue = (
      node: NonNullable<Parameters<typeof context.report>[0]["node"]>,
      value: string,
    ) => {
      if (!RAW_SYSTEM_EVENT_ID_PREFIX.test(value)) return;
      context.report({
        node,
        message:
          "Do not hardcode system Event Bus ID prefixes. Import the typed ID constructor or predicate from @t3tools/contracts.",
      });
    };

    return {
      Literal(node) {
        if (typeof node.value === "string") {
          checkValue(node, node.value);
        }
      },
      TemplateLiteral(node) {
        const firstQuasi = node.quasis[0]?.value.cooked;
        if (typeof firstQuasi === "string") {
          checkValue(node, firstQuasi);
        }
      },
    };
  },
});

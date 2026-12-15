import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName } from "../utils.ts";

// Header names that carry a credential; anything else, such as `accept`, may be set directly.
const CREDENTIAL_HEADER = /^(proxy-)?authorization$|^cookie$|token|key|secret|password/iu;
const ALWAYS = new Set(["bearerToken", "basicAuth"]);
const SETTERS = new Set(["setHeader", "setHeaders"]);
// Constructors whose options can carry headers: `get(url, { headers })` and the like.
const CONSTRUCTORS = new Set(["get", "post", "put", "patch", "del", "head", "options", "make"]);

// Unknown options count only on HttpClientRequest: a generic `.get` might be a map lookup.
const optionHeaders = (options: ESTree.Node | undefined, strict: boolean) => {
  if (options?.type !== "ObjectExpression") return strict ? options : undefined;
  for (const property of options.properties) {
    if (property.type !== "Property") {
      if (strict) return options;
      continue;
    }
    if (!strict && property.computed) continue;
    if (Option.contains(getPropertyName(property.key), "headers")) return property.value;
  }
};

/** Whether a header argument may name a credential: a credential name, or one the rule cannot read. */
const mayCarryCredential = (setter: string, argument: ESTree.Node | undefined): boolean => {
  if (setter === "setHeader") {
    return (
      argument?.type !== "Literal" ||
      typeof argument.value !== "string" ||
      CREDENTIAL_HEADER.test(argument.value)
    );
  }
  if (argument?.type !== "ObjectExpression") return true;
  return argument.properties.some((property) => {
    if (property.type !== "Property" || property.computed) return true;
    const key = Option.getOrUndefined(getPropertyName(property.key));
    return key === undefined || CREDENTIAL_HEADER.test(key);
  });
};

const MESSAGE =
  "Send a credential through withCredential or credentialedFetch, which attach it only to its own origin and judge every redirect again. A header set on the request goes wherever the request is redirected.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow setting credential headers on requests directly; bind them with withCredential.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const { callee } = node;
        const method =
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.property.type === "Identifier";
        const strict =
          method &&
          callee.object.type === "Identifier" &&
          callee.object.name === "HttpClientRequest";
        const name = method ? callee.property.name : "";
        if (
          strict &&
          (ALWAYS.has(name) || (SETTERS.has(name) && mayCarryCredential(name, node.arguments[0])))
        ) {
          context.report({ node: callee, message: MESSAGE });
          return;
        }
        if (!CONSTRUCTORS.has(name) && !(callee.type === "Identifier" && callee.name === "fetch"))
          return;
        const headers = optionHeaders(node.arguments[1], strict);
        if (
          headers &&
          (strict || headers.type === "ObjectExpression") &&
          mayCarryCredential("setHeaders", headers)
        ) {
          context.report({ node: callee, message: MESSAGE });
        }
      },
    };
  },
});

import { defineRule, type ESTree } from "@oxlint/plugins";

// Header names that carry a credential; anything else, such as `accept`, may be set directly.
const CREDENTIAL_HEADER = /^(proxy-)?authorization$|^cookie$|token|key|secret|password/iu;
const ALWAYS = new Set(["bearerToken", "basicAuth"]);
const SETTERS = new Set(["setHeader", "setHeaders"]);
// Constructors whose options can carry headers: `get(url, { headers })` and the like.
const CONSTRUCTORS = new Set(["get", "post", "put", "patch", "del", "head", "options", "make"]);

/** The `headers` an options object gives, or the object itself when the rule cannot read it. */
const optionHeaders = (options: ESTree.Node | undefined): ESTree.Node | undefined => {
  if (options === undefined) return undefined;
  if (options.type !== "ObjectExpression") return options;
  for (const property of options.properties) {
    if (property.type !== "Property") return options;
    const key = property.key.type === "Identifier" ? property.key.name : literalText(property.key);
    if (key === "headers") return property.value;
  }
  return undefined;
};

/** An options object's own `headers` property, when it names one. */
const namedHeaders = (options: ESTree.Node | undefined): ESTree.Node | undefined => {
  if (options?.type !== "ObjectExpression") return undefined;
  for (const property of options.properties) {
    if (property.type !== "Property" || property.computed) continue;
    const key = property.key.type === "Identifier" ? property.key.name : literalText(property.key);
    if (key === "headers") return property.value;
  }
  return undefined;
};

/** The `HttpClientRequest` combinator `node` calls; responses and other headers are not requests. */
const requestCombinator = (node: ESTree.Node): string | undefined => {
  if (node.type !== "MemberExpression" || node.computed) return undefined;
  if (node.object.type !== "Identifier" || node.object.name !== "HttpClientRequest")
    return undefined;
  return node.property.type === "Identifier" ? node.property.name : undefined;
};

const literalText = (node: ESTree.Node | undefined): string | undefined =>
  node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;

/** Whether a header argument may name a credential: a credential name, or one the rule cannot read. */
const mayCarryCredential = (setter: string, argument: ESTree.Node | undefined): boolean => {
  if (setter === "setHeader") {
    const name = literalText(argument);
    return name === undefined || CREDENTIAL_HEADER.test(name);
  }
  if (argument?.type !== "ObjectExpression") return true;
  return argument.properties.some((property) => {
    if (property.type !== "Property" || property.computed) return true;
    const key = property.key.type === "Identifier" ? property.key.name : literalText(property.key);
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
        const name = requestCombinator(node.callee);
        if (name === undefined) {
          // Any client's `get(url, { headers })`, or `fetch(url, { headers })`: reported when the
          // headers it can read name a credential, since these calls are not only HTTP requests.
          const callee = node.callee;
          const viaOptions =
            (callee.type === "Identifier" && callee.name === "fetch") ||
            (callee.type === "MemberExpression" &&
              !callee.computed &&
              callee.property.type === "Identifier" &&
              CONSTRUCTORS.has(callee.property.name));
          const headers = viaOptions ? namedHeaders(node.arguments[1]) : undefined;
          if (headers?.type === "ObjectExpression" && mayCarryCredential("setHeaders", headers)) {
            context.report({ node: node.callee, message: MESSAGE });
          }
          return;
        }
        if (CONSTRUCTORS.has(name)) {
          const headers = optionHeaders(node.arguments[1]);
          if (headers === undefined || !mayCarryCredential("setHeaders", headers)) return;
          context.report({ node: node.callee, message: MESSAGE });
          return;
        }
        if (
          !ALWAYS.has(name) &&
          !(SETTERS.has(name) && mayCarryCredential(name, node.arguments[0]))
        )
          return;
        context.report({
          node: node.callee,
          message: MESSAGE,
        });
      },
    };
  },
});

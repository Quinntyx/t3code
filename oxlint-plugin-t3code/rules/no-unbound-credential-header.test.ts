import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-unbound-credential-header");

describe("t3code/no-unbound-credential-header", () => {
  rule.valid(
    "allows headers that carry no credential",
    `
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("accept", "application/json"),
        HttpClientRequest.setHeaders({ "content-type": "application/json" }),
      );
    `,
  );

  rule.invalid(
    "reports a credential header set by name",
    `const request = HttpClientRequest.setHeader(base, "private-token", token);`,
  );

  rule.invalid(
    "reports headers the rule cannot read",
    `const request = HttpClientRequest.setHeaders(headers);`,
  );

  rule.invalid(
    "reports a credential in a header object",
    `const request = HttpClientRequest.setHeaders({ authorization: "Bearer x" });`,
  );

  rule.invalid("reports a bearer token", `const request = HttpClientRequest.bearerToken(token);`);

  rule.invalid(
    "reports a credential given as a request option",
    `const request = HttpClientRequest.get(url, { headers: { authorization: token } });`,
  );

  rule.invalid(
    "reports a credential given to a client instance's request",
    `const response = httpClient.get(url, { headers: { authorization: token } });`,
  );

  rule.invalid(
    "reports a credential given to fetch",
    `const response = fetch(url, { headers: { "private-token": token } });`,
  );

  rule.valid("allows a map lookup", `const value = cache.get(key);`);

  rule.valid(
    "allows request options without credential headers",
    `const request = HttpClientRequest.get(url, { headers: { accept: "application/json" } });`,
  );
});

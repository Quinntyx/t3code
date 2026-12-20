import { describe, expect, it } from "@effect/vitest";

import { type CredentialBinding, credentialedFetch } from "./credentialedFetch.ts";

const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

const fake = (redirects: readonly string[] = [], status = 302) => {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const base = async (input: string | URL | Request, init?: RequestInit) => {
    expect(init?.redirect).toBe("manual");
    const location = redirects[seen.length];
    seen.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers)) });
    return location === undefined ? new Response("ok") : redirect(location, status);
  };
  return { base: base as typeof fetch, seen };
};

const forge: CredentialBinding = {
  origin: "https://forge.example",
  headers: { "private-token": "secret" },
};
/** One repository's paths on the forge, as a bundle download binds its token. */
const repository: CredentialBinding = {
  ...forge,
  pathPrefixes: ["/api/v4/projects/acme%2Fnotes/", "/acme/notes/"],
};
const endpoint: CredentialBinding = {
  origin: "https://mcp.example",
  pathname: "/mcp",
  headers: { "x-api-key": "secret" },
};

describe("credentialedFetch", () => {
  const caller = { authorization: "Bearer caller" };
  it.each([
    { binding: forge, url: "https://forge.example/api/v4/projects", carried: [forge.headers] },
    { binding: forge, url: "https://cdn.example/asset", carried: [{}] },
    {
      binding: endpoint,
      url: "https://mcp.example/.well-known/oauth-protected-resource",
      carried: [{}],
    },
    {
      binding: repository,
      url: "https://forge.example/acme/notes/-/releases/v1/downloads/n.mcpb",
      carried: [forge.headers],
    },
    {
      binding: repository,
      url: "https://forge.example/acme/notes/n.mcpb",
      redirects: ["https://forge.example/api/v4/projects/victim%2Fprivate/repository/archive.zip"],
      carried: [forge.headers, {}],
    },
    {
      binding: repository,
      url: "https://forge.example/acme/notes/..%2F..%2Fvictim/private/archive.zip",
      carried: [{}],
    },
    {
      binding: forge,
      url: "https://forge.example/asset",
      redirects: ["https://cdn.example/signed"],
      carried: [forge.headers, {}],
    },
    {
      binding: { origin: "null", headers: {} },
      url: "https://a.example/x",
      init: { headers: caller },
      redirects: ["/y", "https://b.example/z"],
      carried: [caller, caller, {}],
    },
  ])(
    "binds headers on every hop from $url",
    async ({ binding, url, init, redirects = [], carried }) => {
      const { base, seen } = fake(redirects);
      const response = await credentialedFetch(binding, base)(url, init);
      expect(response.status).toBe(200);
      expect(seen.map((r) => r.url)).toEqual([
        url,
        ...redirects.map((path) => new URL(path, url).href),
      ]);
      expect(seen.map((r) => r.headers)).toEqual(carried);
    },
  );

  it.each([
    {
      label: "a redirect from HTTPS to plain HTTP",
      url: "https://forge.example/asset",
      init: undefined,
      location: "http://forge.example/asset",
    },
    {
      label: "a plain-HTTP address on another host",
      url: "http://mcp.example/token",
      init: { method: "POST", body: "code=1" },
      location: undefined,
    },
    {
      label: "a redirect of a POST",
      url: "https://mcp.example/mcp",
      init: { method: "POST", body: "{}" },
      location: "https://other.example/mcp",
    },
  ])("refuses $label", async ({ url, init, location }) => {
    const { base, seen } = fake(location === undefined ? [] : [location], 307);
    await expect(credentialedFetch(endpoint, base)(url, init)).rejects.toThrow(TypeError);
    expect(seen).toHaveLength(location === undefined ? 0 : 1);
  });

  it("allows plain HTTP to this machine and to a forge the user serves so", async () => {
    const { base, seen } = fake();
    await credentialedFetch(forge, base)("http://127.0.0.1:8080/mcp");
    await credentialedFetch(
      { ...forge, origin: "http://forge.lan:3000" },
      base,
    )("http://forge.lan:3000/api");
    expect(seen).toHaveLength(2);
  });

  it("refuses an address that embeds credentials", async () => {
    const { base, seen } = fake();
    await expect(
      credentialedFetch(forge, base)("https://user:pass@forge.example/x"),
    ).rejects.toThrow(TypeError);
    expect(seen).toEqual([]);
  });
});

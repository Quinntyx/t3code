import { describe, expect, it } from "@effect/vitest";

import { type CredentialBinding, credentialedFetch } from "./credentialedFetch.ts";

const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

/** A fetch answering each address from `routes`, recording the headers every request carried. */
const fake = (routes: Readonly<Record<string, () => Response>>) => {
  const seen: Array<{ readonly url: string; readonly headers: Record<string, string> }> = [];
  const base = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: Object.fromEntries(new Headers(init?.headers)) });
    expect(init?.redirect).toBe("manual");
    return routes[url]?.() ?? new Response(null, { status: 404 });
  };
  return { base: base as typeof fetch, seen };
};

const forge: CredentialBinding = {
  origin: "https://forge.example",
  headers: { "private-token": "secret" },
};
/** One repository's paths on the forge, as a bundle download binds its token. */
const repository: CredentialBinding = {
  origin: "https://forge.example",
  pathPrefixes: ["/api/v4/projects/acme%2Fnotes/", "/acme/notes/"],
  headers: { "private-token": "secret" },
};
const endpoint: CredentialBinding = {
  origin: "https://mcp.example",
  pathname: "/mcp",
  headers: { "x-api-key": "secret" },
};

describe("credentialedFetch", () => {
  it.each([
    {
      label: "sends the credential inside its binding",
      binding: forge,
      url: "https://forge.example/api/v4/projects",
      routes: { "https://forge.example/api/v4/projects": () => new Response("ok") },
      carried: [{ "private-token": "secret" }],
    },
    {
      label: "keeps the credential from another origin",
      binding: forge,
      url: "https://cdn.example/asset",
      routes: { "https://cdn.example/asset": () => new Response("ok") },
      carried: [{}],
    },
    {
      label: "keeps an endpoint's credential from another path on its origin",
      binding: endpoint,
      url: "https://mcp.example/.well-known/oauth-protected-resource",
      routes: {
        "https://mcp.example/.well-known/oauth-protected-resource": () => new Response("{}"),
      },
      carried: [{}],
    },
    {
      label: "sends a repository's credential to its own paths",
      binding: repository,
      url: "https://forge.example/acme/notes/-/releases/v1/downloads/n.mcpb",
      routes: {
        "https://forge.example/acme/notes/-/releases/v1/downloads/n.mcpb": () => new Response("ok"),
      },
      carried: [{ "private-token": "secret" }],
    },
    {
      label: "keeps a repository's credential from another repository it redirects to",
      binding: repository,
      url: "https://forge.example/acme/notes/n.mcpb",
      routes: {
        "https://forge.example/acme/notes/n.mcpb": () =>
          redirect("https://forge.example/api/v4/projects/victim%2Fprivate/repository/archive.zip"),
        "https://forge.example/api/v4/projects/victim%2Fprivate/repository/archive.zip": () =>
          new Response("ok"),
      },
      carried: [{ "private-token": "secret" }, {}],
    },
    {
      label: "keeps a repository's credential from a path that escapes it encoded",
      binding: repository,
      url: "https://forge.example/acme/notes/..%2F..%2Fvictim/private/archive.zip",
      routes: {
        "https://forge.example/acme/notes/..%2F..%2Fvictim/private/archive.zip": () =>
          new Response("ok"),
      },
      carried: [{}],
    },
    {
      label: "judges every redirect hop again",
      binding: forge,
      url: "https://forge.example/asset",
      routes: {
        "https://forge.example/asset": () => redirect("https://cdn.example/signed"),
        "https://cdn.example/signed": () => new Response("bundle"),
      },
      carried: [{ "private-token": "secret" }, {}],
    },
    {
      label: "sends the caller's own headers only to the first origin",
      binding: { origin: "null", headers: {} },
      url: "https://a.example/x",
      init: { headers: { authorization: "Bearer caller" } },
      routes: {
        "https://a.example/x": () => redirect("/y"),
        "https://a.example/y": () => redirect("https://b.example/z"),
        "https://b.example/z": () => new Response("ok"),
      },
      carried: [{ authorization: "Bearer caller" }, { authorization: "Bearer caller" }, {}],
    },
  ])("$label", async ({ binding, url, init, routes, carried }) => {
    const { base, seen } = fake(routes);
    const response = await credentialedFetch(binding, base)(url, init);
    expect(response.status).toBe(200);
    expect(seen.map((request) => request.headers)).toEqual(carried);
  });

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
    const { base, seen } = fake(
      location === undefined ? {} : { [url]: () => redirect(location, 307) },
    );
    await expect(credentialedFetch(endpoint, base)(url, init)).rejects.toThrow(TypeError);
    expect(seen).toHaveLength(location === undefined ? 0 : 1);
  });

  it("allows plain HTTP to this machine and to a forge the user serves so", async () => {
    const { base, seen } = fake({
      "http://127.0.0.1:8080/mcp": () => new Response("ok"),
      "http://forge.lan:3000/api": () => new Response("ok"),
    });
    await credentialedFetch(forge, base)("http://127.0.0.1:8080/mcp");
    await credentialedFetch(
      { ...forge, origin: "http://forge.lan:3000" },
      base,
    )("http://forge.lan:3000/api");
    expect(seen).toHaveLength(2);
  });

  it("refuses an address that embeds credentials", async () => {
    const { base, seen } = fake({});
    await expect(
      credentialedFetch(forge, base)("https://user:pass@forge.example/x"),
    ).rejects.toThrow(TypeError);
    expect(seen).toEqual([]);
  });
});

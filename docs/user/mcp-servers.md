# MCP servers

T3 Code can connect [MCP](https://modelcontextprotocol.io) servers and give their tools to agents. A local server runs on the machine running T3 Code while it is enabled, and stops when T3 Code stops. A remote server is one T3 Code connects to over the network.

## Find and install a server

Open **Settings → Capabilities** and search the directory. It lists:

- servers from the official MCP Registry and the GitHub MCP Registry
- your own repositories, private ones included, that contain a `server.json`, an MCPB `manifest.json`, or `.mcpb` files on their latest release. T3 Code searches them with the GitHub, GitLab, Forgejo or Bitbucket accounts set up under **Settings → Source control & issues**.

Choose **Install**. If the server declares settings, such as an API key, fill them in. T3 Code keeps every text setting in its secret store, so once saved, a text setting can be replaced or cleared but not read back. A server whose required settings are empty is installed and starts once you set them. When a listing offers several ways to run, such as a local package, a remote endpoint or a repository's release bundle, the install dialog lets you choose.

Under **All environments**, one install goes to every environment you tick. Each environment fetches the server with its own access, so a private repository only installs where that environment's account can read it, and each environment reports its own result.

Each environment checks the servers it installed from the directory against their listings, and a newer version shows as **Update to** that version on the server's page, and in the installed list when one environment is chosen. An update that runs the same package or remote endpoint keeps the server's tool name, its on/off switch, its sign-in and every setting the new version still takes. When the new version runs something else, such as an endpoint at a new address, **Update to** lets you choose how it runs and enter its settings again; the server keeps its name and switch. If the new version needs a setting the old one didn't, the server starts once you set it. When the way a server was installed is no longer offered, for example a repository installed from its files that now publishes release bundles, **Update to** lets you choose again. A repository's version is its latest release tag, or the commit installed from its files, after the `version` in its `server.json` or `manifest.json`; a new commit of a repository installed from its files counts as an update. Only release bundles for the environment's platform are offered. A version must be a semver step up, so a tag such as `nightly` is not offered as one, and Bitbucket Downloads, which carry no version, are not updated.

## Add a server yourself

Under **Add a server**, paste a `server.json`, an MCPB `manifest.json` (with the directory its files live in), or the address of a remote server. A server added by its address gets an optional **Authorization** setting, for an endpoint that takes a key such as `Bearer <key>` instead of a sign-in.

## Remote servers and sign-in

T3 Code connects to remote servers over Streamable HTTP; a listing whose only remote uses the older SSE transport shows why it cannot be installed. A remote server that needs a key takes it as a setting. One that needs you to sign in shows **Needs sign-in** on its page: choose **Sign in**, approve access in the page that opens, then copy the address your browser ends up on (a `127.0.0.1` page that may not load) and paste it back. The sign-in is kept by the environment that connects to the server, and **Sign out** removes it.

## Manage a server

Each server has its own page under **Capabilities**, where you can:

- turn it on or off, or restart it
- change its **Tool name**, the prefix agents see. A server's `search` tool becomes `notes_search` under the tool name `notes`.
- change its settings

A server that fails to start or disconnects stays off until you change its settings, restart it, or turn it off and on again. Its page shows why. A server has two minutes to start, which covers the first download of its package or image. Removing a server, after you confirm, also deletes the bundle T3 Code installed for it and its sign-in.

## What agents see

Agents call a server's tools directly, like T3 Code's own tools, and `external_connectors` lists each registered server with its tools. Only enable a server you trust: a local server's code runs with the same permissions as T3 Code, and a remote server sees what agents send it.

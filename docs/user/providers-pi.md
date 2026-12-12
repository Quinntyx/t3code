# Pi

T3 Code can use your existing Pi coding agent installation while keeping Pi's models, auth,
extensions, skills, context files, and native session history.

## Set Up Pi

1. Install [Pi](https://pi.dev) on the machine running the T3 Code server. Pi requires Node.js
   22.19 or newer; its platform installers can install Node if needed. T3 Code supports Pi
   0.84.3 or newer.
2. Run `pi` in a terminal, then `/login` to connect your model provider or configure its API key.
3. Open T3 Code Settings, enable Pi, and refresh the provider.

For an npm installation, use:

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

If `pi` is not on the server's `PATH`, set Pi's binary path to the executable. Provider environment
variables and launch arguments are also available for installations that need a custom agent
directory, endpoint, or model configuration. `--provider` must be paired with `--model`. T3 Code
rejects launch arguments that change Pi's execution mode or select a session because T3 owns those
parts of the process lifecycle.

On a remote or headless server, connect to that machine over SSH and run `pi`, then `/login`.
Open the authorization URL on your own computer. If the callback cannot reach the server,
paste the final redirect URL or authorization code back into Pi when prompted. You can also
set your model provider's API-key environment variable in the Pi instance's settings; mark
secret values as sensitive.

Update installer-managed Pi with `pi update`. If another package manager owns the installation,
update it through that manager instead. For example, a Nix profile installation uses
`nix profile upgrade pi`.

## Models from a CLIProxyAPI hub

When a [connected hub](usage.md#connect-a-cliproxyapi-hub) supports provider discovery, every Pi
provider pointed at that hub also gets the models it exposes. The scheme, host, port and path
prefix must match. For example, a hub at `https://example.org/team/management.html` matches
`https://example.org/team` with or without `/v1`, `/v1beta` or `/backend-api`.
Keep the provider and its key in Pi's `models.json` with at least one model, which the
added models copy for reasoning, input types, and limits. A model you list yourself keeps its own
settings. When the hub lists a model with `service_tiers`, that model on the hub gets the
speed picker described below, whether you listed it or the hub added it. T3 Code rereads the hub
when it checks Pi or opens a session, at most once a minute (every 15 seconds while the hub does
not answer), and each turn uses the latest list. Models the hub adds reach a Pi session when that
session starts. A hub that has never answered adds nothing; one that stops answering keeps its
last list.

## What Carries Over

T3 Code discovers the models reported by Pi and exposes their supported thinking levels. The
thinking picker marks the discovered active model's configured level as its default without
overriding it. Other models keep their Pi defaults when no level is selected. A model that a Pi
extension registers with `serviceTiers` (for example `[{ "id": "priority", "name": "Fast" }]`)
gets a speed picker with Standard plus those tiers. Pi ignores `serviceTiers` in `models.json`.
A chosen tier is sent as the request's `service_tier`; Standard sends none and leaves the
endpoint's default. Background tasks such as titles and commit messages run Pi without extensions,
so their settings omit the tier picker.

When Pi lists `my-model` and `my-model:fast` on the same provider and endpoint and neither has
tiers, the picker shows `my-model` once. Standard runs `my-model` and Fast runs `my-model:fast`.
If either has its own speed picker, both stay listed. If `my-model` gains speed tiers, saved Fast
selections use `fast` or `priority` when available. Turn off
`my-model:fast` in Settings → Providers → Models if you only want the picker. A `:fast` model
without a base in the same provider stays a normal model. Threads
use Pi's native session files for resume, rollback, and forks within the same Pi instance. Forks
preserve the native conversation through the selected turn in the destination workspace.
Switching providers uses portable conversation context. Extension
dialogs appear in the T3 Code composer, and the thread details context window follows Pi's own usage
reporting while a response streams and after it settles.

Pi skills appear in the composer's `$` menu. This includes user skills and project skills that Pi
loads for the current workspace; selecting one uses Pi's native skill expansion.

Pi loads its normal user extensions, and project extensions once the folder is trusted in Pi.
Blocking `select`, `confirm`, `input`, and `editor` dialogs work in T3 Code. Notifications appear in
the work log. Extensions can publish status text near the composer. Terminal titles and generic
widgets do not have a T3 Code equivalent.

## Permission Modes

T3 Code applies the composer permission mode through Pi's blocking tool hook:

- **Supervised** asks before commands, file changes, and extension tools. Read-only tools continue.
- **Auto-accept edits** allows Pi's edit and write tools, but asks before commands and extension
  tools.
- **Full access** allows tools without T3 Code approval prompts.

The **Auto** option is not shown for Pi because Pi does not expose an AI approval reviewer.
Threads that already stored Auto before Pi support was added behave and display as Supervised.

Changing the mode restarts the Pi provider session and resumes the same native conversation. The
policy covers Pi tool calls; it is not an operating-system sandbox, and code that a trusted Pi
extension runs outside a tool call remains governed by Pi's own extension trust model.

T3 Code's `delegate_task` tool creates durable child threads in the shared subagent UI. If the user
installs Pi's example `subagent` extension, T3 Code also shows its task progress and results in that
UI. Pi runs those children without a session, so they cannot be opened or resumed as T3 Code
threads.

## Troubleshooting

- If Pi is unavailable, confirm that the configured binary runs on the server machine, then refresh
  the provider in Settings.
- If no models appear, open Pi directly and confirm its authentication and model configuration.
- If discovery cannot complete, T3 Code keeps Pi available with the `Pi default` model. Start a
  thread to let the interactive Pi session handle any startup prompt.
- If Pi skips project settings, extensions, skills, prompts, MCP servers, or system prompt files
  because the folder is not trusted, the thread shows a notice on the first turn of the Pi session.
  Run the configured Pi binary in that folder on the server machine, using the same provider
  environment, including `PI_CODING_AGENT_DIR` if set. Trust the folder or its parent with `/trust`,
  then start a new thread using that same worktree. Launch arguments with `--no-approve` keep
  project files off without the notice.
- To see context usage on web and desktop, turn on **Context window** in **Settings → Appearance →
  Thread details**. It appears once Pi reports usage for the thread. Some model providers only
  report usage when a response completes, so it can wait for the first reply.

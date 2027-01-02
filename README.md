# @vibecontrols/vibe-plugin-ai-opencode

<!-- VIBECONTROLS_OSS_BODY_START -->

> OpenCode CLI agent provider.

## Install

```bash
vibe plugin install @vibecontrols/vibe-plugin-ai-opencode
```

Or install the npm package directly into an existing project that hosts the VibeControls agent:

```bash
bun add @vibecontrols/vibe-plugin-ai-opencode
# or
npm install @vibecontrols/vibe-plugin-ai-opencode
```

## How it works

The provider runs one managed `opencode serve` per agent and sends every
session's prompts to it. Each session works in its own working folder: the
folder is sent with every call, so OpenCode reads and writes files there and
not in the agent's home. A session without a working folder uses the folder the
agent runs in. A working folder that is not an absolute path, or that does not
exist on the agent, is refused before OpenCode is called, with a message that
says how to fix it. When `OPENCODE_URL` points at an OpenCode server on another
machine or in a container, the folder only has to exist on that server, which
checks it itself.

A streamed reply is read from the server's event stream (`GET /event`) while
OpenCode writes it, so the chat shows the text as it grows. The pieces add up
to the reply that is saved. When a reply has tool steps, the text OpenCode
wrote before each tool call stays in the reply, separated by a blank line. If
the event stream cannot be opened, the reply arrives in one piece.

Cancel stops the reply at once: no more text is shown or saved, and the
provider asks OpenCode to stop the run (`POST /session/{id}/abort`).

## Permission modes

The mode chosen for a session in the web app decides what OpenCode may do
without asking:

| Mode                   | File edits | Shell commands           |
| ---------------------- | ---------- | ------------------------ |
| Plan (read-only)       | refused    | refused                  |
| Accept edits (default) | allowed    | only after your approval |
| Full Auto              | allowed    | allowed                  |

In Accept edits OpenCode asks before it runs a shell command (for example
`git commit` or a test run). The provider answers every such question, so a
reply never waits without an end:

- When the agent is connected to a workspace, the question appears in the
  session as an approval card with the command. Approve it once, approve it
  for the rest of the session (exactly that command then runs again in this
  session without asking; other commands are still asked for), or deny it
  (with a reason, if you like).
  OpenCode then runs the command or is told that it may not.
- Without an answer within three minutes the command is refused.
- When the agent cannot ask you (it is not connected to a workspace, or the
  workspace does not take approvals for AI sessions yet), the command is
  refused at once.

A refused command does not end the reply: OpenCode is told why and goes on,
and the reply ends with a note that names the command and what to do (run it
yourself, or use Full Auto for sessions that should run commands).

## The OpenCode CLI

The provider drives the OpenCode CLI (npm package `opencode-ai`; the npm
package named `opencode` is something else) through the OpenCode 1.x server
API. `vibe ai install opencode`, or Plugins > OpenCode > Prerequisites in the
web app, installs the newest `opencode-ai@1` into the provider's own folder
`~/.boff/vibecontrols/tools/opencode-1` with `bun add --trust`, falling back
to `npm install --prefix`. That copy is used only by the provider and does
not replace or shadow an `opencode` of your own. The CLI is found on PATH,
in `~/.bun/bin` or in that folder without restarting the agent.

- OpenCode 2 (what the official installer at opencode.ai sets up since late 2026) has a new server API that its own description calls experimental,
  with other routes, a password on every request and other events. The
  provider keeps to 1.x: with an OpenCode 2 on PATH it uses its own 1.x copy
  next to it and leaves yours alone; with OpenCode 2 alone it says so and
  offers the side-by-side install.
- OpenCode 1.x and 2.x configs differ: the provider sends the v1 `permission`
  rules to 1.x (which refuses the v2 `permissions` array) and both to 2.x.
- A replaced `opencode` binary is noticed at the next check, also when the
  new one keeps the path and the modification time (npm packages ship one
  fixed timestamp); loading the plugin again also checks afresh. An
  `opencode` link whose target is gone is skipped and named with the fix.
- Without a model chosen in the session (empty or `default`), the provider
  sends the default model the list marks (its free models work without an
  account), so a session never starts on an image model.
- The model list (`GET /api/ai/models/opencode`, the web app's model picker)
  comes from OpenCode itself: only the providers it can use on this agent
  (with an API key or sign-in, plus its free `opencode` models). The model it
  uses by default is listed first and marked `isDefault`; the web app starts
  a new session on it. Image, speech and embedding models are left out of
  the list and are never the default, since a chat cannot use them.
- The agent passes OpenCode only the keys OpenCode reads under the same
  name: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`,
  `GROQ_API_KEY`, `MISTRAL_API_KEY`, `DEEPSEEK_API_KEY` and
  `OPENCODE_API_KEY`. The Gemini provider's `GEMINI_API_KEY` is not handed
  to OpenCode: OpenCode's Google provider needs a different variable, so it
  listed Google models it could not call. Google models appear in OpenCode
  only when OpenCode itself is set up for Google.
  Listing models, the health check and deleting a session use the OpenCode
  server that is already running, whatever permission mode it was started
  for, so they never restart it under a prompt of another session.
- A model OpenCode cannot use is reported with the cause and the next step,
  for example "it has no API key or sign-in for the provider 'anthropic'",
  with the models it can use and the key to set
  (`vibe config --set ANTHROPIC_API_KEY`), instead of OpenCode's
  "Unexpected server error".
- A failed model call (for example an expired key) is reported as an error
  with the next step, not as an empty answer.

AI **providers** implement the `AIProvider` contract from `@vibecontrols/vibe-plugin-ai` (meta). Once installed and registered, the agent can route prompts, hooks and MCP requests through this provider alongside any others you have configured. The meta plugin handles fan-out, provider selection and capability negotiation.

This package is a **provider** registered against the `@vibecontrols/vibe-plugin-ai` meta plugin. Install the meta plugin first; this provider plugs into it.

## Upstream

- **OpenCode** — <https://github.com/sst/opencode>

## More

- npm: <https://www.npmjs.com/package/@vibecontrols/vibe-plugin-ai-opencode>
- Source: <https://github.com/BurdenOff/vibe-plugin-ai-opencode>
- Plugin contract / SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- Plugin catalogue: <https://vibecontrols.com/plugins/ai-opencode>

<!-- VIBECONTROLS_OSS_BODY_END -->

<!-- VIBECONTROLS_OSS_FOOTER_START -->

---

## About VibeControls

**VibeControls** is the agentic engineering mission control for AI-native teams. Vibe-plugins extend the VibeControls agent with new providers, tools, sessions, tunnels, storage backends, and security stages.

- Website: <https://vibecontrols.com>
- Documentation: <https://docs.vibecontrols.com>
- Plugin SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- All plugins: <https://github.com/BurdenOff?q=vibe-plugin-&type=all>

## Credits

This plugin builds on the following upstream open-source projects. All trademarks and copyrights remain with their respective owners.

- **OpenCode** — <https://github.com/sst/opencode>

## License

Released under the [MIT License](./LICENSE).

Copyright (c) 2026 Burdenoff Consultancy Services Private Limited, Algoshred Technologies Private Limited, and all its sister companies.

Maintainer: **Vignesh T.V** — <https://github.com/tvvignesh>

**Note**: this plugin is open source under MIT. The `@vibecontrols/agent` runtime that loads and orchestrates plugins is **closed source** and proprietary to Burdenoff Consultancy Services Pvt. Ltd. If you want a fully self-hostable agent, please open an issue or contact the maintainer.

<!-- VIBECONTROLS_OSS_FOOTER_END -->

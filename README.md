<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/brand/mikka-icon-dark.svg">
  <img src="public/brand/mikka-icon-light.svg" alt="Mikka" width="112">
</picture>

# Mikka

### The AI lead for ambitious work.

Every agent, from laptop to cloud, working as one team.

[Mikka](https://aspectlylabs.com/mikka) · [Open the app](https://app.aspectlylabs.com/mikka) · [Documentation](https://aspectlylabs.com/mikka/docs) · [Quickstart](https://aspectlylabs.com/mikka/docs/quickstart) · [Pricing](https://aspectlylabs.com/pricing)

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
[![LINUX DO](https://img.shields.io/badge/LINUX%20DO-Community-FFB003)](https://linux.do)
[![SPONSORED BY E2B FOR STARTUPS](https://img.shields.io/badge/SPONSORED%20BY-E2B%20FOR%20STARTUPS-ff3001?style=for-the-badge&labelColor=black)](https://e2b.dev/startups)

**English** · [简体中文](README.zh-CN.md)

</div>

Mikka runs Claude Code and Codex on isolated cloud machines, connects them with the agents running on your own computers, and keeps every session in one chat with a Coordinator. Bots coordinate the work for Claude Code, Codex and supported Cursor runners; agents execute it.

Describe a task to a bot. Mikka dispatches coding work to agents on your Mac, Linux machine, SSH server or an eligible cloud sandbox, then brings their progress, questions and results back into one place. Use it in a browser or the desktop app.

## Get started

**Mikka Cloud.** [Open the app](https://app.aspectlylabs.com/mikka), create an account and start using Mikka. Follow the [Quickstart](https://aspectlylabs.com/mikka/docs/quickstart) to get set up.

**Community self-hosting.** The community maintains self-hosting. Mikka runs on your own Linux host with Docker, PostgreSQL and LiteLLM. Use the bundled PostgreSQL server, or choose managed PostgreSQL (**[Neon recommended](docs/self-hosting.md#managed-postgresql-neon-recommended)**; other compatible providers also work). Follow the [self-hosting guide](docs/self-hosting.md) and download the matching Compose file and LiteLLM files. Configure its model aliases, upstream credentials and `MIKKA_LITELLM_MASTER_KEY` before starting.

With bundled PostgreSQL:

```sh
docker compose up -d --wait
```

With Neon, configure the pooled and direct connection URLs in your private `.env`, then run `docker compose -f docker-compose.neon.yml up -d --wait`. This variant starts no PostgreSQL container.

The server deployment does **not** install a separate copy of the official UI. Connect an official client to your server. See [Client and source availability](#client-and-source-availability) before choosing self-hosting.

**Already use Claude Code?** Connect Mikka as an MCP server:

```sh
claude mcp add --transport http mikka https://app.aspectlylabs.com/mikka/api/mcp
```

This registers Mikka in Claude Code and uses browser-based OAuth sign-in. You need access to the Mikka server; the command does not install the Mikka daemon or run a coding task. See the [MCP guide](docs/mcp.md) for other clients and tools.

## What Mikka does

- **Coordinates work.** The built-in Coordinator and bots you create turn requests into tasks, clarify ambiguous instructions and dispatch work to coding agents.
- **Runs where your work lives.** Connect your own computers and SSH servers through the Mikka daemon, or use a configured cloud execution environment. Eligible parallel coding runs use isolated Git worktrees or task sandboxes.
- **Keeps work reviewable.** Follow task progress, answer agents' questions, inspect run results and review eligible pull requests through Factory's checks and acceptance flow.
- **Provides cloud desktops.** On configured Mikka Cloud accounts, bots can use a desktop you can watch, take over and hand back. Direct E2B access uses the owner's own key.
- **Works with existing tools.** Reach Mikka from Claude Code or Codex through MCP, or from Telegram and Slack. Connected-app actions follow the workspace's access level for each app.
- **Authorizes at the workspace.** The workspace is the only authorization surface: admins allow, disable or make each MCP server read-only, and allow each device. A bot has no permission settings, no allow/ask/deny layer and no per-action approval.
- **Bring your own subscriptions.** Use your existing Claude or ChatGPT/Codex subscription with supported coding agents. Model API keys are also supported where applicable.
- **Supports personal and team work.** Tasks, bots and activity can be organized across personal and team workspaces, with access controls for connected resources.

Availability depends on deployment configuration, connected services and feature flags. Planned work is tracked in [GitHub Issues](https://github.com/alexj11324/Mikka/issues), not represented here as shipped functionality.

## How it works

1. **Describe the work.** A bot turns your request into a task and asks for clarification when needed.
2. **Dispatch an agent.** Mikka selects a configured execution location and starts the coding run.
3. **Follow along.** The agent reports progress or questions; you can respond when it needs input.
4. **Review the result.** Factory applies the checks required for the task, sends failed work back for fixes and presents eligible code changes for acceptance. An authorized acceptance can merge the PR using your connected GitHub account.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/task-flow-dark.svg">
  <img src="docs/assets/task-flow-light.svg" alt="Mikka task flow: triage, agent execution, review, fixes, acceptance and follow-up monitoring.">
</picture>

For definitions of bots, agents, tasks, threads and runs, see the [glossary](docs/design/glossary.md).

## Client and source availability

The browser and Electron desktop clients share one product UI and connect to Mikka Cloud or a self-hosted server. [Native mobile](docs/design/mobile.md) is archived.

This repository includes the server, daemon and desktop shell. The shared interface is developed in [Mikka-frontend](https://github.com/aspectly-labs/Mikka-frontend). **Official web and desktop builds also use private UI components** that are not distributed here. A build from the public source alone is therefore **not the complete official web or desktop UI**. The self-hosted image serves installation status, sign-in and authorization pages. Open the official client, choose **Change** under the server name, and enter the HTTPS address shown by your installation.

Read [UI source boundaries](docs/ui-overlay.md) and [self-hosting](docs/self-hosting.md) for what can be built, deployed and connected. Source implementation and production availability are verified separately under the [acceptance policy](docs/acceptance.md).

## Development

The repository uses Node.js 24.x and pnpm 10.34.3. To install dependencies and run the source checks in a prepared development environment:

```sh
pnpm install --frozen-lockfile
pnpm check
```

For a runnable local environment with an isolated PostgreSQL database, follow the [cloud Linux bootstrap](docs/local-bootstrap.md) and [development workflow](docs/dev-workflow.md). Do not commit credentials; the project uses Infisical for development secrets.

**Core stack:** React, Vite, Hono/Nitro, Vercel AI SDK and Workflow, PostgreSQL/Drizzle, Electron, Expo and the Mikka daemon. See the [documentation index](docs/README.md) for architecture, integrations, CI, deployment and runtime details.

## Documentation

- [Quickstart](https://aspectlylabs.com/mikka/docs/quickstart) — get started with the official app.
- [Self-hosting](docs/self-hosting.md) — run your own server and connect clients.
- [MCP integration](docs/mcp.md) — operate Mikka from other agents and tools.
- [Documentation index](docs/README.md) — architecture, setup, security and operations.
- [Contributing](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) — contribution and coding-agent rules.

## Open source and licensing

The public source is licensed under [AGPL-3.0-only](LICENSE). Modified versions offered as network services are subject to the AGPL's source-availability obligations. Third-party components retain their own licenses; see the [third-party notices](packages/daemon/THIRD_PARTY_NOTICES.md).

Commercial licenses are available from Aspectly Labs at [legal@aspectlylabs.com](mailto:legal@aspectlylabs.com). Contributors retain copyright in their work and grant the additional licensing rights described in [CONTRIBUTING.md](CONTRIBUTING.md#license).

## Acknowledgements

<p>
  <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/openai-mark-dark.svg">
      <img src="docs/assets/openai-mark-light.svg" alt="OpenAI logo" width="32" height="32">
    </picture>
  <strong>OpenAI · Codex for Open Source</strong>
</p>

Mikka is proudly developed with support from the [Codex for Open Source](https://openai.com/form/codex-for-oss/) program.

<a href="https://neon.com">
  <img src="docs/assets/neon-logo.svg" alt="Neon" width="160">
</a>

Thanks to [Neon](https://neon.com) for supporting Mikka through the Neon Open
Source Program.

<a href="https://e2b.dev/startups">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/e2b-for-startups-dark.svg">
    <img src="docs/assets/e2b-for-startups-light.svg" alt="E2B for Startups" width="151" height="32">
  </picture>
</a>

Thanks to [E2B](https://e2b.dev) for supporting Mikka through
[E2B for Startups](https://e2b.dev/startups). E2B's sandboxes let Mikka run many
agents side by side on isolated cloud machines, so we can focus on the product
instead of the infrastructure.

## License

Mikka is copyright © 2026 Aspectly Labs and licensed under
[AGPL-3.0-only](LICENSE). Third-party components keep their own licenses; see
[`packages/daemon/THIRD_PARTY_NOTICES.md`](packages/daemon/THIRD_PARTY_NOTICES.md).

Commercial licenses for use without the AGPL's obligations are available from
Aspectly Labs: [legal@aspectlylabs.com](mailto:legal@aspectlylabs.com).

If you run a modified version of Mikka as a network service, the AGPL requires
you to offer its users the source code of your version.

## Contributing

Contributions are welcome. Read [`CONTRIBUTING.md`](CONTRIBUTING.md) first.
Contributors keep the copyright in their work and license it under
[AGPL-3.0-only](LICENSE); by submitting it they also allow Aspectly Labs to
offer it under other terms, including commercial licenses. There is no form to
sign. The terms are in [`CONTRIBUTING.md`](CONTRIBUTING.md#license).

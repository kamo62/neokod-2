# Neokod v2

Neokod is a self-hosted coding-agent workbench. Add a local Git project, open a thread with a prompt, run a coding agent in an isolated Git worktree, and send follow-up turns on the same session. Auto Mode queues selected Jira tickets or admits work from saved filters. Both workflows use the same host, journal and Git evidence.

## Start here

1. Read the [product spec](docs/spec.md) for the product scope, UI, providers and ordered backlog.
2. Read the [first build plan](docs/first-build.md) for the manual, prompt-driven Threads build and its acceptance checks.
3. Follow [AGENTS.md](AGENTS.md) for project conventions and verification.

The local build includes Codex App Server using the host's existing sign-in and a Scripted ACP fixture provider for offline verification. Auto Mode can run against built-in fixture tickets or a host-configured Jira Cloud connection.

## Run locally

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
bun run start
```

By default `bun run start` binds strictly to `http://127.0.0.1:4173`, registers a local fixture Git repository under `.neokod-data/fixture-repo`, and stores durable SQLite state and host-owned project config under `.neokod-data/` (override with `NEOKOD_PORT` and `NEOKOD_DATA_DIR`, or pre-allow additional local repos via `NEOKOD_ALLOWED_REPO_ROOTS`).

## Try Auto Mode

Start with `NEOKOD_AUTO_FIXTURE=1 bun run start`. Open **Auto Mode**, select the fixture repository and Scripted ACP for both roles, and use Jira project `DEMO` with status `Ready`. Preview saved filter `1` or queue `DEMO-1` and `DEMO-2` explicitly. The queue links each ticket to its thread and commit evidence.

For Jira Cloud, set `NEOKOD_JIRA_URL`, `NEOKOD_JIRA_EMAIL` and `NEOKOD_JIRA_API_TOKEN` in the host environment.

## Source control

Open **Pull requests** in the sidebar and choose a repository to browse up to 30 open pull requests from its Git origin. Drafts published by Neokod link back to their thread evidence. If the PR head has moved since publication, the list flags it. Public GitHub repositories can be listed without a token. For private GitHub repositories set `NEOKOD_GITHUB_TOKEN`. For Azure DevOps Services set `NEOKOD_AZURE_DEVOPS_PAT`. Open a pull request in its provider to comment or merge.

In a thread, **Changes** opens the file review with a searchable navigator, collapsible patches and browser-local Viewed marks for the current diff. **Checks & review** shows the recorded checks and candidate evidence. Use the composer’s provider and model control to pick a live model or the offline fixture. Follow-ups can change models within the existing provider session. Provider readiness is in **Settings**.

With live Jira configured, opt a project into draft publication after its checks and review pass.

| Provider | Publication destination | Registered Neokod project ID | Host API credential |
| --- | --- | --- | --- |
| GitHub.com | `NEOKOD_GITHUB_REPOSITORY` (`owner/repo`) | `NEOKOD_GITHUB_PROJECT_ID` | `NEOKOD_GITHUB_TOKEN` |
| Azure DevOps Services | `NEOKOD_AZURE_DEVOPS_REPOSITORY` (`organisation/project/repository`) | `NEOKOD_AZURE_DEVOPS_PROJECT_ID` | `NEOKOD_AZURE_DEVOPS_PAT` |

Set the credential to allow repository reads and draft creation for the target repo. Git push authenticates through the host credential helper. Set one publication destination per Neokod project. In Auto Mode, select that project and opt in when creating the policy. Live Jira and draft publication on both providers still need pilot verification.

## Later milestones

Follow the [release checklist](docs/spec.md#first-release-acceptance) for the remaining provider setup, usage, workspace and remote-client work. Release versioning is defined in the [spec](docs/spec.md#versioning).

## Licence

[MIT](LICENSE)

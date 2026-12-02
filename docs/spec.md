# Neokod v2 product spec and backlog

Reference review dated 2 December 2026. This is a greenfield TypeScript project with its own implementation, tests and documentation.

## Versioning

Neokod v2 uses `v0.1.<build-date>` for release versions. Keep the assigned build date across builds and change it only when the project owner explicitly requests an update.

## What Neokod should do

Neokod is a self-hosted coding-agent workbench for an engineer or platform team. It runs agents and works with repositories on a machine the operator controls. The same work can be opened on a desktop browser, a laptop or a phone. The core is the orchestration engine that turns work into a traceable result.

The first usable release should support the everyday T3 Code workflow: add a project, open a thread with your chosen agent, work in a Git checkout or worktree, inspect changes and review them from another device. Use the [first release checklist](#first-release-acceptance) for handover. [T3 Code threads](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/docs/user/thread-sidebar.md) · [T3 Code terminal](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/docs/user/terminal.md)

The first product release has six built-in integrations: **OpenCode, Claude Code, Codex, Antigravity, Muse Code and Pi**. Other agents can be added through the ACP Registry or a custom ACP command.

**Threads** are for work you want to drive yourself. Open a repo, pick an agent and model, then give it a prompt or attach a Jira ticket. You can talk to the agent, follow its tool calls and changes, answer prompts, stop work and review the result. An implementer and reviewer can run as separate sessions with distinct profiles. The thread shows their work together.

**Auto Mode** is the successor to Symphony Mode. Give Neokod one or more Jira ticket keys for a one-off run, or connect a saved filter for recurring intake. Set the repository, profiles, checks and stopping rules once. Auto Mode picks up eligible tickets, implements them in isolated worktrees, runs checks and sends the result to a review agent. Each ticket gets a thread, so you can see what it is doing, give it direction or take over. You can enable draft PR creation after the configured checks and review pass. A human owns the merge.

Manual Threads are the primary workflow. The owner prioritised delivering Threads and Auto Mode together in the initial local build. Both use the shared run engine, provider profiles, review view and PR publisher.

For example, a team can tell Neokod to take tickets from its Jira **Ready for Agent** filter, work on two at a time, use OpenCode for implementation and Claude Code for review, and leave a draft PR for each result that passes. Tickets that need input land in **Needs attention** with a reason. You can open the ticket’s thread from your phone without restarting work on the host.

## What to take from the references

The review covered the T3 Code Nightly and GitHub Copilot desktop interfaces on macOS, T3 Code and Synara source, and Synara’s published workspace screenshots. Source links pin the revisions inspected. Neokod’s integration and remote-access behaviour still need runtime checks on supported hosts.

| Area | T3 Code | Synara | Neokod decision |
| --- | --- | --- | --- |
| Agent integration | Dedicated providers coexist with a shared ACP runtime and registry. The Providers screen is scoped to an environment and shows instance status, runtime, environment variables and model preferences. [Provider settings source](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/apps/web/src/components/settings/ProviderSettingsPanel.tsx) · [ACP guide](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/docs/user/providers-acp.md) | Its registry gives Claude and OpenCode provider-specific adapters alongside ACP for Devin. [Provider registry](https://github.com/Emanuele-web04/synara/blob/240c05506a672fc4a31b064e8679309fce7669eb/apps/server/src/provider/Layers/ProviderAdapterRegistry.ts) | Six built-in providers with their own setup, health and capabilities. Other agents use the ACP Registry or a custom ACP command. |
| Threads and durable work | The orchestrator appends events and has a separate client projection of the thread. [Event store](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/apps/server/src/orchestration-v2/EventStore.ts) · [Client projection](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/packages/client-runtime/src/state/orchestrationV2Projection.ts) | The agent gateway stores operations, detects request replays and conflicts, and has a startup recovery path. Its reconnect design uses a sequence cursor. [Operation repository](https://github.com/Emanuele-web04/synara/blob/240c05506a672fc4a31b064e8679309fce7669eb/apps/server/src/agentGateway/Layers/AgentGatewayOperationRepository.ts) · [Reconnect design](https://github.com/Emanuele-web04/synara/blob/240c05506a672fc4a31b064e8679309fce7669eb/docs/connection-recovery.md) | The host records commands and events. Threads and Auto Mode use the same run records, recovery rules and projections. A second device connects to the existing run. |
| Usage | The usage service deduplicates observations. Its docs describe provider coverage, transcript scanning and API-equivalent cost estimates. [Usage service](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/apps/server/src/usage/UsageService.ts) · [Usage guide](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/docs/user/usage.md) | Claude usage handling derives increments from cumulative provider results. Analytics keep track of unpriced coverage. [Claude usage](https://github.com/Emanuele-web04/synara/blob/240c05506a672fc4a31b064e8679309fce7669eb/apps/server/src/provider/claudeResultUsage.ts) · [Usage statistics](https://github.com/Emanuele-web04/synara/blob/240c05506a672fc4a31b064e8679309fce7669eb/apps/server/src/usageAnalyticsStats.ts) | Attribute usage to each role, attempt, ticket and model. Show what the provider reported, what was estimated and where data is unavailable. |
| Remote access | Host connection options include direct/Tailscale routes and T3 Connect. [Remote access guide](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/docs/user/remote-access.md) | Its Cloudflare path uses a connector on the host and managed account services for remote access. [Cloudflare remote design](https://github.com/Emanuele-web04/synara/blob/240c05506a672fc4a31b064e8679309fce7669eb/docs/cloudflare-remote.md) | Let the operator choose their own Tailscale Serve route or their own Cloudflare Tunnel and Access application. Neither setup requires a T3 Cloud or Synara account. |

GitHub Copilot’s desktop app provides the reference for starting from an issue, seeing the plan alongside the session and following the work through to PR review. Neokod applies that pattern to Jira, its own run stages and the operator’s choice of agents. [Copilot desktop sessions](https://docs.github.com/en/copilot/how-tos/github-copilot-app/agent-sessions) · [Copilot desktop overview](https://github.blog/changelog/2026-06-17-github-copilot-app-generally-available/)

The archived Neokod API references already document the Symphony workflow configuration, polling, Jira pagination and issue IDs, plus typed workflow controls and dispatch. Use them when building Auto Mode. The old dispatch input carries the work item ID. The new engine’s shared admission contract adds command identity, the pinned issue revision and a durable run receipt. [Symphony architecture](https://github.com/kamo62/neokod/blob/f2ad1498d47ffe9c76c6069f04e56fee206cfc74/docs/architecture/symphony.md) · [Jira integration notes](https://github.com/kamo62/neokod/blob/f2ad1498d47ffe9c76c6069f04e56fee206cfc74/docs/integrations/symphony-jira.md) · [Symphony RPC definitions](https://github.com/kamo62/neokod/blob/f2ad1498d47ffe9c76c6069f04e56fee206cfc74/packages/contracts/src/symphony.ts#L43)

## 1. Shared run lifecycle and Auto Mode

Start from a prompt or select a Jira issue with a read-only Jira connection. Show the issue snapshot, local repo, target branch, agent profiles and checks before the operator starts the run. Use the same entry point when Auto Mode is added.

### Run and recover

1. **Admit.** Record the Jira site and stable issue ID, displayed key, issue revision or fingerprint of relevant fields, repo and target, base commit, policy revision, and provider profiles. Persist the active claim, run, thread link and dispatch intent together before acknowledging the command. Replayed command IDs resolve to their stored receipts before checking the current issue. Record a receipt pointing to the existing active run for each competing valid request for the same issue. A new attempt has its own identity and a reason.
2. **Implement.** Start in a per-attempt Git worktree. Build context from the approved issue snapshot and repository guidance. Policy controls which repo, providers, tools and publication actions are available. Record the attempted dispatch separately from evidence that the provider started. An ad hoc thread attached to the same Jira issue remains useful for discussion. Starting another managed implementation goes through the same claim.
3. **Check and review.** Run the repo’s configured checks against a clean candidate commit, using a separate checkout if needed. Store command IDs, exit codes and logs with the commit. Give the reviewer the issue snapshot, base/candidate diff and check results. Record the reviewer’s outcome against that commit. If the implementer changes the code, the new commit gets its own checks and review.
4. **Finish or stop.** Show ready for review, draft PR opened, needs attention, failed, cancelled, or outcome unknown with a reason. A failed check or reviewer request for changes can trigger a bounded fix cycle if configured. A tool approval, conflicting mapping or materially changed ticket goes to a person. Material changes to scope or eligibility are rechecked before launch and before external publication. A changed running ticket is flagged against the original snapshot for the operator to resolve.
5. **Recover.** On restart, process queued work and reconcile interrupted stages using persisted worker, session, worktree and PR evidence. If the process might have started or an external action might have happened, keep the claim and active slot, show the uncertain state and look for positive evidence before starting a replacement. Release the claim and slot when the pipeline finishes with a known outcome. Late events are attached to their original attempt. Only the current attempt can advance the run.

### Auto Mode setup and queue (N18)

- Add Jira ticket keys or select a saved Jira filter. For a recurring policy, show the filter, matching issue count and sample matches before enabling it. A one-off list starts when the operator queues it. An enabled filter admits eligible work on subsequent polls without per-ticket approval.
- Choose the local repository, target branch, allowed projects and statuses, implementation and review profiles, and named checks defined for the repo. Support explicit issue-to-repository mappings. If two policies disagree about the repository for an issue, hold it and show both mappings. Start with one repo per ticket.
- Set concurrency, run time limit, retry limit, and what the workflow is allowed to publish. Start with one active ticket by default. Use the saved filter’s ordering, with stable issue ID as a tie-breaker. Pause stops new admissions and leaves active runs visible. Stop acts on an individual run. Provide a dry run showing what would queue, what would be skipped and why.
- Use the existing read-only Jira connection and issue adapter. Poll the enhanced JQL search endpoint with pagination. Treat search results as discovery and refresh the issue fields used for eligibility before launch. Back off on rate limits or outages. Overlapping filters and manual starts share the same issue claim. Polling an unchanged completed ticket leaves its result in place. [Jira Cloud issue search](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/) · [Jira search consistency](https://developer.atlassian.com/cloud/jira/platform/search-and-reconcile/)
- Show matched, skipped, queued, running, needs attention and completed work. The queue offers bulk selection, recurring filter setup and dry-run preview.
- A thread with the ticket snapshot, current stage, provider/model, prompts that need a response, logs, running worktree, check evidence, review findings and PR link. A diff and commit ID show precisely what was checked.
- A visible reason for every hold, with an available action such as supply input, correct mapping, resume the same attempt or start a new attempt. An interrupted connection on a phone or browser leaves the host run active.

Auto Mode acceptance: an enabled filter admits two eligible issues with a concurrency limit of one. Repeated polls, overlapping filters, a concurrent manual start and a host restart converge on one linked run per issue. Pause prevents new admissions. A failed check or stale issue revision holds delivery, and a successful run opens one draft PR when enabled.

## 2. Threads and provider integrations

### Built-in providers

First-class means a dedicated card in Settings, a guided host setup, its own provider instances, health and model discovery, and a live acceptance test. The provider adapter owns the transport. The orchestrator works with the same session and event contract across all six.

| Provider | Integration to build | Setup and behaviour to prove |
| --- | --- | --- |
| OpenCode | Local OpenCode service through its SDK. [Reference runtime](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/packages/provider-opencode/src/server/OpenCodeRuntime.ts) | Discover configured model providers, use the host’s OpenCode configuration, scope sessions to their worktrees and reconcile the local service on restart. |
| Claude Code | Claude Agent SDK with the Claude Code runtime. [Reference adapter](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts) | Support the host’s Claude sign-in and configured account, model/effort selection where available, tool permissions and session continuation. Normalise cumulative usage to per-run deltas. |
| Codex | Codex App Server over stdio. [Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Reference adapter](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts) | Show account readiness, models, reasoning effort, permission and sandbox settings the runtime supports. Exercise start, steer, interrupt and resume. |
| Antigravity | Google’s Antigravity CLI (agy) with its official ACP agent, connected through the shared ACP transport and a dedicated Antigravity integration. [Antigravity setup reference](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/docs/user/providers-antigravity.md) | Detect the supported binary, guide Google sign-in and report model access. Validate extra enterprise authentication methods individually before offering them. |
| Muse Code | Meta’s Muse SDK and Muse Session Protocol over stdio. [Meta SDK overview](https://dev.meta.ai/resources/blog/muse-code-new-plans-and-features) · [Reference SDK adapter](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/packages/provider-muse/src/server/sdk.ts) | Support host login and a configured Meta API key as separate options. Test model discovery, streamed activity, cancellation and how authentication or rate limits surface. Report unknown account status when the runtime cannot probe it. |
| Pi | Pi’s native stdio RPC mode and existing agent configuration. [Pi RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md) | Use Pi’s configured upstream accounts, models, extensions and skills. Test session and model selection, stop behaviour and usage reporting. Show the Pi harness and upstream model distinctly. |

### Additional ACP agents

Under **Settings → Providers → Add provider**, show built-ins and offer **ACP Registry** and **Custom ACP command**. For registry entries show compatibility and version before installation. A custom command accepts an executable and literal arguments, with an environment and optional secret references. Run the agent on the selected host. Negotiate and record the supported ACP version, use the agent’s reported session/model/permission capabilities, and display unavailable capabilities explicitly. For example, add GitHub Copilot as an agent through the registry when supported by the selected host. The Copilot desktop UI is a separate design reference. [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk) · [T3 Code ACP setup](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/docs/user/providers-acp.md)

### Common session behaviour

- Give each provider instance a stable ID. Pin the effective instance, model, configuration revision and permissions to each run step. Store the provider session ID with its thread or step and match late events to the original attempt. Offer session continuation when the integration can establish it.
- When handing work to another provider, open a new session using Neokod’s saved context and artefacts. Reviewers see a frozen commit and selected context. Existing provider login and configured access govern any upstream data sent from the host.
- Stream text, tool activity, diffs, permission prompts and outcomes. Store durable events for actions that affect execution, and retain or compact display events according to configuration. Commands carry a request ID and reject a changed payload on replay. A steering prompt or approval from a second client uses the same host session and permission decision.
- Expose the same provider picker in Threads and in Auto Mode profiles. If the chosen account or model is unavailable, show the cause on that run or policy and require an explicit profile change or a configured fallback. Auto Mode controls work intake and progression. The provider’s tool permissions control actions inside each run.

## 3. Settings

Use the T3 Code setup as the reference for navigation and behaviour. Open Settings from the main sidebar. Keep a searchable section list on the left, a scope selector and breadcrumb across the top, and section forms on the right. On a phone, use a section list followed by a detail screen. [T3 Code provider settings source](https://github.com/pingdotgg/t3code/blob/a3ec5c2e55cab78de25e364061b4d1aed190c255/apps/web/src/components/settings/ProviderSettingsPanel.tsx)

| Group | Sections and initial scope |
| --- | --- |
| Preferences | General, Appearance, Chat, Diffs & pull requests, Keybindings. Store display preferences with the client. |
| Agents | Providers, Threads defaults and execution profiles. Pick implementation and review defaults by host or project. |
| Code | Projects, Source control & issues, Worktrees. Configure repo mappings, base branches, named checks, Jira connection and cleanup policy. |
| Connections | Environments and Sharing & access. Show active host, configured routes, device access and connection diagnostics. |
| Operations | Usage, Diagnostics and Maintenance. Link to the Usage view and expose redacted diagnostics, storage/retention status and backups as they ship. |

### Providers setup

1. Select the environment. **Providers** shows the six built-ins, existing instances and a clear setup status. **Add provider** can enable a built-in, add another instance of it, install a registry agent or register a custom ACP command.
2. Open an instance to see **Status, Account, Runtime, Environment and Models**. Status shows binary availability, detected version, authentication (when observable), models, last checked time and actionable errors. Runtime exposes executable path, literal launch arguments and the provider’s home override where supported. Model controls cover favourites, default model and reasoning where available.
3. Follow provider-specific install and sign-in guidance on the execution host. The first release detects existing CLIs and supports a manual binary path. Managed install and update affordances come later where supported by the vendor. Refresh status and refresh models are explicit actions. Use host-stored credentials or secret references, mask sensitive overrides and keep them out of responses, logs and exports.
4. Allow multiple named instances of one provider, such as two Codex accounts or Pi profiles with separate upstream settings. Show the effective scope and inherited values. Confirm on the plan preview which instance and model will run. Changing settings affects new runs. Existing runs keep the configuration they started with.
5. Set project defaults and Auto profiles from the same provider instances. Changes on one client are reflected on another for that host. Disabling an instance blocks new work from using it and clearly flags policies pinned to it. Show a separately labelled stop action for in-flight work.

## 4. Workspace and review UI

Use the project and thread navigation density of **T3 Code**, the collapsible split workspace of **Synara**, and the issue-to-plan-to-PR workflow in **GitHub Copilot**. Build with original Neokod styling and components. [Synara split workspace](https://github.com/Emanuele-web04/synara/blob/240c05506a672fc4a31b064e8679309fce7669eb/assets/prod/readme-split-view-dark.png) · [Synara review workspace](https://github.com/Emanuele-web04/synara/blob/240c05506a672fc4a31b064e8679309fce7669eb/assets/prod/readme-workspace-light.png) · [Copilot desktop sessions](https://docs.github.com/en/copilot/how-tos/github-copilot-app/agent-sessions)

| Surface | What it should do |
| --- | --- |
| Left sidebar | Put **New thread**, **Threads**, **Pull requests** and **Usage** near the top. Add **Auto Mode** with N18. Group threads by repo, with search and status. Show the connected host and Settings in the sidebar. A **Needs attention** indicator takes you to the work that is waiting for you. |
| Thread | Keep the conversation and composer central. Header shows repository, worktree, branch, provider/model and run status. Composer offers provider, model, effort and permission controls where supported. Collapse routine tool output while keeping plans, approval prompts, failures and reviewer findings visible. |
| Workspace dock | Open **Plan**, **Changes** and **Checks & review** alongside the conversation. Plan shows acceptance criteria and steps. Changes shows a file tree, diff and exact candidate commit. Checks & review shows check evidence, reviewer findings and PR status. Include a file viewer and a terminal scoped to the thread's checkout or worktree. Browser preview can follow the first release. |
| Auto Mode | Start from a filter or selected tickets. Show matches, skip reasons and the intended repo/agent/check choices on preview. Use a compact queue grouped by state with pause, retry and handover actions. Clicking a run opens its thread with the Jira snapshot and stage timeline in context. |
| Review and PR | Open from the thread, Auto result or PR list into the same commit-based review view. Show Jira context, changed files, failing or passing checks, review findings and the draft PR link. Mark changed or pending evidence before enabling the next action. |
| Phone and narrow screens | Default to a single pane with access to the same Plan, Changes and Review views. Offer approvals, steering, stop and review from the thread without requiring the desktop view. Preserve thread position when reconnecting or switching panes. |

Interactive workflow acceptance: open a thread from a project, select and start a Jira issue, and go from plan to diff to checks and draft PR evidence without losing the conversation. On a phone, an approval and the updated stage must refer to the same running thread as on desktop.

## 5. Usage and limits

- Start with time, turns and usage received while Neokod runs the session. Attribute observations to provider instance, model, thread, issue, step and attempt. Measure implementer and reviewer separately. Distinguish incremental readings from cumulative snapshots, handle counter resets and deduplicate observations on reconnect or replay.
- Show input, output, cache and other token types when reported. Preserve absent fields as unavailable. Show API-equivalent estimates with pricing source and date. Provider-reported cost, estimated cost and subscription billing are different fields. Make any displayed totals show their data coverage.
- Add provider account limits/reset times later where the provider exposes them reliably. Separate account-wide limits from ticket usage and deduplicate shared accounts only when the adapter can establish the identity. Any optional historical import should be opt-in and deduplicated with live observations. Budget rules use available, trustworthy metrics and show which limits can be enforced.

## 6. Hosting and multiple clients

One owner-host service with a local SQLite database, project allowlist, Git worktrees and provider processes. Implement the engine as a TypeScript package. Keep the API, scheduler and UI thin. Deliver a responsive web client first so desktop, laptop and phone can use the same interface. A thin desktop shell can come later. The host remains the source of truth even when all clients close.

- **Local:** loopback binding for first-run setup and the local client.
- **Tailscale:** expose the loopback app through Tailscale Serve over HTTPS. Access comes from the operator’s tailnet policy and Neokod’s own app session. [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)
- **Cloudflare:** this spec takes “Cloudflare Connect” to mean the operator’s named Cloudflare Tunnel, hostname and Access policy, with the origin on loopback. Validate the Access assertion at the connector or origin and require a Neokod app session for access to projects and commands. Use the same HTTPS origin for the web UI and API. [Self-hosted Cloudflare Access apps](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) · [Access assertion validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
- **Sync:** HTTPS commands and a WebSocket event feed with a persisted cursor. On reconnect, replay missing events or fetch a fresh snapshot if the cursor has aged out. A dropped stream does not resubmit commands. Check access on connection, on commands and when sessions expire or are revoked. Test both routes with two clients and forced disconnects. [Cloudflare WebSockets](https://developers.cloudflare.com/network/websockets/)
- **Later:** per-project viewer, operator and approver roles, audit export and separate worker machines. Multi-host execution needs one authority for Jira admission and worker ownership. A second browser or desktop client is a connection to the existing host.

## 7. Build backlog

| ID | Work | Done when |
| --- | --- | --- |
| N01 | Durable commands and event journal | Same command and payload returns the original receipt after restart. A changed payload with the same command ID conflicts. Each state transition commits with its journal event. |
| N02 | Project configuration and shared run admission | Host-owned local Git project registry and durable thread/run admission. Later milestones extend the same admission contract with Jira issue preview, explicit ticket selection and Jira claim management. |
| N03 | Provider session adapters | Real Codex App Server stdio adapter (probe, model list, thread start/resume, turn streaming and confirmed interrupt) alongside a shared scripted ACP stdio adapter using the pinned SDK. Capability differences are visible; disconnect, cancellation and restart map to supported outcomes without fabricating session state. |
| N04 | Worktree, diff and check evidence | Each thread runs in an isolated per-thread Git worktree with pinned base commit. Inspect exact worktree diff and run configured named checks with stored exit codes and logs. Later milestones extend this with automated reviewer verdict gating and candidate invalidation for Jira/Auto Mode runs. |
| N05 | Threads and review UI | First build delivers the manual, prompt-driven responsive browser workspace: select or add a host-configured local Git project, create a thread with a prompt, stream persisted conversation and progress, send follow-up prompts on the same provider session, stop with confirmed outcome, reopen across reload and inspect worktree diff, check evidence and declared provider capabilities. Later milestones add a file viewer and thread-scoped terminal. |
| N06 | Six built-in provider integrations | Complete N06a–N06f. Each passes the same benign fixture through a Thread and a configured run profile. Record installed version, model discovery, permissions, streaming, cancellation, resume and available usage for each supported host. |
| N07 | Per-run usage | Usage is attributed to the correct role, ticket and model. Replaying updates changes no totals. Cache and cost are shown when available and missing fields remain unavailable. |
| N08 | Live Jira Cloud for Threads | Browse and select tickets from a test project, follow pagination, refresh selected issue details before launch and handle rate limits. |
| N09 | SCM and draft PRs | Detect GitHub.com and Azure DevOps Services from the project origin, show open PRs and link to the provider for review and merge. Opt-in, check- and review-gated draft PRs use one configured destination per project. Lost acknowledgements reconcile against the persisted destination and attempt branch. Optional Jira writeback links the same PR. |
| N10 | Responsive multi-client sync | First build delivers same-origin loopback HTTP/WS cursor catch-up for multiple browser tabs on one host. Full N10 extends this to multi-device live steering, approvals and session sync across remote routes. |
| N11 | Tailscale host access | Operator can connect a second device outside the LAN over their tailnet. Access is revoked as expected and active host work survives a disconnect. |
| N12 | Cloudflare Tunnel and Access | A second device can use the operator’s hostname and log in through Access. HTTP and WebSocket paths enforce access, sessions expire correctly and reconnect continues the same thread. |
| N13 | Usage depth | Add account quotas and optional history where supported. Preserve task attribution, deduplicate overlapping observations and show coverage. |
| N14 | Team operation | Project roles and approvals, restricted repository mappings and run/audit export work with multiple users. Validate worker ownership before adding a second execution host. |
| N15 | Additional SCMs and client shells | Add other SCMs, such as GitLab, when a pilot needs them. Add an installable or desktop client after the responsive client workflow is established. |
| N16 | T3-style Settings and provider setup | Ship the grouped navigation, host scope, six setup cards, model preferences and named instances. Verify provider setup from a fresh host config and effective settings from a second client. |
| N17 | ACP Registry and custom agents | Install a compatible registry agent and configure a custom stdio command through Add provider. Surface protocol version, permissions and session capabilities in Threads and run profiles. |
| N18 | Auto Mode | Use the existing Neokod Symphony API references to add Jira key batches, recurring filters, eligibility, scheduling and the queue. Pass the Auto Mode acceptance cases through the shared dispatcher, review and PR flow. |

Deliver prompt-driven Threads and Auto Mode in one local browser build. Codex App Server supports live manual work, and Scripted ACP and fixture Jira exercise the shared engine, issue admission and automated checks and review. Live Jira and GitHub and Azure DevOps draft publication require configured pilot projects and service verification (N08, N09, N18). Complete the full first release with the remaining built-in providers (N06), per-run usage (N07), host-scoped Settings (N16), ACP Registry and custom commands (N17), file viewer, terminal and remote multi-client access (N10 to N12). N13 to N15 extend the workbench after the first release.

| ID | Integration ticket | Specific acceptance |
| --- | --- | --- |
| N06a | OpenCode | Host model discovery and worktree-scoped SDK session. |
| N06b | Claude Code | Tool approval and resumed SDK session, with cumulative usage converted once. |
| N06c | Codex | App Server event mapping, steering/interrupt and effective settings for a named account. |
| N06d | Antigravity | Google sign-in and model discovery through the built-in ACP-backed card. |
| N06e | Muse Code | Host account/key setup, MSP session recovery and a readable rate-limit or login error. |
| N06f | Pi | RPC session and steering, with the Pi harness, upstream provider and selected model displayed separately. |

## 8. First build and verification

**20 to 30 hour target for the manual, prompt-driven Threads milestone.** Deliver a usable local responsive browser workbench over the reusable durable engine and thin loopback HTTP/WS cursor host. Register and select local Git projects through host-owned configuration, start a thread from a prompt, run one real installed provider (Codex App Server when installed and signed in) alongside honestly labelled scripted ACP fixture peers, stream persisted conversation and progress in an isolated Git worktree, send follow-up turns on the same provider session where supported, stop with confirmed status, reopen after reload, and inspect worktree diffs, check logs and declared capabilities. See the [first-build plan](first-build.md) for the exact scope, test matrix and verification evidence.

| Session | Hours | Deliverable |
| --- | --- | --- |
| 1 | 4 to 6 | SQLite durable command receipts, event cursor journal, host-owned local Git project registry and isolated Git worktree manager. |
| 2 | 5 to 8 | Real Codex App Server stdio adapter (probe, models, thread start/resume, turn streaming, confirmed interrupt) and scripted ACP stdio fixture adapter over pinned SDK. |
| 3 | 5 to 8 | Thread/turn orchestration engine: durable prompt admission, replay-before-refresh, follow-up session continuation, confirmed stop, worktree diff and named check execution, fail-closed restart recovery and stale turn isolation. |
| 4 | 6 to 8 | Thin same-origin loopback HTTP/WS host with cursor catch-up and cross-origin mutation denial, responsive Threads browser workspace, automated tests (including real kill/restart) and live Codex plus browser verification. |

### Acceptance cases

1. Select or add a local Git project through host-owned configuration, create a thread with a prompt, and run a turn in an isolated per-thread Git worktree. Observe streamed conversation and progress persisted in SQLite, with a persistent thread URL that reopens the same thread after reload.
2. Send a follow-up prompt on the same thread and confirm it continues on the same recorded provider session where supported, preserving prior turns and worktree changes.
3. Inspect the exact worktree diff against the pinned base commit, run the project's named check against the thread worktree, and inspect check exit code, command ID and logs alongside declared provider capabilities (honestly distinguishing live Codex App Server from scripted ACP fixture peers).
4. Stop an active turn and confirm the thread reports cancelled only after provider interruption/termination is confirmed. Verify late events from an older turn cannot advance a newer turn.
5. Verify durable command replay (same command ID and payload returns original receipt; changed payload conflicts), fail-closed recovery on real host kill/restart during an uncertain launch (retaining state as Outcome unknown without silently launching a replacement), two-tab WebSocket cursor reconnect without duplicating commands, narrow viewport usability and cross-origin mutation denial.
6. Run a real benign smoke test against the installed Codex App Server on a temporary Git fixture repository (or record the exact live gap if unavailable), while keeping automated CI tests deterministic with scripted ACP peers.

## First release acceptance

Complete this checklist on the build that will be handed over. It covers N01–N12, N16 and N17. The release is a responsive web workbench with one self-hosted execution machine. The operator can use either supported remote access route. Verify both routes before documenting them as supported. Verify Auto Mode against its N18 acceptance in addition to the interactive release checks.

- [ ] **Release build (N01–N04).** Install from the lockfile in a clean checkout. Run type checks and the full test command, including the [first-build acceptance cases](first-build.md#demonstration-and-checks). Build the release and start that build using the README.
- [ ] **First run (N05, N16).** Add a local Git project, configure a provider using host-scoped Settings and open a thread. Check that provider errors distinguish a missing runtime, missing sign-in when observable and unavailable models. Restart and confirm the project, settings and thread history reopen.
- [ ] **Real agent work (N06, N17).** Run a benign change with OpenCode, Claude Code, Codex, Antigravity, Muse Code and Pi using real installed runtimes. For each, verify model selection, streamed progress and stop. Exercise approvals and session continuation where supported. Verify one ACP Registry agent and one custom ACP command can be added and run.
- [ ] **Git and review (N04, N05, N08, N09).** Open two threads on one repo with separate worktrees and confirm each diff and terminal follows its own thread. View a changed file, run checks and retain the implementer and reviewer evidence for the same commit. On GitHub and Azure DevOps pilot projects, browse and open PRs from the project. Queue a selected Jira issue on each provider, open its draft PR and verify the linked issue, commit and check results from the thread.
- [ ] **Continuity and usage (N01, N04, N07, N10).** Reload during a live run and reopen the same thread. Replay a start command and recover the same run. Show per-run usage where reported and label missing fields. Verify a failed check or unknown outcome cannot show a successful review.
- [ ] **Remote clients (N10–N12).** On a desktop browser and a phone, open the same live thread through Tailscale Serve and repeat through Cloudflare Tunnel and Access. Verify reconnect, steering and stop or approval from the second device. Verify each route enforces its configured access.
- [ ] **Handover.** Provide the owner-assigned version in the `v0.1.<build-date>` format, runnable build and start instructions. Include the verified host setup, provider prerequisites, remote configuration and test evidence. Resolve required checks marked failed or blocked before handing over.

Record the build version or commit and host OS with the check results. Record the installed runtime version and result for each provider, the desktop and phone client used on each route, and the test Jira issue, draft PR and reviewed commit. Include the test command output. Where a provider capability is optional, record what the runtime reported and how the UI presented it.

## 9. Planning estimates

These are cumulative estimates for one developer with working provider accounts and existing access to the remote services where applicable. The six integrations, provider setup and review workspace expand the pilot scope. Each real provider and remote route needs a smoke run. The first pilot assumes user-installed CLIs, a single execution host and a responsive web client.

| Milestone | Total effort | Scope |
| --- | --- | --- |
| First build: manual Threads workbench | 20–30 hours | Reusable durable engine (SQLite receipts, cursor journal, fail-closed recovery), host-owned local Git projects, per-thread Git worktrees, live Codex App Server adapter plus honestly labelled scripted ACP fixture peer, diff and check evidence, loopback HTTP/WS cursor host and responsive Threads browser UI. |
| Jira selection and draft PR | 50–75 hours | Jira issue admission (fixture and live read-only Jira Cloud N08), reviewer verdict gating, SCM browsing and idempotent GitHub and Azure DevOps draft PR publication with optional Jira link writeback (N09). |
| First usable release | 95–140 hours | All six built-in providers (N06), ACP Registry and custom commands (N17), T3 Code-style host-scoped Settings (N16), per-run usage (N07), file viewer and thread-scoped terminal, Tailscale and Cloudflare remote access (N10 to N12) and the full handover checklist above. |
| Small-team pilot and final Auto Mode | 130–190 hours | Project roles, operator tooling, backups, audit export and usage depth (N13 to N15). Finish with Auto Mode (N18) as an optional automation layer over the same engine. Extra execution hosts, SCMs and native clients can be scoped independently. |

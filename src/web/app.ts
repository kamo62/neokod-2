import { mountFileReview, renderReviewPatch } from "./review-files.ts";
import { esc, renderMarkdown } from "./text.ts";
import { mountAutoMode } from "../auto/ui/index.ts";
import type {
  HostSnapshot,
  JournalEvent,
  ProviderId,
  ProviderStatus,
  ThreadDetail,
  ThreadRecord,
  TurnRecord,
  WsServerMessage,
} from "../shared/types.ts";

type WorkspaceTab = "plan" | "changes" | "checks";

const attentionStages = new Set(["held", "unknown", "publication_unknown"]);
const runningStatuses = new Set(["queued", "launching", "running", "stopping"]);

interface AppState {
  snapshot: HostSnapshot | null;
  selectedProjectId: string | null;
  selectedThreadId: string | null;
  threadDetail: ThreadDetail | null;
  dockOpen: boolean;
  threadSearch: string;
  attentionOnly: boolean;
  activeDockTab: WorkspaceTab;
  mobilePane: "thread" | WorkspaceTab;
  lastSeq: number;
  wsConnected: boolean;
  reconnecting: boolean;
  submitting: boolean;
  checking: boolean;
  errorMessage: string | null;
}

const state: AppState = {
  snapshot: null,
  selectedProjectId: null,
  selectedThreadId: null,
  threadDetail: null,
  dockOpen: false,
  threadSearch: "",
  attentionOnly: false,
  activeDockTab: "changes",
  mobilePane: "thread",
  lastSeq: 0,
  wsConnected: false,
  reconnecting: false,
  submitting: false,
  checking: false,
  errorMessage: null,
};

let ws: WebSocket | null = null;
let reconnectTimer: number | null = null;
let reconnectDelayMs = 600;
let diffRefreshTimer: number | null = null;
let unmountAutoMode: (() => void) | undefined;

const managedAttention = new Set<string>();
const drafts = new Map<string | null, string>();
const modelChoices = new Map<string, string>();
let newProviderChoice: ProviderId | undefined;
let newModelChoice: string | undefined;
const renderFullReview = mountFileReview(document.getElementById("file-review-view")!);
const scrollPositions = new Map<string, number>();
let renderedThreadId: string | null = null;
let selectedFile: string | undefined;
let detailRequest = 0;
let mobileScrollTop: number | null = null;

function newCommandId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}-${rand}`;
}

function statusLabel(status: string): string {
  switch (status) {
    case "outcome_unknown":
      return "Outcome unknown";
    case "queued":
      return "Queued";
    case "launching":
      return "Launching";
    case "running":
      return "Running";
    case "stopping":
      return "Stopping";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    default:
      return "Idle";
  }
}

function providerBadge(kind: string, label?: string): string {
  if (kind === "live") {
    return `<span class="pill pill-green">${esc(label ?? "Live")}</span>`;
  }
  return `<span class="pill pill-purple">${esc(label ?? "Scripted Fixture")}</span>`;
}

function parseHashThreadId(): string | null {
  const hash = window.location.hash || "";
  const match = hash.match(/^#thread\/([^/?#]+)/);
  if (!match) return null;
  try { return decodeURIComponent(match[1]!); } catch { return null; }
}

function setHashThreadId(threadId: string | null): void {
  const target = threadId ? `#thread/${encodeURIComponent(threadId)}` : "#";
  if (window.location.hash !== target) {
    window.history.replaceState(null, "", target);
  }
}

async function apiGet<T>(path: string): Promise<T> {
  const res = await fetch(path, {
    headers: { Accept: "application/json" },
  });
  const data = (await res.json()) as T & { error?: { message?: string } };
  if (!res.ok) {
    throw new Error(data.error?.message || `HTTP ${res.status}`);
  }
  return data;
}

async function apiPost<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as T & { error?: { message?: string } };
  if (!res.ok) {
    throw new Error(data.error?.message || `HTTP ${res.status}`);
  }
  return data;
}

function setError(msg: string | null): void {
  state.errorMessage = msg;
  const banner = document.getElementById("error-banner")!;
  if (msg) {
    banner.textContent = msg;
    banner.classList.remove("hidden");
  } else {
    banner.textContent = "";
    banner.classList.add("hidden");
  }
}

function renderHostStatus(): void {
  const pill = document.getElementById("host-status-pill")!;
  const status = state.wsConnected ? "Connected" : state.reconnecting ? "Reconnecting" : "Connecting";
  pill.dataset.connection = status.toLowerCase();
  pill.textContent = status;
  pill.title = `Event cursor #${state.lastSeq}`;
}

interface PullRequestSummary {
  number: number;
  title: string;
  url: string;
  draft: boolean;
  sourceBranch: string;
  targetBranch: string;
  threadId?: string;
  reviewedHeadMatches?: boolean | null;
}

let scmProject: string | null = null;

async function renderProjectScm(force = false): Promise<void> {
  const content = document.getElementById("project-scm-content")!;
  const select = document.getElementById("scm-project-select") as HTMLSelectElement;
  const projects = state.snapshot?.projects ?? [];
  const project = state.selectedProjectId;
  if (window.location.hash !== "#pull-requests" || !project) return;
  const options = projects.map(({ id, name }) => `<option value="${esc(id)}">${esc(name)}</option>`).join("");
  if (options !== select.innerHTML) select.innerHTML = options;
  select.value = project;
  if (project === scmProject && !force) return;
  scmProject = project;
  const request = ++scmRequest;
  content.textContent = "Loading pull requests…";
  try {
    const result = await apiGet<{
      repositoryUrl?: string;
      reason?: string;
      pullRequests: PullRequestSummary[];
    }>(`/api/projects/${encodeURIComponent(project)}/scm`);
    if (request !== scmRequest) return;
    content.innerHTML = `
      ${result.repositoryUrl ? `<a class="scm-repository" href="${esc(result.repositoryUrl)}" target="_blank" rel="noopener noreferrer">Open repository ↗</a>` : ""}
      ${result.pullRequests.length ? `<ul class="scm-list">${result.pullRequests.map((pr) => `
        <li>
          <div>
            <a href="${esc(pr.url)}" target="_blank" rel="noopener noreferrer">#${pr.number} ${esc(pr.title)}</a>
            <div class="small muted">${esc(pr.sourceBranch)} → ${esc(pr.targetBranch)}${pr.draft ? " · Draft" : ""}</div>
            ${pr.reviewedHeadMatches === false ? '<span class="small pr-warning">The PR head has moved since Neokod published it.</span>' : ""}
          </div>
          ${pr.threadId ? `<a href="#thread/${encodeURIComponent(pr.threadId)}?view=checks" class="btn btn-sm">Review evidence</a>` : ""}
        </li>`).join("")}</ul>` : `<p class="muted">${esc(result.reason ?? "No open pull requests.")}</p>`}
    `;
  } catch (error) {
    if (request === scmRequest) content.textContent = error instanceof Error ? error.message : String(error);
  }
}
let scmRequest = 0;

function renderSidebar(): void {
  const snap = state.snapshot;
  if (!snap) return;

  const needsAttention = (thread: ThreadRecord) => thread.status === "failed" ||
    thread.status === "outcome_unknown" || managedAttention.has(thread.id);
  const query = state.threadSearch.trim().toLowerCase();
  const attentionCount = snap.threads.filter(needsAttention).length;
  document.getElementById("attention-count")!.textContent = String(attentionCount);
  const attention = document.getElementById("thread-attention")!;
  attention.classList.toggle("hidden", !attentionCount && !state.attentionOnly);
  attention.setAttribute("aria-pressed", String(state.attentionOnly));
  const groups = new Map<string, ThreadRecord[]>();
  const projectNames = new Map(snap.projects.map(({ id, name }) => [id, name]));
  for (const thread of snap.threads) {
    if (state.attentionOnly && !needsAttention(thread)) continue;
    const searchable = [thread.title, thread.worktreeBranch, thread.issueRef?.issueKey, projectNames.get(thread.projectId)];
    if (!searchable.some((value) => value?.toLowerCase().includes(query))) continue;
    const group = groups.get(thread.projectId) ?? [];
    group.push(thread);
    groups.set(thread.projectId, group);
  }
  const projectList = document.getElementById("project-list")!;
  projectList.innerHTML = snap.projects.map((project) => {
    const threads = groups.get(project.id) ?? [];
    if ((query || state.attentionOnly) && !threads.length) return "";
    return `
      <li class="repo-group">
        <button class="project-item" data-project-id="${esc(project.id)}" type="button" aria-current="${project.id === state.selectedProjectId}" title="Select ${esc(project.name)} for the next thread">
          <span class="repo-icon" aria-hidden="true"></span><span class="item-title">${esc(project.name)}</span>
          ${project.isFixture ? '<span class="small muted">Fixture</span>' : ""}
        </button>
        <ul class="item-list">${threads.map((thread) => {
          const selected = thread.id === state.selectedThreadId;
          const status = needsAttention(thread) ? "Needs attention" : statusLabel(thread.status);
          const style = managedAttention.has(thread.id) ? "outcome_unknown" : thread.status;
          return `
            <li><a class="thread-item${selected ? " active" : ""}" href="#thread/${encodeURIComponent(thread.id)}" ${selected ? 'aria-current="page"' : ""}>
              <span class="thread-row-content">
                <span class="item-title" title="${esc(thread.title)}">${esc(thread.title)}</span>
                <span class="thread-row-meta" title="${esc(thread.worktreeBranch)}">${esc(thread.issueRef?.issueKey ?? snap.providers.find(({ id }) => id === thread.providerId)?.label ?? thread.providerId)}</span>
              </span>
              <span class="row-status" data-status="${esc(style)}" aria-label="${status}" title="${status}">${needsAttention(thread) || runningStatuses.has(thread.status) ? status : relativeAge(thread.updatedAt)}</span>
            </a></li>`;
        }).join("")}</ul>
      </li>`;
  }).join("") || '<li class="small muted sidebar-empty">No matching threads.</li>';

  // Preset select inside add-project form
  const presetSelect = document.getElementById("add-project-preset") as HTMLSelectElement;
  if (presetSelect.options.length === 0) {
    presetSelect.innerHTML = snap.checkPresets
      .map((p) => `<option value="${esc(p.id)}">${esc(p.label)} (${esc(p.id)})</option>`)
      .join("");
  }
  const hint = document.getElementById("allowed-roots-hint")!;
  hint.textContent = `Host allowlist: ${snap.allowedRepoRoots.join(", ")}`;
}

function getPreferredProvider(providers: ProviderStatus[]): ProviderStatus | undefined {
  return (
    providers.find((p) => p.id === "codex" && p.available) ??
    providers.find((p) => p.available) ??
    providers[0]
  );
}

function populateNewThreadForm(): void {
  const snap = state.snapshot;
  if (!snap) return;

  const projectSelect = document.getElementById("new-project-select") as HTMLSelectElement;
  const prevProject = state.selectedProjectId || projectSelect.value || snap.projects[0]?.id || "";
  projectSelect.innerHTML = snap.projects
    .map(
      (p) =>
        `<option value="${esc(p.id)}" title="${esc(p.defaultBranch)}">${esc(p.name)}</option>`,
    )
    .join("");
  if (prevProject && snap.projects.some((p) => p.id === prevProject)) {
    projectSelect.value = prevProject;
  }

  const providerSelect = document.getElementById("new-provider-select") as HTMLSelectElement;
  const prevProvider = newProviderChoice;
  providerSelect.innerHTML = (["live", "scripted_fixture"] as const).map((kind) => {
    const options = snap.providers.filter((provider) => provider.kind === kind).map((provider) =>
      `<option value="${esc(provider.id)}">${esc(providerName(provider))}${provider.available ? "" : " (unavailable)"}</option>`).join("");
    return options ? `<optgroup label="${kind === "live" ? "Live providers" : "Offline fixtures"}">${options}</optgroup>` : "";
  }).join("");

  if (prevProvider && snap.providers.some((p) => p.id === prevProvider)) {
    providerSelect.value = prevProvider;
  } else {
    const preferred = getPreferredProvider(snap.providers);
    if (preferred) providerSelect.value = preferred.id;
  }

  updateModelsForSelectedProvider();
}

function providerName(provider: ProviderStatus): string {
  if (provider.kind !== "live") return "Scripted ACP (fixture)";
  return provider.id === "codex" ? "Codex" : provider.label;
}

function relativeAge(date: string): string {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(date)) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

function updateModelsForSelectedProvider(thread?: ThreadRecord): void {
  const providerSelect = document.getElementById("new-provider-select") as HTMLSelectElement;
  const modelSelect = document.getElementById("new-model-select") as HTMLSelectElement;
  const provider = state.snapshot?.providers.find((p) => p.id === (thread?.providerId ?? providerSelect.value));
  const oldModel = thread ? modelChoices.get(thread.id) ?? state.threadDetail?.turns.at(-1)?.model ?? thread.model : newModelChoice;
  const models = provider?.models ?? [];
  const selected = models.find((model) => model.id === oldModel) ?? models.find((model) => model.id === provider?.defaultModel) ?? models[0];
  const options = models.map((model) => `<option value="${esc(model.id)}">${esc(model.label)}</option>`).join("");
  if (modelSelect.dataset.options !== options) {
    modelSelect.innerHTML = options;
    modelSelect.dataset.options = options;
  }
  if (selected) modelSelect.value = selected.id;
  modelSelect.disabled = !provider?.available || !selected || state.submitting;
  renderModelSummary(provider);
  if (!thread) {
    const output = document.getElementById("composer-status")!;
    const submit = document.getElementById("send-prompt-btn") as HTMLButtonElement;
    output.textContent = provider?.available ? "" : provider?.error ?? "No provider is ready.";
    submit.disabled = !provider?.available || !selected || state.submitting;
  }
}

function renderModelSummary(provider: ProviderStatus | undefined): void {
  const select = document.getElementById("new-model-select") as HTMLSelectElement;
  const model = provider?.models.find(({ id }) => id === select.value);
  const label = document.getElementById("runtime-label")!;
  label.textContent = provider?.kind === "live" ? [providerName(provider), model?.label].filter(Boolean).join(" · ") : provider ? "Scripted ACP · Fixture" : "Choose provider";
  label.dataset.kind = provider?.kind ?? "";
  const description = document.getElementById("runtime-description")!;
  description.textContent = model?.description ?? "";
  description.hidden = !description.textContent;
  const access = document.getElementById("runtime-access")!;
  access.textContent = provider?.id === "codex" ? [provider.accountSummary, "Worktree write access", "Approval prompts unavailable", "Default reasoning"].filter(Boolean).join(" · ") :
    provider?.kind === "scripted_fixture" ? "Local fixture · no model call" : "";
  access.hidden = !access.textContent;
}

function renderTurnCard(turn: TurnRecord): string {
  const busy = runningStatuses.has(turn.status);
  const elapsed = turn.startedAt && turn.completedAt
    ? Math.max(1, Math.round((Date.parse(turn.completedAt) - Date.parse(turn.startedAt)) / 1000))
    : null;
  const planHtml =
    turn.planSteps.length > 0
      ? `
      <div class="plan-box">
        <div class="box-label">Plan</div>
        <ul class="plan-list">
          ${turn.planSteps
            .map(
              (s) =>
                `<li><span class="row-status" data-status="${s.status === "in_progress" ? "running" : esc(s.status)}" aria-label="${esc(s.status)}"></span> ${esc(s.step)}</li>`,
            )
            .join("")}
        </ul>
      </div>`
      : "";

  const toolsHtml =
    turn.toolCalls.length > 0
      ? `
      <div class="tools-box">
        <ul class="tool-list">
          ${turn.toolCalls
            .map(
              (tc) =>
                `<li class="tool-entry">
                  <div class="tool-row"><span>${esc(tc.title)}</span><span class="row-status" data-status="${esc(tc.status)}">${esc(tc.status)}</span></div>
                  ${tc.detail ? `<pre class="log-pre">${esc(tc.detail)}</pre>` : ""}
                </li>`,
            )
            .join("")}
        </ul>
      </div>`
      : "";

  const notableTools = turn.toolCalls.filter((tool) => ["failed", "error", "pending_approval", "requires_approval"].includes(tool.status));
  const reasonHtml = turn.statusReason
    ? `<div class="small muted">${esc(turn.statusReason)}</div>`
    : "";

  const assistantHtml = turn.assistantText
    ? `<div class="assistant-text">${renderMarkdown(turn.assistantText)}</div>`
    : turn.status === "queued" || turn.status === "launching" || turn.status === "running"
      ? `<div class="muted small">Waiting for provider output...</div>`
      : `<div class="muted small">No assistant text recorded.</div>`;

  return `
    <article class="turn-card" data-turn-id="${esc(turn.id)}">
      <div class="turn-prompt">${esc(turn.prompt)}</div>
      <div class="turn-body">
        <div class="turn-header">
          <span class="reply-label">Assistant</span>
          ${turn.status === "completed" ? "" : `<span class="row-status" data-status="${esc(turn.status)}">${esc(statusLabel(turn.status))}</span>`}
        </div>
        ${planHtml}
        ${toolsHtml ? `<details class="work-log"><summary>${elapsed ? `Worked for ${elapsed}s` : busy ? "Working" : "Activity"} <span class="activity-count">· ${turn.toolCalls.length} tool ${turn.toolCalls.length === 1 ? "action" : "actions"}</span></summary>${toolsHtml}</details>` : ""}
        ${notableTools.map((tool) => `<div class="tool-notice">${esc(tool.title)}${tool.detail ? ` · ${esc(tool.detail)}` : ""}</div>`).join("")}
        ${assistantHtml}
        ${reasonHtml}
        ${turn.resumedSession && !busy ? '<span class="small muted resumed-session">Continued in the same provider session</span>' : ""}
      </div>
    </article>
  `;
}

function renderMainPane(): void {
  const threadView = document.getElementById("thread-view")!;
  const autoView = document.getElementById("auto-mode-view")!;
  const settings = document.getElementById("settings-view")!;
  const scm = document.getElementById("project-scm")!;
  const hash = window.location.hash;
  const autoOpen = hash === "#auto";
  const settingsOpen = hash === "#settings";
  const scmOpen = hash === "#pull-requests";
  const fullReviewOpen = Boolean(state.threadDetail) && hash.endsWith("?view=files");
  const pageOpen = autoOpen || settingsOpen || scmOpen;
  const fileReview = document.getElementById("file-review-page")!;
  fileReview.classList.toggle("hidden", !fullReviewOpen);
  const back = document.getElementById("back-to-thread") as HTMLAnchorElement;
  back.classList.toggle("hidden", !fullReviewOpen);
  autoView.classList.toggle("hidden", !autoOpen);
  settings.classList.toggle("hidden", !settingsOpen);
  scm.classList.toggle("hidden", !scmOpen);
  threadView.classList.toggle("hidden", pageOpen || fullReviewOpen);
  const title = document.getElementById("workspace-title")!;
  for (const [id, active] of [["auto-mode-link", autoOpen], ["settings-link", settingsOpen], ["pull-requests-link", scmOpen]] as const) {
    const link = document.getElementById(id)!;
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (autoOpen) {
    unmountAutoMode ??= mountAutoMode(autoView);
  } else {
    unmountAutoMode?.();
    unmountAutoMode = undefined;
  }
  if (pageOpen) {
    title.innerHTML = `<h1>${autoOpen ? "Auto Mode" : settingsOpen ? "Settings" : "Pull requests"}</h1>`;
    if (scmOpen) void renderProjectScm();
    return;
  }

  const detail = state.threadDetail;
  const input = document.getElementById("prompt-input") as HTMLTextAreaElement;
  const sendBtn = document.getElementById("send-prompt-btn") as HTMLButtonElement;
  const stopBtn = document.getElementById("stop-turn-btn") as HTMLButtonElement;
  const resolveBtn = document.getElementById("resolve-unknown-btn") as HTMLButtonElement;
  const reviewChanges = document.getElementById("review-changes-btn")!;
  const projectSelect = document.getElementById("new-project-select") as HTMLSelectElement;
  const providerSelect = document.getElementById("new-provider-select") as HTMLSelectElement;
  const branch = document.getElementById("composer-branch")!;
  const planButton = document.getElementById("open-plan-btn")!;
  const checksButton = document.getElementById("open-checks-btn")!;
  const status = document.getElementById("composer-status")!;
  const alert = document.getElementById("thread-alert")!;
  const turnsContainer = document.getElementById("turns-container")!;
  const nextThreadId = detail?.thread.id ?? null;
  const changedThread = renderedThreadId !== nextThreadId;
  if (changedThread) {
    drafts.set(renderedThreadId, input.value);
    if (renderedThreadId && turnsContainer.clientHeight) scrollPositions.set(renderedThreadId, turnsContainer.scrollTop);
    input.value = drafts.get(nextThreadId) ?? "";
    renderedThreadId = nextThreadId;
  }

  projectSelect.classList.toggle("hidden", Boolean(detail));
  projectSelect.disabled = Boolean(detail) || state.submitting;
  providerSelect.disabled = Boolean(detail) || state.submitting;
  branch.classList.toggle("hidden", !detail);
  input.placeholder = detail ? "Send a follow-up…" : "What do you want to work on?";
  input.setAttribute("aria-label", detail ? "Follow-up prompt" : "Prompt");
  sendBtn.setAttribute("aria-label", detail ? "Send follow-up" : "Start thread");
  sendBtn.title = detail ? "Send follow-up" : "Start thread";
  if (!detail) {
    title.innerHTML = "<h1>New thread</h1>";
    const project = state.snapshot?.projects.find(({ id }) => id === state.selectedProjectId);
    turnsContainer.innerHTML = `<div class="thread-empty"><div><h2>What are we working on?</h2>${project ? `<p>${esc(project.name)} <span>·</span> ${esc(project.defaultBranch)} <span>·</span> ${esc(project.checkCommandLabel)}</p>` : ""}</div></div>`;
    alert.classList.add("hidden");
    reviewChanges.classList.add("hidden");
    planButton.classList.add("hidden");
    checksButton.classList.add("hidden");
    stopBtn.classList.add("hidden");
    resolveBtn.classList.add("hidden");
    sendBtn.classList.remove("hidden");
    input.disabled = state.submitting;
    populateNewThreadForm();
    return;
  }

  const { thread, project, turns } = detail;
  if (fullReviewOpen) {
    title.innerHTML = `<h1>Review changes</h1><span class="small muted review-thread-title">${esc(thread.title)}</span>`;
    back.href = `#thread/${encodeURIComponent(thread.id)}`;
    const summary = document.getElementById("file-review-summary")!;
    const { files, dirty, headCommit } = detail.diff;
    summary.textContent = `${files.length} ${files.length === 1 ? "file" : "files"} · ${dirty ? "Uncommitted edits" : "Candidate"} · ${headCommit.slice(0, 12)}`;
    summary.title = headCommit;
    (document.getElementById("file-review-checks") as HTMLAnchorElement).href = `${back.getAttribute("href")}?view=checks`;
    renderFullReview(detail.diff, thread.id);
    return;
  }
  const managed = detail.managedStage?.payload;
  const labels: Record<string, string> = {
    queued: "Queued", implementing: "Implementing", checking: "Checking", reviewing: "Reviewing",
    publishing: "Publishing draft PR", publication_unknown: "Publication outcome unknown",
    completed: "Ready for review", held: "Needs attention", unknown: "Outcome unknown",
  };
  const stage = typeof managed?.stage === "string" ? labels[managed.stage] : undefined;
  const header = title;
  const contextOpen = header.querySelector("details")?.open ?? false;
  header.innerHTML = `
    <div class="thread-title-row">
      <span class="thread-project">${esc(project.name)}</span>
      <h1 title="${esc(thread.title)}">${esc(thread.title)}</h1>
      <span class="row-status" data-status="${esc(thread.status)}">${esc(stage ?? statusLabel(thread.status))}</span>
    </div>
    <div class="thread-meta-row">
      <details class="thread-context" ${contextOpen ? "open" : ""}>
        <summary>${esc(thread.worktreeBranch)}</summary>
        <div>Base <code>${esc(thread.baseCommit)}</code><br />Session <code>${esc(thread.providerSessionId ?? "Pending")}</code></div>
      </details>

    </div>
  `;

  if (typeof managed?.reason === "string") {
    alert.textContent = managed.reason;
    alert.classList.remove("hidden");
  } else if (thread.status === "outcome_unknown") {
    alert.textContent =
      thread.statusReason ??
      "Host restarted while a turn was active. Thread lock is retained until acknowledged.";
    alert.classList.remove("hidden");
  } else if (thread.status === "failed" && thread.statusReason) {
    alert.textContent = thread.statusReason;
    alert.classList.remove("hidden");
  } else {
    alert.classList.add("hidden");
  }

  const openLogs = new Set([...turnsContainer.querySelectorAll(".work-log[open]")]
    .map((log) => log.closest<HTMLElement>("[data-turn-id]")?.dataset.turnId));
  const beforeScroll = turnsContainer.scrollTop;
  const wasVisible = turnsContainer.clientHeight > 0;
  const nearBottom = turnsContainer.scrollHeight - beforeScroll - turnsContainer.clientHeight < 48;
  turnsContainer.innerHTML = turns.map(renderTurnCard).join("");
  for (const log of turnsContainer.querySelectorAll<HTMLDetailsElement>(".work-log")) {
    if (openLogs.has(log.closest<HTMLElement>("[data-turn-id]")?.dataset.turnId)) log.open = true;
  }
  if (changedThread && wasVisible) {
    turnsContainer.scrollTop = scrollPositions.get(thread.id) ?? turnsContainer.scrollHeight;
  } else if (wasVisible) {
    turnsContainer.scrollTop = nearBottom ? turnsContainer.scrollHeight : beforeScroll;
  }

  const isActive = runningStatuses.has(thread.status);
  const fileCount = detail.diff.files.length;
  const additions = detail.diff.files.reduce((total, file) => total + file.additions, 0);
  const deletions = detail.diff.files.reduce((total, file) => total + file.deletions, 0);
  reviewChanges.classList.toggle("hidden", !fileCount);
  reviewChanges.innerHTML = `Changes <span class="stat-add">+${additions}</span> <span class="stat-del">−${deletions}</span>`;
  const plan = turns.filter((turn) => turn.planSteps.length).at(-1)?.planSteps ?? [];
  planButton.classList.toggle("hidden", !plan.length);
  planButton.innerHTML = `Plan <span class="muted">${plan.filter(({ status }) => status === "completed").length}/${plan.length}</span>`;
  const latestCheck = detail.checks[0];
  checksButton.classList.remove("hidden");
  checksButton.textContent = !latestCheck ? "Checks · Not run" : latestCheck.stale ? "Checks · Stale" : latestCheck.passed ? "Checks · Passed" : "Checks · Failed";
  stopBtn.classList.toggle("hidden", !isActive);
  stopBtn.disabled = thread.status === "stopping" || state.submitting;
  const managedUnknown = managed?.stage === "unknown" || managed?.stage === "publication_unknown";
  resolveBtn.dataset.managed = managedUnknown ? String(managed.stage) : "";
  resolveBtn.textContent = managed?.stage === "publication_unknown" ? "Reconcile publication" : "Acknowledge Outcome Unknown";
  resolveBtn.classList.toggle("hidden", !managedUnknown && thread.status !== "outcome_unknown");
  resolveBtn.disabled = state.submitting;

  const managedActive = Boolean(managed && managed.stage !== "completed" && managed.stage !== "held");
  const canFollowUp = !isActive && !managedActive && thread.status !== "outcome_unknown";
  input.disabled = !canFollowUp || state.submitting;
  sendBtn.disabled = input.disabled;
  sendBtn.classList.toggle("hidden", isActive);
  const provider = state.snapshot?.providers.find(({ id }) => id === thread.providerId);
  if (providerSelect.value !== thread.providerId || providerSelect.options.length !== 1) {
    providerSelect.replaceChildren(new Option(provider ? providerName(provider) : thread.providerId, thread.providerId));
  }
  updateModelsForSelectedProvider(thread);
  branch.textContent = project.name;
  branch.title = thread.worktreeBranch;
  status.textContent = managedActive && !isActive ? stage ?? "" : !isActive && !provider?.available ? provider?.error ?? "The thread’s provider is unavailable." : "";
  if (!provider?.available) sendBtn.disabled = true;
}

function renderFilePatch(diff: ThreadDetail["diff"]): void {
  const root = document.getElementById("file-patch")!;
  const file = diff.files.find(({ path }) => path === selectedFile);
  if (!file) return;
  root.innerHTML = `<h3>${esc(file.path)}</h3><div class="review-file-patch">${renderReviewPatch(diff, file)}</div>`;
}

function renderDock(): void {
  const planEl = document.getElementById("dock-plan")!;
  const changesEl = document.getElementById("dock-changes")!;
  const checksEl = document.getElementById("dock-checks")!;
  const issue = state.threadDetail?.thread.issueRef;
  const issueHeading = issue ? `<p class="small muted">Jira <strong>${esc(issue.issueKey)}</strong></p>` : "";
  const plan = state.threadDetail?.turns.filter((turn) => turn.planSteps.length).at(-1)?.planSteps;
  planEl.innerHTML = issueHeading + (plan ? `
    <h2 class="dock-title">Latest plan</h2>
    <ul class="plan-list">
      ${plan.map((step) => `<li><span class="row-status" data-status="${step.status === "in_progress" ? "running" : esc(step.status)}" aria-label="${esc(step.status)}"></span> ${esc(step.step)}</li>`).join("")}
    </ul>` : '<p class="muted small">No plan reported for this thread.</p>');

  // Changes pane
  if (!state.threadDetail) {
    changesEl.innerHTML = `<div class="muted small">Open or start a thread to inspect its isolated Git worktree diff.</div>`;
  } else {
    const { diff, thread } = state.threadDetail;
    if (!diff.files.some(({ path }) => path === selectedFile)) selectedFile = diff.files[0]?.path;
    const filesHtml = diff.files.map((file, index) => `
      <li><button class="diff-file-row" type="button" data-file-index="${index}" aria-pressed="${file.path === selectedFile}">
        <span class="diff-file-name" title="${esc(file.path)}">${esc(file.path)}</span>
        <span class="diff-stats"><span class="stat-add">+${file.additions}</span> <span class="stat-del">−${file.deletions}</span></span>
      </button></li>
    `).join("");
    changesEl.innerHTML = `
      <div class="dock-toolbar">
        <div class="commit-context">
          <span>${diff.dirty ? "Worktree HEAD" : "Candidate"}</span>
          <code title="${esc(diff.headCommit)}">${esc(diff.headCommit.slice(0, 12))}</code>
          ${diff.dirty ? '<span class="pr-warning">Uncommitted edits</span>' : ""}
        </div>
        <div class="dock-actions">
          ${filesHtml ? `<a class="btn btn-sm" href="#thread/${encodeURIComponent(thread.id)}?view=files">Full review</a>` : ""}
          <button id="refresh-diff-btn" class="btn btn-sm" type="button">Refresh</button>
        </div>
      </div>
      <details class="muted small worktree-detail"><summary>Worktree details</summary><code>${esc(thread.worktreePath)}</code><br>Base <code>${esc(diff.baseCommit)}</code><br>HEAD <code>${esc(diff.headCommit)}</code></details>
      ${filesHtml ? `<ul class="diff-file-list" aria-label="Changed files">${filesHtml}</ul><div id="file-patch" class="file-patch"></div>` : '<p class="muted small">No changes against the base commit.</p>'}
    `;
    if (selectedFile !== undefined) renderFilePatch(diff);
  }

  // Checks pane
  if (!state.threadDetail) {
    checksEl.innerHTML = `<div class="muted small">Open or start a thread to run configured repository checks and view check evidence.</div>`;
  } else {
    const { project, checks, reviews, managedStage } = state.threadDetail;
    const latest = managedStage?.payload;
    const prUrl = typeof latest?.draftPrUrl === "string" && /^https:\/\/(?:github\.com\/[\w.-]+\/[\w.-]+\/pull|dev\.azure\.com\/[^/]+\/[^/]+\/_git\/[^/]+\/pullrequest)\/\d+$/.test(latest.draftPrUrl)
      ? latest.draftPrUrl : null;
    const previousLogs = new Map([...checksEl.querySelectorAll<HTMLDetailsElement>("details[data-check-id]")]
      .map((log) => [log.dataset.checkId, log.open]));
    const checksHtml =
      checks.length === 0
        ? `<div class="muted small">No checks run on this worktree yet.</div>`
        : checks
            .map(
              (chk) => `
            <div class="check-card">
              <div class="dock-toolbar">
                <div>
                  <span class="pill ${chk.passed ? "pill-green" : "pill-red"}">${chk.passed ? "Passed" : "Failed"} (exit ${chk.exitCode})</span>
                  ${chk.stale ? `<span class="pill pill-amber">Stale</span>` : `<span class="small muted">Matches current diff</span>`}
                </div>
                <span class="small muted">${chk.durationMs}ms</span>
              </div>
              <details class="check-output" data-check-id="${esc(chk.id)}" ${(previousLogs.get(chk.id) ?? !chk.passed) ? "open" : ""}>
                <summary>${esc(chk.commandLabel)} output</summary>
                ${chk.stdout.trim() ? `<pre class="log-pre">${esc(chk.stdout.trim())}</pre>` : ""}
                ${chk.stderr.trim() ? `<pre class="log-pre">${esc(chk.stderr.trim())}</pre>` : ""}
                <div class="small muted">Commit <code>${esc(chk.headCommit)}</code><br>Command <code>${esc(chk.commandId)}</code><br>Fingerprint <code>${esc(chk.worktreeFingerprint)}</code></div>
              </details>
            </div>
          `,
            )
            .join("");

    checksEl.innerHTML = `
      ${issueHeading}
      ${prUrl ? `<a class="review-pr" href="${esc(prUrl)}" target="_blank" rel="noopener noreferrer">Open published draft PR ↗</a>` : latest?.stage === "publishing" ? '<p class="small muted">Publishing draft PR…</p>' : latest?.stage === "publication_unknown" ? '<p class="small pr-warning">Publication outcome unknown</p>' : ""}
      <div class="dock-toolbar">
        <div>
          <strong>${esc(project.checkCommandLabel)}</strong>
          <div class="small muted">Host-configured check preset (${esc(project.checkPresetId)})</div>
        </div>
        <button id="run-check-btn" class="btn btn-primary btn-sm" type="button" ${state.checking ? "disabled" : ""}>
          ${state.checking ? "Running..." : "Run Check"}
        </button>
      </div>
      ${checksHtml}
      ${reviews.map((review) => `
        <div class="check-card">
          <div class="dock-toolbar">
            <strong>Review</strong>
            <span class="pill ${review.stale ? "pill-amber" : review.verdict === "approve" ? "pill-green" : "pill-red"}">
              ${review.stale ? "Stale review" : review.verdict === "approve" ? "Approved" : "Changes requested"}
            </span>
          </div>
          <div class="small muted">${esc(review.reviewerProviderId)} · ${esc(review.reviewerModel)}</div>
          <div class="code-chip">${esc(review.candidateCommit)}</div>
          <p>${esc(review.summary)}</p>
          ${review.findings.length ? `<ul>${review.findings.map((finding) => `<li>${esc(finding)}</li>`).join("")}</ul>` : ""}
        </div>
      `).join("")}
    `;
  }

}

function renderSettings(): void {
  const capsEl = document.getElementById("settings-view")!;
  if (capsEl.classList.contains("hidden")) return;
  const providers = state.snapshot?.providers ?? [];
  capsEl.innerHTML = `
    <div class="dock-toolbar">
      <strong>Host providers</strong>
      <button id="refresh-providers-btn" class="btn btn-sm" type="button">Re-probe</button>
    </div>
    ${[...providers].sort((a, b) => Number(b.kind === "live") - Number(a.kind === "live"))
      .map(
        (p) => `
      <div class="provider-card">
        <div class="dock-toolbar">
          <strong>${esc(p.label)}</strong>
          ${providerBadge(p.kind, p.kind === "live" ? "Live" : "Scripted Fixture")}
        </div>
        <div class="small muted">
          Status: <span class="pill ${p.available ? "pill-green" : "pill-red"}">${p.available ? "Available" : "Unavailable"}</span>
          · Auth: <span>${esc(p.authenticated)}</span>
          ${p.accountSummary ? `· ${esc(p.accountSummary)}` : ""}
        </div>
        ${p.version ? `<div class="small muted">Runtime: <span class="code-chip">${esc(p.version)}</span> ${p.protocolVersion ? `(${esc(p.protocolVersion)})` : ""}</div>` : ""}
        ${p.error ? `<div class="inline-error">${esc(p.error)}</div>` : ""}
        <ul class="cap-list">
          ${p.capabilities
            .map(
              (c) => `
            <li class="cap-row">
              <div>
                <div>${esc(c.label)}</div>
                ${c.detail ? `<div class="small muted">${esc(c.detail)}</div>` : ""}
              </div>
              <span class="pill ${c.available ? "pill-green" : "pill-muted"}">${c.available ? "Available" : "Unavailable"}</span>
            </li>`,
            )
            .join("")}
        </ul>
      </div>
    `,
      )
      .join("")}
    <details class="planned-providers">
      <summary>Other planned providers</summary>
      <p class="small muted">Claude Code, OpenCode, Antigravity, Muse Code and Pi are awaiting integration.</p>
    </details>
  `;
}

function syncDockVisibility(): void {
  const app = document.getElementById("app")!;
  const dockToggle = document.getElementById("toggle-dock-btn")!;
  const hasThread = Boolean(state.threadDetail) && parseHashThreadId() === state.selectedThreadId && !window.location.hash.endsWith("?view=files");
  const changed = state.threadDetail?.diff.files.length ?? 0;
  dockToggle.textContent = state.dockOpen ? "Hide workspace" : changed ? `Workspace · ${changed} changed` : "Workspace";
  dockToggle.setAttribute("aria-expanded", String(state.dockOpen && hasThread));
  dockToggle.classList.toggle("hidden", !hasThread);
  document.getElementById("mobile-pane-tabs")!.classList.toggle("hidden", !hasThread);
  app.classList.toggle("workspace-open", state.dockOpen && hasThread);
  const tabs = document.querySelectorAll<HTMLButtonElement>(".dock-tab");
  tabs.forEach((t) => {
    t.classList.toggle("active", t.dataset.dock === state.activeDockTab);
    t.setAttribute("aria-pressed", String(t.dataset.dock === state.activeDockTab));
  });
  const sections: Array<[string, WorkspaceTab]> = [
    ["dock-plan", "plan"],
    ["dock-changes", "changes"],
    ["dock-checks", "checks"],
  ];
  for (const [id, key] of sections) {
    document.getElementById(id)!.classList.toggle("active", state.activeDockTab === key);
  }

  const mobileTabs = document.querySelectorAll<HTMLButtonElement>(".mobile-tab");
  mobileTabs.forEach((t) => {
    t.classList.toggle("active", t.dataset.pane === state.mobilePane);
    t.setAttribute("aria-pressed", String(t.dataset.pane === state.mobilePane));
  });

  const mainPane = document.getElementById("main-pane")!;
  const dockPane = document.getElementById("dock-pane")!;
  const turns = document.getElementById("turns-container")!;
  if (!hasThread || state.mobilePane === "thread") {
    mainPane.classList.add("active-mobile-pane");
    dockPane.classList.remove("active-mobile-pane");
    if (hasThread && mobileScrollTop !== null) turns.scrollTop = mobileScrollTop;
    mobileScrollTop = null;
  } else {
    if (window.matchMedia("(max-width: 960px)").matches && mainPane.classList.contains("active-mobile-pane")) {
      mobileScrollTop = turns.scrollTop;
    }
    mainPane.classList.remove("active-mobile-pane");
    dockPane.classList.add("active-mobile-pane");
  }
}

function renderAll(): void {
  renderHostStatus();
  renderSidebar();
  renderMainPane();
  if (state.threadDetail) renderDock();
  renderSettings();
  syncDockVisibility();
  resizeComposer(document.getElementById("prompt-input") as HTMLTextAreaElement);
}

function resizeComposer(input: HTMLTextAreaElement): void {
  if (!input.clientWidth) return;
  input.style.height = "auto";
  input.style.height = `${Math.min(200, input.scrollHeight)}px`;
}

async function loadSnapshot(resetCursor = false): Promise<void> {
  const snap = await apiGet<HostSnapshot>("/api/snapshot");
  if (!resetCursor && snap.latestSeq < Math.max(state.lastSeq, state.snapshot?.latestSeq ?? 0)) return;
  state.snapshot = snap;
  managedAttention.clear();
  for (const threadId of snap.managedAttentionThreadIds ?? []) managedAttention.add(threadId);
  if (resetCursor) state.lastSeq = snap.latestSeq;
  if (!state.selectedProjectId && snap.projects.length > 0) {
    state.selectedProjectId = snap.projects[0]!.id;
  }
}

async function loadThreadDetail(threadId: string): Promise<void> {
  if (parseHashThreadId() !== threadId) return;
  const request = ++detailRequest;
  const detail = await apiGet<ThreadDetail>(`/api/threads/${encodeURIComponent(threadId)}`);
  if (request !== detailRequest || parseHashThreadId() !== threadId) return;
  if (state.threadDetail?.thread.id === threadId && state.threadDetail.latestSeq > detail.latestSeq) {
    scheduleDiffRefresh();
    return;
  }
  if (state.selectedThreadId !== threadId) selectedFile = undefined;
  state.selectedThreadId = threadId;
  state.selectedProjectId = detail.thread.projectId;
  state.threadDetail = detail;
}

function scheduleDiffRefresh(): void {
  if (!state.selectedThreadId) return;
  if (diffRefreshTimer !== null) return;
  diffRefreshTimer = window.setTimeout(() => {
    diffRefreshTimer = null;
    if (state.selectedThreadId) {
      void loadThreadDetail(state.selectedThreadId)
        .then(() => renderAll())
        .catch(() => {});
    }
  }, 200);
}

function applyJournalEvent(ev: JournalEvent): void {
  if (ev.seq <= state.lastSeq) return;
  state.lastSeq = ev.seq;

  if (!state.snapshot) return;

  if (ev.type === "project.registered" || ev.type === "providers.probed") {
    void loadSnapshot().then(() => renderAll());
    return;
  }

  const newerThanSnapshot = ev.seq > state.snapshot.latestSeq;
  if (ev.type === "thread.created" && newerThanSnapshot) {
    const thread = ev.payload.thread as ThreadRecord | undefined;
    if (thread) {
      const idx = state.snapshot.threads.findIndex((t) => t.id === thread.id);
      if (idx >= 0) state.snapshot.threads[idx] = thread;
      else state.snapshot.threads.unshift(thread);
    }
    renderAll();
    return;
  }

  if (ev.type === "auto.event" && ev.threadId && newerThanSnapshot && ev.payload.kind === "stage") {
    if (attentionStages.has(String(ev.payload.stage))) managedAttention.add(ev.threadId);
    else managedAttention.delete(ev.threadId);
  }

  // Update thread summary status if we have it
  if (ev.threadId && newerThanSnapshot) {
    const summary = state.snapshot.threads.find((t) => t.id === ev.threadId);
    if (summary) {
      if (ev.type === "turn.queued") {
        summary.status = "queued";
        managedAttention.delete(summary.id);
      }
      else if (ev.type === "turn.launching") summary.status = "launching";
      else if (ev.type === "turn.running") {
        summary.status = "running";
        if (typeof ev.payload.providerSessionId === "string") {
          summary.providerSessionId = ev.payload.providerSessionId;
        }
      } else if (ev.type === "turn.stopping") summary.status = "stopping";
      else if (ev.type === "turn.completed") summary.status = "completed";
      else if (ev.type === "turn.failed") summary.status = "failed";
      else if (ev.type === "turn.cancelled") summary.status = "cancelled";
      else if (ev.type === "turn.outcome_unknown") summary.status = "outcome_unknown";
      else if (ev.type === "turn.resolved") summary.status = "idle";
    }
  }

  // Live update active thread detail if currently open
  if (state.threadDetail && ev.threadId === state.threadDetail.thread.id && ev.seq > state.threadDetail.latestSeq) {
    const detail = state.threadDetail;
    detail.latestSeq = ev.seq;
    detail.events.push(ev);

    if (ev.type === "turn.delta" && ev.turnId) {
      const turn = detail.turns.find((t) => t.id === ev.turnId);
      if (turn && typeof ev.payload.delta === "string") {
        turn.assistantText += ev.payload.delta;
        renderMainPane();
        renderHostStatus();
        return;
      }
    }

    if (ev.type === "turn.plan" && ev.turnId) {
      const turn = detail.turns.find((t) => t.id === ev.turnId);
      if (turn && Array.isArray(ev.payload.steps)) {
        turn.planSteps = ev.payload.steps as TurnRecord["planSteps"];
        renderMainPane();
        renderDock();
        renderHostStatus();
        return;
      }
    }

    if (ev.type === "turn.tool" && ev.turnId) {
      const turn = detail.turns.find((t) => t.id === ev.turnId);
      const item = ev.payload.item as TurnRecord["toolCalls"][number] | undefined;
      if (turn && item) {
        const idx = turn.toolCalls.findIndex((t) => t.id === item.id);
        if (idx >= 0) turn.toolCalls[idx] = { ...turn.toolCalls[idx]!, ...item };
        else turn.toolCalls.push(item);
        renderMainPane();
        renderHostStatus();
        return;
      }
    }

    // Lifecycle / check transitions refresh full thread detail & exact Git diff
    scheduleDiffRefresh();
  }

  renderSidebar();
  renderHostStatus();
}

function connectWebSocket(): void {
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${proto}//${window.location.host}/ws?after=${state.lastSeq}`;
  const socket = new WebSocket(wsUrl);
  ws = socket;

  socket.addEventListener("open", () => {
    state.wsConnected = true;
    state.reconnecting = false;
    reconnectDelayMs = 600;
    renderHostStatus();
  });

  socket.addEventListener("message", (msgEv) => {
    if (ws !== socket) return;
    let parsed: WsServerMessage;
    try {
      parsed = JSON.parse(String(msgEv.data)) as WsServerMessage;
    } catch {
      return;
    }
    if (parsed.type === "event") {
      applyJournalEvent(parsed.event);
    } else if (parsed.type === "connected") {
      state.lastSeq = Math.max(state.lastSeq, parsed.latestSeq);
      renderHostStatus();
    } else if (parsed.type === "reset_required") {
      ws = null;
      socket.close();
      void loadSnapshot(true).then(() => {
        if (state.selectedThreadId) {
          return loadThreadDetail(state.selectedThreadId);
        }
      }).then(() => renderAll()).catch((error: unknown) => {
        setError(error instanceof Error ? error.message : String(error));
      }).finally(connectWebSocket);
    }
  });

  socket.addEventListener("close", () => {
    if (ws !== socket) return;
    ws = null;
    state.wsConnected = false;
    state.reconnecting = true;
    renderHostStatus();
    reconnectTimer = window.setTimeout(() => {
      reconnectDelayMs = Math.min(reconnectDelayMs * 1.5, 5000);
      connectWebSocket();
    }, reconnectDelayMs);
  });
}

function closeMobileSidebar(): void {
  document.getElementById("sidebar")!.classList.remove("open");
  document.getElementById("sidebar-backdrop")!.classList.add("hidden");
  document.getElementById("mobile-menu-btn")!.setAttribute("aria-expanded", "false");
}

function bindEvents(): void {
  const promptInput = document.getElementById("prompt-input") as HTMLTextAreaElement;
  promptInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.isComposing) {
      event.preventDefault();
      promptInput.form?.requestSubmit();
    }
  });
  const openDock = (pane: WorkspaceTab) => {
    state.dockOpen = true;
    state.activeDockTab = pane;
    state.mobilePane = pane;
    syncDockVisibility();
  };
  document.getElementById("review-changes-btn")!.addEventListener("click", () => {
    if (state.selectedThreadId) window.location.hash = `thread/${encodeURIComponent(state.selectedThreadId)}?view=files`;
  });
  document.getElementById("open-plan-btn")!.addEventListener("click", () => openDock("plan"));
  document.getElementById("open-checks-btn")!.addEventListener("click", () => openDock("checks"));
  promptInput.addEventListener("input", () => resizeComposer(promptInput));
  const runtimePicker = document.getElementById("runtime-picker") as HTMLDetailsElement;
  document.addEventListener("pointerdown", (event) => {
    if (!runtimePicker.contains(event.target as Node)) runtimePicker.open = false;
  });
  runtimePicker.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !runtimePicker.open) return;
    runtimePicker.open = false;
    document.getElementById("runtime-summary")!.focus();
  });
  document.getElementById("toggle-dock-btn")!.addEventListener("click", () => {
    state.dockOpen = !state.dockOpen;
    syncDockVisibility();
  });
  bindDockResize();
  document.getElementById("thread-search")!.addEventListener("input", (event) => {
    state.threadSearch = (event.currentTarget as HTMLInputElement).value;
    renderSidebar();
  });
  document.getElementById("thread-attention")!.addEventListener("click", () => {
    state.attentionOnly = !state.attentionOnly;
    renderSidebar();
  });
  const scmSelect = document.getElementById("scm-project-select") as HTMLSelectElement;
  scmSelect.addEventListener("change", () => {
    state.selectedProjectId = scmSelect.value;
    renderAll();
  });
  document.getElementById("refresh-scm-btn")!.addEventListener("click", () => void renderProjectScm(true));
  document.getElementById("mobile-menu-btn")!.addEventListener("click", () => {
    const open = document.getElementById("sidebar")!.classList.toggle("open");
    document.getElementById("sidebar-backdrop")!.classList.toggle("hidden", !open);
    document.getElementById("mobile-menu-btn")!.setAttribute("aria-expanded", String(open));
  });
  document.getElementById("sidebar-backdrop")!.addEventListener("click", closeMobileSidebar);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && document.getElementById("sidebar")!.classList.contains("open")) {
      closeMobileSidebar();
      document.getElementById("mobile-menu-btn")!.focus();
    }
  });
  document.getElementById("sidebar")!.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest("a") && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) closeMobileSidebar();
  });

  const goNewThread = () => {
    setHashThreadId(null);
    void syncRoute().then(() => promptInput.focus());
  };
  document.getElementById("new-thread-btn")!.addEventListener("click", goNewThread);
  document.getElementById("brand-link")!.addEventListener("click", (event) => {
    event.preventDefault();
    goNewThread();
  });

  // Add project drawer
  const addPanel = document.getElementById("add-project-panel")!;
  const addErr = document.getElementById("add-project-error")!;
  document.getElementById("toggle-add-project-btn")!.addEventListener("click", () => {
    addPanel.classList.toggle("hidden");
    addErr.classList.add("hidden");
  });
  document.getElementById("cancel-add-project-btn")!.addEventListener("click", () => {
    addPanel.classList.add("hidden");
  });

  document.getElementById("add-project-form")!.addEventListener("submit", async (e) => {
    e.preventDefault();
    addErr.classList.add("hidden");
    const repoPath = (document.getElementById("add-project-path") as HTMLInputElement).value.trim();
    const name = (document.getElementById("add-project-name") as HTMLInputElement).value.trim();
    const checkPresetId = (document.getElementById("add-project-preset") as HTMLSelectElement).value;
    try {
      const receipt = await apiPost<{ result: { project: { id: string } } }>("/api/projects", {
        commandId: newCommandId("proj"),
        repoPath,
        name: name || undefined,
        checkPresetId,
      });
      await loadSnapshot();
      state.selectedProjectId = receipt.result.project.id;
      addPanel.classList.add("hidden");
      (document.getElementById("add-project-path") as HTMLInputElement).value = "";
      (document.getElementById("add-project-name") as HTMLInputElement).value = "";
      renderAll();
    } catch (err) {
      addErr.textContent = err instanceof Error ? err.message : String(err);
      addErr.classList.remove("hidden");
    }
  });

  // Sidebar project / thread clicks
  document.getElementById("project-list")!.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-project-id]");
    if (!btn) return;
    state.selectedProjectId = btn.dataset.projectId ?? null;
    renderAll();
  });

  document.getElementById("new-project-select")!.addEventListener("change", (event) => {
    state.selectedProjectId = (event.currentTarget as HTMLSelectElement).value;
    renderAll();
  });

  const providerSelect = document.getElementById("new-provider-select") as HTMLSelectElement;
  const modelSelect = document.getElementById("new-model-select") as HTMLSelectElement;
  providerSelect.addEventListener("change", () => {
    newProviderChoice = providerSelect.value as ProviderId;
    newModelChoice = undefined;
    updateModelsForSelectedProvider();
  });
  modelSelect.addEventListener("change", () => {
    const provider = state.snapshot?.providers.find(({ id }) => id === providerSelect.value);
    if (state.selectedThreadId) modelChoices.set(state.selectedThreadId, modelSelect.value);
    else newModelChoice = modelSelect.value;
    renderModelSummary(provider);
    runtimePicker.open = false;
    promptInput.focus();
  });

  document.getElementById("thread-composer")!.addEventListener("submit", async (event) => {
    event.preventDefault();
    const send = document.getElementById("send-prompt-btn") as HTMLButtonElement;
    if (state.submitting || send.disabled || send.classList.contains("hidden")) return;
    const prompt = promptInput.value.trim();
    if (!prompt) return;
    const threadId = state.selectedThreadId;
    const currentHash = window.location.hash;
    const form = event.currentTarget as HTMLFormElement;
    const value = (id: string) => form.querySelector<HTMLSelectElement>(`#${id}`)!.value;
    const newThread = { projectId: value("new-project-select"), providerId: value("new-provider-select"), model: value("new-model-select") };
    state.submitting = true;
    setError(null);
    renderMainPane();
    try {
      if (threadId) {
        await apiPost(`/api/threads/${encodeURIComponent(threadId)}/turns`, {
          commandId: newCommandId("turn"), prompt, model: newThread.model || undefined,
        });
        if (renderedThreadId === threadId) promptInput.value = "";
        else drafts.delete(threadId);
        if (parseHashThreadId() === threadId) await loadThreadDetail(threadId);
      } else {
        const receipt = await apiPost<{ result: { thread: ThreadRecord } }>("/api/threads", {
          commandId: newCommandId("create-thr"),
          ...newThread,
          prompt,
        });
        if (!renderedThreadId) promptInput.value = "";
        else drafts.delete(null);
        await loadSnapshot();
        if (window.location.hash === currentHash) {
          setHashThreadId(receipt.result.thread.id);
          await syncRoute();
        }
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      state.submitting = false;
      renderAll();
    }
  });

  // Stop turn button
  document.getElementById("stop-turn-btn")!.addEventListener("click", async () => {
    const threadId = state.selectedThreadId;
    if (state.submitting || !threadId) return;
    setError(null);
    state.submitting = true;
    renderMainPane();
    try {
      await apiPost(`/api/threads/${encodeURIComponent(threadId)}/stop`, {
        commandId: newCommandId("stop"),
      });
      await loadThreadDetail(threadId);
      renderAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      state.submitting = false;
      renderAll();
    }
  });

  // Resolve Outcome unknown button
  document.getElementById("resolve-unknown-btn")!.addEventListener("click", async () => {
    const threadId = state.selectedThreadId;
    if (state.submitting || !threadId) return;
    const managed = document.getElementById("resolve-unknown-btn")!.dataset.managed;
    if (managed === "unknown" && !window.confirm("Confirm the interrupted process has stopped before releasing this ticket.")) return;
    if (managed === "publication_unknown" && !window.confirm("Check the remote repository for this attempt's PR. If no PR exists, the ticket will be released for retry.")) return;
    setError(null);
    state.submitting = true;
    renderMainPane();
    try {
      const target = encodeURIComponent(threadId);
      await apiPost(managed ? `/api/auto/runs/${target}/resolve` : `/api/threads/${target}/resolve`, {
        commandId: newCommandId("resolve"),
      });
      await loadSnapshot();
      await loadThreadDetail(threadId);
      renderAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      state.submitting = false;
      renderAll();
    }
  });

  // Desktop dock tabs
  document.querySelectorAll<HTMLButtonElement>(".dock-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const dock = tab.dataset.dock as AppState["activeDockTab"];
      if (!dock) return;
      state.activeDockTab = dock;
      syncDockVisibility();
    });
  });

  // Mobile single-pane tabs
  document.querySelectorAll<HTMLButtonElement>(".mobile-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const pane = tab.dataset.pane as AppState["mobilePane"];
      if (!pane) return;
      state.mobilePane = pane;
      if (pane !== "thread") {
        state.activeDockTab = pane;
      }
      syncDockVisibility();
    });
  });

  document.getElementById("dock-pane")!.addEventListener("click", async (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>("button");
    const detail = state.threadDetail;
    if (!target || !detail) return;
    const threadId = detail.thread.id;
    if (target.dataset.fileIndex !== undefined) {
      selectedFile = detail.diff.files[Number(target.dataset.fileIndex)]?.path;
      for (const row of document.querySelectorAll("[data-file-index]")) row.setAttribute("aria-pressed", String(row === target));
      renderFilePatch(detail.diff);
      return;
    }
    if (target.id !== "refresh-diff-btn" && target.id !== "run-check-btn") return;
    const runCheck = target.id === "run-check-btn";
    if (runCheck && state.checking) return;
    try {
      if (runCheck) {
        state.checking = true;
        setError(null);
        renderDock();
        await apiPost(`/api/threads/${encodeURIComponent(threadId)}/checks`, { commandId: newCommandId("check") });
      }
      if (parseHashThreadId() === threadId) await loadThreadDetail(threadId);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (runCheck) state.checking = false;
      renderAll();
    }
  });
  document.getElementById("settings-view")!.addEventListener("click", async (event) => {
    if ((event.target as HTMLElement).id !== "refresh-providers-btn") return;
    try {
      await apiPost("/api/providers/refresh", {});
      await loadSnapshot();
      renderAll();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  });
  window.addEventListener("hashchange", () => void syncRoute());
}

function bindDockResize(): void {
  const grid = document.querySelector<HTMLElement>(".workspace-grid")!;
  const handle = document.getElementById("dock-resize")!;
  const dock = document.getElementById("dock-pane")!;
  const bounds = () => ({ min: 310, max: Math.min(780, grid.clientWidth - 620) });
  const resize = (width: number) => {
    const { min, max } = bounds();
    const next = Math.max(min, Math.min(max, Math.round(width)));
    grid.style.setProperty("--dock-width", `${next}px`);
    handle.setAttribute("aria-valuemin", String(min));
    handle.setAttribute("aria-valuemax", String(max));
    handle.setAttribute("aria-valuenow", String(next));
  };
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  handle.addEventListener("pointermove", (event) => {
    if (handle.hasPointerCapture(event.pointerId)) resize(grid.getBoundingClientRect().right - event.clientX);
  });
  handle.addEventListener("focus", () => resize(dock.clientWidth));
  handle.addEventListener("keydown", (event) => {
    const { min, max } = bounds();
    const widths: Record<string, number> = { ArrowLeft: dock.clientWidth + 24, ArrowRight: dock.clientWidth - 24, Home: min, End: max };
    if (!(event.key in widths)) return;
    event.preventDefault();
    resize(widths[event.key]!);
  });
}

async function syncRoute(): Promise<void> {
  const threadId = parseHashThreadId();
  const review = window.location.hash.endsWith("?view=checks");
  const files = window.location.hash.endsWith("?view=files");
  const turns = document.getElementById("turns-container")!;
  if (files && threadId && turns.clientHeight) scrollPositions.set(threadId, turns.scrollTop);
  else if (!files && threadId && !document.getElementById("file-review-page")!.classList.contains("hidden")) {
    state.mobilePane = "thread";
    mobileScrollTop = scrollPositions.get(threadId) ?? null;
  }
  closeMobileSidebar();
  setError(null);
  if (threadId !== state.selectedThreadId) {
    if (renderedThreadId && mobileScrollTop !== null) scrollPositions.set(renderedThreadId, mobileScrollTop);
    mobileScrollTop = null;
    state.selectedThreadId = null;
    state.threadDetail = null;
    state.mobilePane = "thread";
    state.activeDockTab = "changes";
    selectedFile = undefined;
  }
  if (review) {
    state.dockOpen = true;
    state.activeDockTab = "checks";
    state.mobilePane = "checks";
  }
  if (threadId && !state.threadDetail) {
    try {
      await loadThreadDetail(threadId);
    } catch (error) {
      if (parseHashThreadId() === threadId) setError(error instanceof Error ? error.message : String(error));
    }
  }
  renderAll();
}

async function bootstrap(): Promise<void> {
  bindEvents();
  try {
    await loadSnapshot(true);
    await syncRoute();
    connectWebSocket();
  } catch (err) {
    setError(err instanceof Error ? err.message : String(err));
  }
}

void bootstrap();

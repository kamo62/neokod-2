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

type WorkspaceTab = "plan" | "changes" | "checks" | "capabilities";

interface AppState {
  snapshot: HostSnapshot | null;
  selectedProjectId: string | null;
  selectedThreadId: string | null;
  threadDetail: ThreadDetail | null;
  dockOpen: boolean;
  threadSearch: string;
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

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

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
  return match ? decodeURIComponent(match[1]!) : null;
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

let scmProject: string | null = null;
let scmRequest = 0;

function renderProjectScm(): void {
  const details = document.getElementById("project-scm") as HTMLDetailsElement;
  const content = document.getElementById("project-scm-content")!;
  const project = state.selectedProjectId;
  if (!details.open || !project || project === scmProject) return;
  scmProject = project;
  const request = ++scmRequest;
  content.textContent = "Loading pull requests…";
  const addRefresh = (parent = content) => {
    const refresh = document.createElement("button");
    refresh.className = "link-btn";
    refresh.textContent = "Refresh pull requests";
    refresh.onclick = () => { scmProject = null; renderProjectScm(); };
    parent.append(refresh);
  };
  void apiGet<{
    repositoryUrl?: string;
    reason?: string;
    pullRequests: { number: number; title: string; url: string; draft: boolean; sourceBranch: string; targetBranch: string }[];
  }>(`/api/projects/${encodeURIComponent(project)}/scm`).then((result) => {
    if (request !== scmRequest) return;
    content.replaceChildren();
    const addLink = (url: string, label: string, parent: HTMLElement) => {
      const link = document.createElement("a");
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = label;
      parent.append(link);
    };
    const toolbar = document.createElement("div");
    toolbar.className = "scm-toolbar";
    content.append(toolbar);
    if (result.repositoryUrl) addLink(result.repositoryUrl, "Open repository", toolbar);
    addRefresh(toolbar);
    if (result.reason || !result.pullRequests.length) {
      const status = document.createElement("p");
      status.textContent = result.reason ?? "No open pull requests.";
      content.append(status);
    } else {
      const list = document.createElement("ul");
      for (const pr of result.pullRequests) {
        const item = document.createElement("li");
        addLink(pr.url, `#${pr.number} ${pr.title}${pr.draft ? " (draft)" : ""}`, item);
        const branches = document.createElement("div");
        branches.textContent = `${pr.sourceBranch} → ${pr.targetBranch}`;
        item.append(branches);
        list.append(item);
      }
      content.append(list);
    }
  }).catch((error: Error) => {
    if (request !== scmRequest) return;
    const status = document.createElement("p");
    status.textContent = error.message;
    content.replaceChildren(status);
    addRefresh();
  });
}

function renderSidebar(): void {
  renderProjectScm();
  const snap = state.snapshot;
  if (!snap) return;

  const projectList = document.getElementById("project-list")!;
  projectList.innerHTML = snap.projects
    .map((proj) => {
      const active = proj.id === state.selectedProjectId ? "active" : "";
      return `
        <li>
          <button class="project-item ${active}" data-project-id="${esc(proj.id)}" type="button">
            <span class="item-title">${esc(proj.name)}</span>
            <span class="item-meta">${esc(proj.defaultBranch)}${proj.isFixture ? " · Fixture" : ""}</span>
          </button>
        </li>
      `;
    })
    .join("");

  const threads = state.selectedProjectId
    ? snap.threads.filter((t) => t.projectId === state.selectedProjectId)
    : snap.threads;
  const query = state.threadSearch.trim().toLowerCase();
  const displayThreads = threads.filter((thread) => thread.title.toLowerCase().includes(query));

  document.getElementById("thread-count")!.textContent = String(displayThreads.length);
  const threadList = document.getElementById("thread-list")!;
  if (displayThreads.length === 0) {
    threadList.innerHTML = `<li class="muted small" style="padding: 6px 4px;">${query ? "No matching threads." : "No threads in this project."}</li>`;
  } else {
    threadList.innerHTML = displayThreads
      .map((thr) => {
        const active = thr.id === state.selectedThreadId ? "active" : "";
        const provider = thr.providerKind === "live" ? "Codex" : "Scripted ACP";
        return `
          <li>
            <a class="thread-item ${active}" href="#thread/${encodeURIComponent(thr.id)}" data-thread-id="${esc(thr.id)}">
              <span class="item-title" title="${esc(thr.title)}">${esc(thr.title)}</span>
              <span class="item-meta"><span>${provider}</span><span class="row-status" data-status="${esc(thr.status)}">${esc(statusLabel(thr.status))}</span></span>
            </a>
          </li>
        `;
      })
      .join("");
  }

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
        `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.defaultBranch)})${p.isFixture ? " [Fixture]" : ""}</option>`,
    )
    .join("");
  if (prevProject && snap.projects.some((p) => p.id === prevProject)) {
    projectSelect.value = prevProject;
  }

  const providerSelect = document.getElementById("new-provider-select") as HTMLSelectElement;
  const prevProvider = providerSelect.value as ProviderId | "";
  providerSelect.innerHTML = snap.providers
    .map((p) => {
      const label = p.kind === "live" ? p.label : "Scripted ACP";
      return `<option value="${esc(p.id)}">${esc(label)}${p.available ? "" : " (unavailable)"}</option>`;
    })
    .join("");

  if (prevProvider && snap.providers.some((p) => p.id === prevProvider)) {
    providerSelect.value = prevProvider;
  } else {
    const preferred = getPreferredProvider(snap.providers);
    if (preferred) providerSelect.value = preferred.id;
  }

  updateModelsForSelectedProvider();
}

function updateModelsForSelectedProvider(): void {
  const snap = state.snapshot;
  if (!snap) return;
  const providerSelect = document.getElementById("new-provider-select") as HTMLSelectElement;
  const modelSelect = document.getElementById("new-model-select") as HTMLSelectElement;
  const summaryBox = document.getElementById("new-provider-summary")!;
  const submitBtn = document.getElementById("start-thread-submit") as HTMLButtonElement;

  const provider = snap.providers.find((p) => p.id === providerSelect.value);
  if (!provider) return;

  const prevModel = modelSelect.value;
  if (provider.models.length === 0) {
    modelSelect.innerHTML = `<option value="">No models available</option>`;
  } else {
    modelSelect.innerHTML = provider.models
      .map((m) => `<option value="${esc(m.id)}">${esc(provider.kind === "live" ? m.label : "Deterministic fixture")}</option>`)
      .join("");
    if (prevModel && provider.models.some((m) => m.id === prevModel)) {
      modelSelect.value = prevModel;
    } else if (provider.defaultModel) {
      modelSelect.value = provider.defaultModel;
    }
  }

  summaryBox.textContent = provider.available
    ? provider.kind === "live" ? (provider.accountSummary ?? "") : "Fixture provider · runs locally without a model call"
    : provider.error ?? "Provider unavailable";
  summaryBox.classList.toggle("hidden", !summaryBox.textContent);
  summaryBox.classList.toggle("provider-unavailable", !provider.available);
  submitBtn.disabled = !provider.available || state.submitting;
}

function renderTurnCard(turn: TurnRecord): string {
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
                `<li class="tool-row"><span>${esc(tc.title)}</span><span class="row-status" data-status="${esc(tc.status)}">${esc(tc.status)}</span></li>`,
            )
            .join("")}
        </ul>
      </div>`
      : "";

  const reasonHtml = turn.statusReason
    ? `<div class="small muted">${esc(turn.statusReason)}</div>`
    : "";

  const assistantHtml = turn.assistantText
    ? `<div class="assistant-text">${esc(turn.assistantText)}</div>`
    : turn.status === "queued" || turn.status === "launching" || turn.status === "running"
      ? `<div class="muted small">Waiting for provider output...</div>`
      : `<div class="muted small">No assistant text recorded.</div>`;

  return `
    <article class="turn-card" data-turn-id="${esc(turn.id)}">
      <div class="turn-prompt">${esc(turn.prompt)}</div>
      <div class="turn-body">
        <div class="turn-header">
          <span>Turn ${turn.turnNumber}${turn.resumedSession ? " · Same provider session" : ""}</span>
          <span class="row-status" data-status="${esc(turn.status)}">${esc(statusLabel(turn.status))}</span>
        </div>
        ${planHtml}
        ${toolsHtml ? `<details class="work-log"><summary>Tool activity (${turn.toolCalls.length})</summary>${toolsHtml}</details>` : ""}
        ${assistantHtml}
        ${reasonHtml}
      </div>
    </article>
  `;
}

function renderMainPane(): void {
  const newView = document.getElementById("new-thread-view")!;
  const threadView = document.getElementById("thread-view")!;
  const autoView = document.getElementById("auto-mode-view")!;
  const autoOpen = window.location.hash === "#auto";
  autoView.classList.toggle("hidden", !autoOpen);
  document.getElementById("app")!.classList.toggle("auto-mode-open", autoOpen);
  const autoLink = document.getElementById("auto-mode-link")!;
  if (autoOpen) autoLink.setAttribute("aria-current", "page");
  else autoLink.removeAttribute("aria-current");
  if (autoOpen) {
    newView.classList.add("hidden");
    threadView.classList.add("hidden");
    unmountAutoMode ??= mountAutoMode(autoView, {
      openThread: (id) => { window.location.hash = `thread/${encodeURIComponent(id)}`; },
    });
    return;
  }
  unmountAutoMode?.();
  unmountAutoMode = undefined;

  if (!state.selectedThreadId || !state.threadDetail) {
    newView.classList.remove("hidden");
    threadView.classList.add("hidden");
    populateNewThreadForm();
    return;
  }

  newView.classList.add("hidden");
  threadView.classList.remove("hidden");

  const { thread, project, turns } = state.threadDetail;
  const managed = state.threadDetail.managedStage?.payload;
  const labels: Record<string, string> = {
    queued: "Queued", implementing: "Implementing", checking: "Checking", reviewing: "Reviewing",
    publishing: "Publishing draft PR", publication_unknown: "Publication outcome unknown",
    completed: "Ready for review", held: "Needs attention", unknown: "Outcome unknown",
  };
  const stage = typeof managed?.stage === "string" ? labels[managed.stage] : undefined;
  const header = document.getElementById("thread-header")!;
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
      ${typeof managed?.draftPrUrl === "string" && /^https:\/\/(?:github\.com\/[\w.-]+\/[\w.-]+\/pull|dev\.azure\.com\/[^/]+\/[^/]+\/_git\/[^/]+\/pullrequest)\/\d+$/.test(managed.draftPrUrl) ? `<a href="${esc(managed.draftPrUrl)}" class="code-chip" target="_blank" rel="noopener noreferrer">Draft PR</a>` : ""}
    </div>
  `;

  const alert = document.getElementById("thread-alert")!;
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

  const turnsContainer = document.getElementById("turns-container")!;
  const openLogs = new Set([...turnsContainer.querySelectorAll(".work-log[open]")]
    .map((log) => log.closest<HTMLElement>("[data-turn-id]")?.dataset.turnId));
  const nearBottom = turnsContainer.scrollHeight - turnsContainer.scrollTop - turnsContainer.clientHeight < 48;
  turnsContainer.innerHTML = turns.map(renderTurnCard).join("");
  for (const log of turnsContainer.querySelectorAll<HTMLDetailsElement>(".work-log")) {
    if (openLogs.has(log.closest<HTMLElement>("[data-turn-id]")?.dataset.turnId)) log.open = true;
  }
  if (nearBottom) turnsContainer.scrollTop = turnsContainer.scrollHeight;

  const isActive =
    thread.status === "queued" ||
    thread.status === "launching" ||
    thread.status === "running" ||
    thread.status === "stopping";

  const stopBtn = document.getElementById("stop-turn-btn") as HTMLButtonElement;
  const reviewChanges = document.getElementById("review-changes-btn")!;
  const fileCount = state.threadDetail.diff.files.length;
  reviewChanges.classList.toggle("hidden", !fileCount);
  reviewChanges.textContent = `Review ${fileCount} changed ${fileCount === 1 ? "file" : "files"}`;
  const resolveBtn = document.getElementById("resolve-unknown-btn") as HTMLButtonElement;
  const followupInput = document.getElementById("followup-input") as HTMLTextAreaElement;
  const followupSubmit = document.getElementById("followup-submit-btn") as HTMLButtonElement;
  const sessionHint = document.getElementById("followup-session-hint")!;

  stopBtn.classList.toggle("hidden", !isActive);
  stopBtn.disabled = thread.status === "stopping" || state.submitting;
  const managedUnknown = managed?.stage === "unknown" || managed?.stage === "publication_unknown";
  resolveBtn.dataset.managed = managedUnknown ? String(managed.stage) : "";
  resolveBtn.textContent = managed?.stage === "publication_unknown" ? "Reconcile publication" : "Acknowledge Outcome Unknown";
  resolveBtn.classList.toggle("hidden", !managedUnknown && thread.status !== "outcome_unknown");
  resolveBtn.disabled = state.submitting;

  const managedActive = Boolean(managed && managed.stage !== "completed" && managed.stage !== "held");
  const canFollowUp = !isActive && !managedActive && thread.status !== "outcome_unknown";
  followupInput.disabled = !canFollowUp || state.submitting;
  followupSubmit.disabled = !canFollowUp || state.submitting;

  if (thread.status === "outcome_unknown") {
    sessionHint.textContent = "Resolve Outcome unknown lock before sending follow-up prompts.";
  } else if (thread.providerSessionId && thread.sessionContinuable) {
    sessionHint.textContent = thread.providerKind === "live" ? "Codex · Same session" : "Scripted ACP · Same session";
  } else {
    sessionHint.textContent = "";
  }
}

function formatDiffHtml(unifiedDiff: string): string {
  if (!unifiedDiff.trim()) {
    return `<div class="muted small">No changes in this worktree relative to base commit yet.</div>`;
  }
  const lines = unifiedDiff.split("\n").map((line) => {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      return `<span class="diff-line-add">${esc(line)}</span>`;
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
      return `<span class="diff-line-del">${esc(line)}</span>`;
    }
    if (line.startsWith("@@")) {
      return `<span class="diff-line-hunk">${esc(line)}</span>`;
    }
    return `${esc(line)}\n`;
  });
  return `<pre class="diff-pre">${lines.join("")}</pre>`;
}

function renderDock(): void {
  const planEl = document.getElementById("dock-plan")!;
  const changesEl = document.getElementById("dock-changes")!;
  const checksEl = document.getElementById("dock-checks")!;
  const capsEl = document.getElementById("dock-capabilities")!;
  const plan = state.threadDetail?.turns.filter((turn) => turn.planSteps.length).at(-1)?.planSteps;
  planEl.innerHTML = plan ? `
    <h2 class="dock-title">Latest plan</h2>
    <ul class="plan-list">
      ${plan.map((step) => `<li><span class="row-status" data-status="${step.status === "in_progress" ? "running" : esc(step.status)}" aria-label="${esc(step.status)}"></span> ${esc(step.step)}</li>`).join("")}
    </ul>` : '<p class="muted small">No plan reported for this thread.</p>';

  // Changes pane
  if (!state.threadDetail) {
    changesEl.innerHTML = `<div class="muted small">Open or start a thread to inspect its isolated Git worktree diff.</div>`;
  } else {
    const { diff, thread } = state.threadDetail;
    const filesHtml =
      diff.files.length === 0
        ? `<div class="muted small">Working tree matches base commit ${esc(diff.baseCommit.slice(0, 8))}.</div>`
        : `<ul class="diff-file-list">
            ${diff.files
              .map(
                (f) => `
              <li class="diff-file-row">
                <span>${esc(f.path)} <span class="muted">(${esc(f.status)})</span></span>
                <span class="diff-stats"><span class="stat-add">+${f.additions}</span> <span class="stat-del">-${f.deletions}</span></span>
              </li>`,
              )
              .join("")}
          </ul>`;

    changesEl.innerHTML = `
      <div class="dock-toolbar">
        <div>
          <span class="code-chip">base ${esc(diff.baseCommit.slice(0, 8))}</span>
          <span class="code-chip">head ${esc(diff.headCommit.slice(0, 8))}</span>
          ${diff.dirty ? `<span class="pill pill-amber">Uncommitted edits</span>` : `<span class="pill pill-green">Clean tree</span>`}
        </div>
        <button id="refresh-diff-btn" class="btn btn-sm" type="button">Refresh</button>
      </div>
      <details class="muted small worktree-detail"><summary>Worktree path</summary><code>${esc(thread.worktreePath)}</code></details>
      ${filesHtml}
      ${formatDiffHtml(diff.unifiedDiff)}
    `;
  }

  // Checks pane
  if (!state.threadDetail) {
    checksEl.innerHTML = `<div class="muted small">Open or start a thread to run configured repository checks and view check evidence.</div>`;
  } else {
    const { project, checks, reviews } = state.threadDetail;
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
                <div class="small muted">Command <code>${esc(chk.commandId)}</code><br />Fingerprint <code>${esc(chk.worktreeFingerprint)}</code></div>
              </details>
            </div>
          `,
            )
            .join("");

    checksEl.innerHTML = `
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

  // Capabilities / Providers pane
  const providers = state.snapshot?.providers ?? [];
  capsEl.innerHTML = `
    <div class="dock-toolbar">
      <strong>Host Providers & Capabilities</strong>
      <button id="refresh-providers-btn" class="btn btn-sm" type="button">Re-probe</button>
    </div>
    ${providers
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
  `;
}

function syncDockVisibility(): void {
  const app = document.getElementById("app")!;
  const dockToggle = document.getElementById("toggle-dock-btn")!;
  dockToggle.setAttribute("aria-expanded", String(state.dockOpen && !app.classList.contains("auto-mode-open")));
  dockToggle.classList.toggle("hidden", app.classList.contains("auto-mode-open"));
  app.classList.toggle("workspace-open", state.dockOpen);
  const tabs = document.querySelectorAll<HTMLButtonElement>(".dock-tab");
  tabs.forEach((t) => {
    t.classList.toggle("active", t.dataset.dock === state.activeDockTab);
  });
  const sections: Array<[string, WorkspaceTab]> = [
    ["dock-plan", "plan"],
    ["dock-changes", "changes"],
    ["dock-checks", "checks"],
    ["dock-capabilities", "capabilities"],
  ];
  for (const [id, key] of sections) {
    document.getElementById(id)!.classList.toggle("active", state.activeDockTab === key);
  }

  const mobileTabs = document.querySelectorAll<HTMLButtonElement>(".mobile-tab");
  mobileTabs.forEach((t) => {
    t.classList.toggle("active", t.dataset.pane === state.mobilePane);
  });

  const mainPane = document.getElementById("main-pane")!;
  const dockPane = document.getElementById("dock-pane")!;
  if (state.mobilePane === "thread") {
    mainPane.classList.add("active-mobile-pane");
    dockPane.classList.remove("active-mobile-pane");
  } else {
    mainPane.classList.remove("active-mobile-pane");
    dockPane.classList.add("active-mobile-pane");
  }
}

function renderAll(): void {
  renderHostStatus();
  renderSidebar();
  renderMainPane();
  renderDock();
  syncDockVisibility();
}

async function loadSnapshot(resetCursor = false): Promise<void> {
  const snap = await apiGet<HostSnapshot>("/api/snapshot");
  if (!resetCursor && snap.latestSeq < Math.max(state.lastSeq, state.snapshot?.latestSeq ?? 0)) return;
  state.snapshot = snap;
  if (resetCursor) state.lastSeq = snap.latestSeq;
  if (!state.selectedProjectId && snap.projects.length > 0) {
    state.selectedProjectId = snap.projects[0]!.id;
  }
}

async function loadThreadDetail(threadId: string): Promise<void> {
  const detail = await apiGet<ThreadDetail>(
    `/api/threads/${encodeURIComponent(threadId)}`,
  );
  if (!state.threadDetail && state.activeDockTab === "capabilities") state.activeDockTab = "changes";
  state.selectedThreadId = threadId;
  state.selectedProjectId = detail.thread.projectId;
  state.threadDetail = detail;
  setHashThreadId(threadId);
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

  // Update thread summary status if we have it
  if (ev.threadId && newerThanSnapshot) {
    const summary = state.snapshot.threads.find((t) => t.id === ev.threadId);
    if (summary) {
      if (ev.type === "turn.queued") summary.status = "queued";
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
}

function bindEvents(): void {
  for (const id of ["new-prompt-input", "followup-input"]) {
    const input = document.getElementById(id) as HTMLTextAreaElement;
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.isComposing) {
        event.preventDefault();
        input.form?.requestSubmit();
      }
    });
  }
  document.getElementById("review-changes-btn")!.addEventListener("click", () => {
    state.dockOpen = true;
    state.activeDockTab = "changes";
    if (window.matchMedia("(max-width: 960px)").matches) state.mobilePane = "changes";
    syncDockVisibility();
  });
  document.getElementById("toggle-dock-btn")!.addEventListener("click", () => {
    state.dockOpen = !state.dockOpen;
    if (!state.threadDetail && state.dockOpen) state.activeDockTab = "capabilities";
    syncDockVisibility();
  });
  document.getElementById("thread-search")!.addEventListener("input", (event) => {
    state.threadSearch = (event.currentTarget as HTMLInputElement).value;
    renderSidebar();
  });
  document.getElementById("auto-mode-link")!.addEventListener("click", closeMobileSidebar);
  document.getElementById("project-scm")!.addEventListener("toggle", renderProjectScm);
  // Mobile sidebar toggle
  document.getElementById("mobile-menu-btn")!.addEventListener("click", () => {
    const sidebar = document.getElementById("sidebar")!;
    const open = sidebar.classList.toggle("open");
    document.getElementById("sidebar-backdrop")!.classList.toggle("hidden", !open);
  });
  document.getElementById("sidebar-backdrop")!.addEventListener("click", closeMobileSidebar);

  // New Thread button & brand link
  const goNewThread = () => {
    state.selectedThreadId = null;
    state.threadDetail = null;
    state.dockOpen = false;
    state.mobilePane = "thread";
    setHashThreadId(null);
    setError(null);
    closeMobileSidebar();
    renderAll();
  };
  document.getElementById("new-thread-btn")!.addEventListener("click", goNewThread);
  document.getElementById("brand-link")!.addEventListener("click", (e) => {
    e.preventDefault();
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

  document.getElementById("thread-list")!.addEventListener("click", async (e) => {
    const link = (e.target as HTMLElement).closest<HTMLAnchorElement>("[data-thread-id]");
    if (!link) return;
    e.preventDefault();
    const threadId = link.dataset.threadId;
    if (!threadId) return;
    setError(null);
    state.mobilePane = "thread";
    closeMobileSidebar();
    try {
      await loadThreadDetail(threadId);
      renderAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  });

  document.getElementById("new-project-select")!.addEventListener("change", (event) => {
    state.selectedProjectId = (event.currentTarget as HTMLSelectElement).value;
    renderSidebar();
  });

  // Provider change in New Thread form
  document.getElementById("new-provider-select")!.addEventListener("change", () => {
    updateModelsForSelectedProvider();
  });

  // Create Thread form submit
  document.getElementById("new-thread-form")!.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (state.submitting) return;
    setError(null);
    const projectId = (document.getElementById("new-project-select") as HTMLSelectElement).value;
    const providerId = (document.getElementById("new-provider-select") as HTMLSelectElement).value;
    const model = (document.getElementById("new-model-select") as HTMLSelectElement).value;
    const promptInput = document.getElementById("new-prompt-input") as HTMLTextAreaElement;
    const prompt = promptInput.value.trim();
    if (!prompt) return;

    state.submitting = true;
    updateModelsForSelectedProvider();
    try {
      const receipt = await apiPost<{ result: { thread: ThreadRecord } }>("/api/threads", {
        commandId: newCommandId("create-thr"),
        projectId,
        providerId,
        model,
        prompt,
      });
      promptInput.value = "";
      await loadSnapshot();
      await loadThreadDetail(receipt.result.thread.id);
      renderAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      state.submitting = false;
      renderAll();
    }
  });

  // Follow-up form submit
  document.getElementById("followup-form")!.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (state.submitting || !state.selectedThreadId) return;
    setError(null);
    const input = document.getElementById("followup-input") as HTMLTextAreaElement;
    const prompt = input.value.trim();
    if (!prompt) return;

    state.submitting = true;
    renderMainPane();
    try {
      await apiPost(`/api/threads/${encodeURIComponent(state.selectedThreadId)}/turns`, {
        commandId: newCommandId("turn"),
        prompt,
      });
      input.value = "";
      await loadThreadDetail(state.selectedThreadId);
      renderAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      state.submitting = false;
      renderAll();
    }
  });

  // Stop turn button
  document.getElementById("stop-turn-btn")!.addEventListener("click", async () => {
    if (state.submitting || !state.selectedThreadId) return;
    setError(null);
    state.submitting = true;
    renderMainPane();
    try {
      await apiPost(`/api/threads/${encodeURIComponent(state.selectedThreadId)}/stop`, {
        commandId: newCommandId("stop"),
      });
      await loadThreadDetail(state.selectedThreadId);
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
    if (state.submitting || !state.selectedThreadId) return;
    const managed = document.getElementById("resolve-unknown-btn")!.dataset.managed;
    if (managed === "unknown" && !window.confirm("Confirm the interrupted process has stopped before releasing this ticket.")) return;
    if (managed === "publication_unknown" && !window.confirm("Check the remote repository for this attempt's PR. If no PR exists, the ticket will be released for retry.")) return;
    setError(null);
    state.submitting = true;
    renderMainPane();
    try {
      const target = encodeURIComponent(state.selectedThreadId);
      await apiPost(managed ? `/api/auto/runs/${target}/resolve` : `/api/threads/${target}/resolve`, {
        commandId: newCommandId("resolve"),
      });
      await loadSnapshot();
      await loadThreadDetail(state.selectedThreadId);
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

  // Delegated dock buttons (Refresh Diff, Run Check, Re-probe Providers)
  document.getElementById("dock-pane")!.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    if (target.id === "refresh-diff-btn" && state.selectedThreadId) {
      try {
        await loadThreadDetail(state.selectedThreadId);
        renderAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } else if (target.id === "run-check-btn" && state.selectedThreadId && !state.checking) {
      state.checking = true;
      setError(null);
      renderDock();
      try {
        await apiPost(`/api/threads/${encodeURIComponent(state.selectedThreadId)}/checks`, {
          commandId: newCommandId("check"),
        });
        await loadThreadDetail(state.selectedThreadId);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        state.checking = false;
        renderAll();
      }
    } else if (target.id === "refresh-providers-btn") {
      try {
        await apiPost("/api/providers/refresh", {});
        await loadSnapshot();
        renderAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  });

  // Hash navigation (reload / back-forward / deep link)
  window.addEventListener("hashchange", async () => {
    const hashId = parseHashThreadId();
    if (hashId && hashId !== state.selectedThreadId) {
      try {
        await loadThreadDetail(hashId);
        renderAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } else if (!hashId) {
      state.selectedThreadId = null;
      state.threadDetail = null;
      renderAll();
    }
  });
}

async function bootstrap(): Promise<void> {
  bindEvents();
  try {
    await loadSnapshot(true);
    const initialThreadId = parseHashThreadId();
    if (initialThreadId) {
      try {
        await loadThreadDetail(initialThreadId);
      } catch {
        setHashThreadId(null);
      }
    }
    renderAll();
    connectWebSocket();
  } catch (err) {
    setError(err instanceof Error ? err.message : String(err));
  }
}

void bootstrap();

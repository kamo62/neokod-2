import {
  createAutoModeClient,
  type AutoConfig,
  type AutoModeClient,
  type AutoPolicy,
  type AutoPolicyInput,
  type AutoPreview,
  type AutoPreviewItem,
  type AutoQueueItemView,
  type AutoQueueState,
} from "./client.ts";

export { createAutoModeClient } from "./client.ts";
export type { AutoModeClient } from "./client.ts";

interface MountOptions {
  basePath?: string;
  client?: AutoModeClient;
  openThread?: (threadId: string) => void;
  refreshMs?: number;
}

const stateLabels: Record<AutoQueueState, string> = {
  matched: "Matched",
  skipped: "Skipped",
  queued: "Queued",
  running: "Running",
  needs_attention: "Needs attention",
  completed: "Completed",
};

const queueStates: AutoQueueState[] = ["needs_attention", "running", "queued", "matched", "completed", "skipped"];

const markup = `
  <header class="auto-section-head">
    <div><h2>Queue</h2><p class="auto-muted" data-tracker></p></div>
    <div class="auto-actions">
      <button type="button" data-refresh>Refresh</button>
      <button type="button" data-open-batch hidden>Queue tickets</button>
      <button type="button" data-open-policies hidden>Policies</button>
    </div>
  </header>
  <p role="alert" data-error></p>
  <p role="status" data-status>Loading Auto Mode…</p>
  <section aria-label="Auto Mode queue" data-queue-section hidden>
    <div class="auto-queue" data-queue></div>
  </section>
  <details class="auto-section" data-policy-section hidden>
    <summary>Policies</summary>
    <div class="auto-policy-list" data-policies></div>
    <div class="auto-preview" data-policy-preview aria-live="polite"></div>
    <details class="auto-setup" data-setup>
      <summary>Set up a policy</summary>
    <form class="auto-form" data-policy-form>
      <div class="auto-fields">
        <label class="auto-field">Policy name<input name="name" required maxlength="120"></label>
        <label class="auto-field">Saved Jira filter ID<input name="filterId" list="auto-filters" placeholder="Optional for ticket batches"></label>
        <datalist id="auto-filters"></datalist>
        <label class="auto-field">Repository<select name="projectId" required></select></label>
        <label class="auto-field">Target branch<input name="targetBranch" required></label>
        <label class="auto-field">Implementer<select name="implementer" required></select></label>
        <label class="auto-field">Implementation model<select name="implementerModel" required></select></label>
        <label class="auto-field">Reviewer<select name="reviewer" required></select></label>
        <label class="auto-field">Review model<select name="reviewerModel" required></select></label>
        <label class="auto-field">Required check<select name="checkPresetId" required></select></label>
        <label class="auto-field">Allowed Jira projects<input name="allowedProjectKeys" required placeholder="For example, ENG, OPS"></label>
        <label class="auto-field">Allowed Jira statuses<input name="allowedStatuses" required placeholder="For example, Ready for Agent"></label>
        <label class="auto-field" data-concurrency>Concurrent tickets<input name="concurrency" type="number" min="1" value="1" required></label>
        <label class="auto-field">Run time limit in minutes<input name="timeoutMinutes" type="number" min="1" placeholder="Host default"></label>
        <label class="auto-field">Retry limit<input name="retryLimit" type="number" min="0" value="1" required></label>
        <details class="auto-wide">
          <summary>Ticket-to-repository mappings</summary>
          <div class="auto-fields" data-mappings></div>
          <button type="button" data-add-mapping>Add mapping</button>
        </details>
        <label data-publish hidden><input name="publishDraftPr" type="checkbox"> Open a draft PR after checks and review pass</label>
      </div>
      <div class="auto-actions">
        <button type="submit" data-preview-policy>Preview filter</button>
        <button type="button" data-primary data-save-policy>Save policy</button>
      </div>
    </form>
    </details>
  </details>
  <details class="auto-section" data-batch hidden>
    <summary>Queue Jira tickets</summary>
    <form class="auto-form" data-batch-form>
      <div class="auto-fields">
        <label class="auto-field">Policy<select name="policyId" required></select></label>
        <label class="auto-field">Ticket keys<textarea name="issueKeys" rows="2" required placeholder="For example, ENG-12, ENG-34"></textarea></label>
      </div>
      <div class="auto-actions">
        <button type="submit">Dry run</button>
        <button type="button" data-primary data-submit-batch disabled>Queue selected</button>
      </div>
    </form>
    <div class="auto-preview" data-batch-preview aria-live="polite"></div>
  </details>
`;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function option(value: string, text: string): HTMLOptionElement {
  const node = element("option", undefined, text);
  node.value = value;
  return node;
}

function replaceOptions(select: HTMLSelectElement, options: { value: string; text: string }[], placeholder: string): void {
  const prior = select.value;
  select.replaceChildren(option("", placeholder), ...options.map((entry) => option(entry.value, entry.text)));
  if (options.some((entry) => entry.value === prior)) select.value = prior;
  else if (options.length === 1) select.value = options[0]?.value ?? "";
}

function uniqueList(text: string, separator: RegExp): string[] {
  return Array.from(new Set(text.split(separator).map((entry) => entry.trim()).filter(Boolean)));
}

function formValue(form: HTMLFormElement, field: string): string {
  const value = new FormData(form).get(field);
  return typeof value === "string" ? value.trim() : "";
}

function action(label: string, callback: () => void): HTMLButtonElement {
  const button = element("button", undefined, label);
  button.type = "button";
  button.dataset.action = "";
  button.addEventListener("click", callback);
  return button;
}

function ticketSummary(item: AutoPreviewItem | AutoQueueItemView, projectName?: string): HTMLDivElement {
  const detail = element("div", "auto-summary");
  detail.append(element("strong", undefined, [item.issueKey, item.title].filter(Boolean).join(" · ")));
  detail.append(element("span", "auto-muted", [stateLabels[item.state], projectName].filter(Boolean).join(" · ")));
  if (item.reason) detail.append(element("p", undefined, item.reason));
  return detail;
}

function externalLink(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

export function mountAutoMode(container: HTMLElement, options: MountOptions = {}): () => void {
  const client = options.client ?? createAutoModeClient(options.basePath);
  const signalController = new AbortController();
  const { signal } = signalController;
  const panel = element("div", "neokod-auto");
  panel.innerHTML = markup;
  container.append(panel);

  const find = <T extends HTMLElement>(selector: string): T => {
    const node = panel.querySelector<T>(selector);
    if (!node) throw new Error(`Missing Auto Mode element ${selector}.`);
    return node;
  };
  const field = <T extends HTMLElement>(name: string): T => find<T>(`[name="${name}"]`);
  const policySection = find<HTMLDetailsElement>("[data-policy-section]");
  const batchSection = find<HTMLDetailsElement>("[data-batch]");
  const setup = find<HTMLDetailsElement>("[data-setup]");
  const status = find("[data-status]");
  const error = find("[data-error]");
  const form = find<HTMLFormElement>("[data-policy-form]");
  const batchForm = find<HTMLFormElement>("[data-batch-form]");
  const saveButton = find<HTMLButtonElement>("[data-save-policy]");
  const previewPolicyButton = find<HTMLButtonElement>("[data-preview-policy]");
  const submitBatch = find<HTMLButtonElement>("[data-submit-batch]");
  const policyPreview = find("[data-policy-preview]");
  const batchPreview = find("[data-batch-preview]");

  let config: AutoConfig | undefined;
  let policies: AutoPolicy[] = [];
  let queue: AutoQueueItemView[] = [];
  let queueVersion = "";
  let policyVersion = "";
  let busy = false;
  let refreshVersion = 0;
  let pollRunning = false;
  let previewedPolicyInput: string | undefined;
  const previewedPolicies = new Map<string, AutoPolicy["revision"]>();
  let previewedBatch: { key: string; eligible: string[]; selected: Set<string> } | undefined;
  const batchCommandIds = new Map<string, string>();

  function getProjectName(id: string | null): string | undefined {
    return config?.projects.find((project) => project.id === id)?.name ?? id ?? undefined;
  }

  function getProfileName(profile: AutoPolicyInput["implementer"]): string {
    const provider = config?.providers.find((entry) => entry.id === profile.providerId);
    const model = provider?.models.find((entry) => entry.id === profile.model);
    return `${provider?.label ?? profile.providerId} · ${model?.label ?? profile.model}`;
  }

  function planSummary(policy: AutoPolicyInput): string {
    const check = config?.checkPresets.find((entry) => entry.id === policy.checkPresetId)?.label;
    return [
      getProjectName(policy.projectId),
      policy.targetBranch,
      `Implementer ${getProfileName(policy.implementer)}`,
      `Reviewer ${getProfileName(policy.reviewer)}`,
      check,
    ].filter(Boolean).join(" / ");
  }

  function readPolicy(): AutoPolicyInput {
    const mappings = Array.from(panel.querySelectorAll<HTMLElement>("[data-mapping]")).flatMap((row) => {
      const key = row.querySelector("input")?.value.trim().toUpperCase();
      const projectId = row.querySelector("select")?.value;
      return key && projectId ? [[key, projectId]] : [];
    });
    const timeout = Number(formValue(form, "timeoutMinutes"));
    return {
      name: formValue(form, "name"),
      filterId: formValue(form, "filterId") || null,
      projectId: formValue(form, "projectId"),
      targetBranch: formValue(form, "targetBranch"),
      allowedProjectKeys: uniqueList(formValue(form, "allowedProjectKeys").toUpperCase(), /[,\s]+/),
      allowedStatuses: uniqueList(formValue(form, "allowedStatuses"), /[,\n]+/),
      ...(mappings.length ? { issueProjectMappings: Object.fromEntries(mappings) } : {}),
      implementer: {
        providerId: formValue(form, "implementer") as AutoPolicyInput["implementer"]["providerId"],
        model: formValue(form, "implementerModel"),
      },
      reviewer: {
        providerId: formValue(form, "reviewer") as AutoPolicyInput["reviewer"]["providerId"],
        model: formValue(form, "reviewerModel"),
      },
      checkPresetId: formValue(form, "checkPresetId") as AutoPolicyInput["checkPresetId"],
      concurrency: Number(formValue(form, "concurrency")),
      ...(timeout ? { timeoutMs: timeout * 60_000 } : {}),
      retryLimit: Number(formValue(form, "retryLimit")),
      publishDraftPr: !find("[data-publish]").hidden && field<HTMLInputElement>("publishDraftPr").checked,
    };
  }

  function readBatch(): { policy: AutoPolicy | undefined; issueKeys: string[]; key: string } {
    const policy = policies.find((entry) => entry.id === formValue(batchForm, "policyId"));
    const issueKeys = uniqueList(formValue(batchForm, "issueKeys").toUpperCase(), /[,\s]+/);
    return { policy, issueKeys, key: JSON.stringify([policy?.id, policy?.revision, issueKeys]) };
  }

  function updateButtons(): void {
    const draft = readPolicy();
    previewPolicyButton.disabled = busy || !draft.filterId;
    saveButton.disabled = busy || Boolean(draft.filterId && previewedPolicyInput !== JSON.stringify(draft));
    submitBatch.disabled = busy || !previewedBatch?.selected.size || previewedBatch.key !== readBatch().key;
    find<HTMLButtonElement>("[data-refresh]").disabled = busy;
    find<HTMLButtonElement>("[data-open-batch]").disabled = !policies.length;
    for (const button of panel.querySelectorAll<HTMLButtonElement>("[data-action], [data-batch-form] button[type=submit]")) {
      button.disabled = busy;
    }
  }

  function showConfig(next: AutoConfig): void {
    config = next;
    find("[data-tracker]").textContent = next.trackerLabel ?? "";
    const available = next.available !== false;
    for (const section of ["[data-policy-section]", "[data-batch]", "[data-queue-section]", "[data-open-batch]", "[data-open-policies]"]) {
      find(section).hidden = !available;
    }
    if (!available) {
      status.textContent = next.reason ?? "The host has no Auto Mode connection configured.";
      return;
    }
    const project = field<HTMLSelectElement>("projectId");
    mapProjects(project);
    for (const select of panel.querySelectorAll<HTMLSelectElement>("[data-mapping] select")) mapProjects(select);
    const check = field<HTMLSelectElement>("checkPresetId");
    replaceOptions(check, next.checkPresets.map((item) => ({ value: item.id, text: item.label })), "Choose a check");
    if (!field<HTMLInputElement>("targetBranch").value) selectProject();
    for (const name of ["implementer", "reviewer"] as const) {
      replaceOptions(field(name), next.providers.filter((provider) => provider.available).map((provider) => ({
        value: provider.id, text: provider.label,
      })), "Choose a provider");
      selectModels(name);
    }
    const filters = find<HTMLDataListElement>("datalist");
    filters.replaceChildren(...(next.filters ?? []).map((entry) => option(entry.id, entry.name)));
    const concurrency = field<HTMLInputElement>("concurrency");
    const maximum = next.limits?.maxConcurrency ?? 1;
    concurrency.max = String(maximum);
    if (Number(concurrency.value) > maximum) concurrency.value = String(maximum);
    find("[data-concurrency]").hidden = maximum <= 1;
    updatePublicationControl();
    status.textContent = next.projects.length ? "" : "Add a local Git project in Threads before creating a policy.";
    updateButtons();
  }

  function mapProjects(select: HTMLSelectElement): void {
    replaceOptions(select, (config?.projects ?? []).map((item) => ({ value: item.id, text: item.name })), "Choose a repository");
  }

  function addMapping(): void {
    const row = element("div", "auto-actions auto-wide");
    row.dataset.mapping = "";
    const ticketLabel = element("label", "auto-field");
    const ticket = element("input");
    ticket.required = true;
    ticketLabel.append("Ticket key", ticket);
    const repositoryLabel = element("label", "auto-field");
    const repository = element("select");
    repository.required = true;
    mapProjects(repository);
    repositoryLabel.append("Mapped repository", repository);
    row.append(ticketLabel, repositoryLabel, action("Remove mapping", () => {
      row.remove();
      reconcilePolicy();
    }));
    find("[data-mappings]").append(row);
    ticket.focus();
  }

  function selectProject(): void {
    const project = config?.projects.find((item) => item.id === field<HTMLSelectElement>("projectId").value);
    field<HTMLInputElement>("targetBranch").value = project?.defaultBranch ?? "";
    field<HTMLSelectElement>("checkPresetId").value = project?.checkPresetId ?? "";
    updatePublicationControl();
  }

  function updatePublicationControl(): void {
    const project = config?.projects.find((item) => item.id === field<HTMLSelectElement>("projectId").value);
    const control = find("[data-publish]");
    control.hidden = !project?.draftPr;
    if (control.hidden) field<HTMLInputElement>("publishDraftPr").checked = false;
  }

  function selectModels(role: "implementer" | "reviewer"): void {
    const provider = config?.providers.find((item) => item.id === field<HTMLSelectElement>(role).value);
    const select = field<HTMLSelectElement>(`${role}Model`);
    replaceOptions(select, (provider?.models ?? []).map((model) => ({ value: model.id, text: model.label })), "Choose a model");
    if (!select.value && provider?.defaultModel) select.value = provider.defaultModel;
  }

  function renderPreview(root: HTMLElement, result: AutoPreview, policy: AutoPolicyInput, selectable = false): void {
    const rows = element("ul", "auto-rows");
    for (const item of result.items) {
      const row = element("li", "auto-row");
      row.append(ticketSummary(item, getProjectName(item.projectId)));
      if (selectable && previewedBatch?.eligible.includes(item.issueKey)) {
        const label = element("label", "auto-actions");
        const input = element("input");
        input.type = "checkbox";
        input.checked = previewedBatch.selected.has(item.issueKey);
        input.setAttribute("aria-label", `Queue ${item.issueKey}`);
        input.addEventListener("change", () => {
          if (input.checked) previewedBatch?.selected.add(item.issueKey);
          else previewedBatch?.selected.delete(item.issueKey);
          updateButtons();
        });
        label.append(input, "Include");
        row.append(label);
      }
      rows.append(row);
    }
    const summary = `${result.matchedCount} ticket${result.matchedCount === 1 ? "" : "s"} matched`;
    const title = result.filter ? `${result.filter.name} · ${summary}` : summary;
    root.replaceChildren(
      element("h3", undefined, title),
      element("p", "auto-muted", planSummary(policy)),
      result.items.length ? rows : element("p", "auto-muted", "No tickets to show."),
    );
  }

  function renderPolicies(force = false): void {
    const version = JSON.stringify([policies, [...previewedPolicies]]);
    if (!force && version === policyVersion) return;
    policyVersion = version;
    const root = find("[data-policies]");
    replaceOptions(field("policyId"), policies.map((policy) => ({
      value: policy.id, text: policy.paused ? `${policy.name} (paused)` : policy.name,
    })), "Choose a policy");
    if (!policies.length) {
      root.replaceChildren(element("p", "auto-muted", "No policies saved yet."));
      return;
    }
    const rows = element("ul", "auto-rows");
    for (const policy of policies) {
      const row = element("li", "auto-row");
      const summary = element("div", "auto-summary");
      summary.append(
        element("strong", undefined, policy.name),
        element("span", "auto-muted", [
          policy.paused ? "Paused" : "Enabled",
          policy.filter?.name ?? (policy.filterId ? `Filter ${policy.filterId}` : "Ticket batches"),
          getProjectName(policy.projectId),
        ].filter(Boolean).join(" · ")),
      );
      if (policy.lastError) summary.append(element("p", undefined, policy.lastError));
      const controls = element("div", "auto-actions");
      if (policy.filterId) {
        controls.append(action("Dry run", () => run(async () => {
          const result = await client.preview(policy, undefined, signal);
          previewedPolicies.set(policy.id, policy.revision);
          renderPreview(policyPreview, result, policy);
          renderPolicies();
          policyPreview.scrollIntoView({ block: "nearest" });
        })));
      }
      if (!policy.paused || !policy.filterId || previewedPolicies.get(policy.id) === policy.revision) {
        controls.append(action(policy.paused ? "Enable" : "Pause", () => run(async () => {
          await client.setPaused(policy.id, !policy.paused, signal);
          status.textContent = policy.paused ? `${policy.name} enabled.` : `${policy.name} paused.`;
          await refreshLists();
        })));
      } else {
        controls.append(element("p", "auto-muted", "Dry run before enabling."));
      }
      row.append(summary, controls);
      rows.append(row);
    }
    root.replaceChildren(rows);
  }

  function renderQueue(): void {
    const version = JSON.stringify(queue);
    if (version === queueVersion) return;
    queueVersion = version;
    const root = find("[data-queue]");
    if (!queue.length) {
      root.replaceChildren(element("p", "auto-muted", "No tickets queued yet."));
      return;
    }
    root.replaceChildren();
    for (const state of queueStates) {
      const items = queue.filter((item) => item.state === state);
      if (!items.length) continue;
      const group = element("section", "auto-group");
      if (state === "needs_attention") group.dataset.attention = "";
      const list = element("ul", "auto-rows");
      group.append(element("h3", undefined, `${stateLabels[state]} (${items.length})`), list);
      for (const item of items) {
        const row = element("li", "auto-row");
        const detail = ticketSummary(item, getProjectName(item.projectId));
        const policy = policies.find((candidate) => candidate.id === item.policyId);
        if (policy) detail.append(element("span", "auto-muted", policy.name));
        const controls = element("div", "auto-actions");
        if (item.threadId) {
          const threadId = item.threadId;
          const link = element("a", undefined, "Open thread");
          link.href = `#thread/${encodeURIComponent(threadId)}`;
          if (options.openThread) {
            link.addEventListener("click", (event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              options.openThread?.(threadId);
            });
          }
          controls.append(link);
        }
        const url = item.draftPrUrl ? externalLink(item.draftPrUrl) : null;
        if (url) {
          const link = element("a", undefined, "Draft pull request");
          link.href = url.href;
          controls.append(link);
        }
        if (item.canRetry) {
          controls.append(action("Retry", () => run(async () => {
            await client.retry(item.id, signal);
            await refreshLists();
          })));
        }
        if (item.canStop ?? (["queued", "running"].includes(item.state) && Boolean(item.threadId))) {
          controls.append(action("Stop", () => run(async () => {
            await client.stop(item.threadId ?? item.id, signal);
            await refreshLists();
          })));
        }
        row.append(detail, controls);
        list.append(row);
      }
      root.append(group);
    }
  }

  async function refreshLists(): Promise<void> {
    const version = ++refreshVersion;
    const [nextPolicies, nextQueue] = await Promise.all([client.policies(signal), client.queue(signal)]);
    if (version !== refreshVersion || signal.aborted) return;
    policies = nextPolicies;
    queue = nextQueue;
    renderPolicies();
    renderQueue();
    reconcileBatch();
    updateButtons();
  }

  async function reset(): Promise<void> {
    showConfig(await client.config(signal));
    if (config?.available !== false) await refreshLists();
  }

  function run(operation: () => Promise<void>): void {
    if (busy || signal.aborted) return;
    busy = true;
    error.textContent = "";
    updateButtons();
    void operation().catch(report).finally(() => {
      busy = false;
      if (!signal.aborted) updateButtons();
    });
  }

  function report(cause: unknown): void {
    if (!signal.aborted) {
      status.textContent = "";
      error.textContent = cause instanceof Error ? cause.message : String(cause);
    }
  }

  function reconcilePolicy(): void {
    if (previewedPolicyInput !== JSON.stringify(readPolicy())) {
      previewedPolicyInput = undefined;
      policyPreview.replaceChildren();
    }
    updateButtons();
  }

  function reconcileBatch(): void {
    if (previewedBatch && previewedBatch.key !== readBatch().key) {
      previewedBatch = undefined;
      batchPreview.replaceChildren();
    }
    updateButtons();
  }

  find("[data-open-policies]").addEventListener("click", () => {
    policySection.open = true;
    if (!policies.length) setup.open = true;
    policySection.scrollIntoView({ block: "nearest" });
    policySection.querySelector("summary")?.focus({ preventScroll: true });
  });
  find("[data-open-batch]").addEventListener("click", () => {
    batchSection.open = true;
    batchSection.scrollIntoView({ block: "nearest" });
    field("policyId").focus({ preventScroll: true });
  });
  for (const control of ["projectId", "implementer", "reviewer"] as const) {
    field(control).addEventListener("change", () => {
      if (control === "projectId") selectProject();
      else selectModels(control);
      reconcilePolicy();
    });
  }
  form.addEventListener("input", reconcilePolicy);
  batchForm.addEventListener("input", reconcileBatch);
  batchForm.addEventListener("change", reconcileBatch);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const policy = readPolicy();
    if (!policy.filterId) return;
    run(async () => {
      const result = await client.preview(policy, undefined, signal);
      if (JSON.stringify(policy) !== JSON.stringify(readPolicy())) return;
      previewedPolicyInput = JSON.stringify(policy);
      renderPreview(policyPreview, result, policy);
      policyPreview.scrollIntoView({ block: "nearest" });
    });
  });
  saveButton.addEventListener("click", () => {
    if (!form.reportValidity()) return;
    run(async () => {
      const draft = readPolicy();
      const saved = await client.create(draft, signal);
      if (draft.filterId && previewedPolicyInput === JSON.stringify(draft)) {
        previewedPolicies.set(saved.id, saved.revision);
      }
      status.textContent = `${saved.name} saved.`;
      field<HTMLInputElement>("name").value = "";
      previewedPolicyInput = undefined;
      setup.open = false;
      await refreshLists();
      field<HTMLSelectElement>("policyId").value = saved.id;
      reconcileBatch();
    });
  });
  batchForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const batch = readBatch();
    const { policy } = batch;
    if (!policy || !batch.issueKeys.length) {
      error.textContent = "Select a policy and enter at least one ticket key.";
      return;
    }
    run(async () => {
      const result = await client.preview(policy, batch.issueKeys, signal);
      if (batch.key !== readBatch().key) return;
      const eligible = result.items.filter((item) => item.state === "matched").map((item) => item.issueKey);
      previewedBatch = { key: batch.key, eligible, selected: new Set(eligible) };
      renderPreview(batchPreview, result, policy, true);
    });
  });
  submitBatch.addEventListener("click", () => {
    const { policy, key } = readBatch();
    if (!policy || !previewedBatch || previewedBatch.key !== key) return;
    const issueKeys = previewedBatch.eligible.filter((issueKey) => previewedBatch?.selected.has(issueKey));
    if (!issueKeys.length) return;
    const payload = JSON.stringify([policy.id, issueKeys]);
    const commandId = batchCommandIds.get(payload) ?? crypto.randomUUID();
    batchCommandIds.set(payload, commandId);
    run(async () => {
      const result = await client.batch(policy.id, issueKeys, commandId, signal);
      batchCommandIds.delete(payload);
      status.textContent = `Batch recorded for ${result.items.length} ticket${result.items.length === 1 ? "" : "s"}.`;
      previewedBatch = undefined;
      batchPreview.replaceChildren();
      field<HTMLTextAreaElement>("issueKeys").value = "";
      await refreshLists();
    });
  });
  find("[data-add-mapping]").addEventListener("click", addMapping);
  find("[data-refresh]").addEventListener("click", () => run(reset));
  run(reset);
  const timer = setInterval(() => {
    if (busy || pollRunning || !config || config.available === false || document.visibilityState === "hidden") return;
    pollRunning = true;
    void refreshLists().catch(report).finally(() => { pollRunning = false; });
  }, options.refreshMs ?? 3_000);

  return () => {
    signalController.abort();
    clearInterval(timer);
    panel.remove();
  };
}

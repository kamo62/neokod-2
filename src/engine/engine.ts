import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type {
  GitPort,
  IssueSnapshot,
  ProviderAdapter,
  RunningProviderTurn,
} from "./ports.ts";
import { EngineError, JournalStore } from "./store.ts";
import { hashCanonicalPayload } from "../shared/canonical.ts";
import type {
  CheckPresetId,
  CheckRecord,
  CheckRecordView,
  CommandReceipt,
  HostSnapshot,
  IssueClaimRecord,
  IssueRef,
  JournalEvent,
  PlanStep,
  ProjectRecord,
  ProviderId,
  ProviderStatus,
  PublicationGateResult,
  ReviewRecord,
  ReviewVerdictKind,
  RunProfileConfig,
  ThreadDetail,
  ThreadRecord,
  ThreadSourceKind,
  ToolCallItem,
  TurnRecord,
  TurnStatus,
} from "../shared/types.ts";

export interface NeokodEngineOptions {
  dataDir: string;
  dbPath?: string;
  fixtureRepoPath?: string;
  worktreesDir?: string;
  allowedRepoRoots?: string[];
  git: GitPort;
  providers: ProviderAdapter[];
  holdDispatch?: boolean;
  hostVersion?: string;
}

export interface RegisterProjectInput {
  repoPath: string;
  name?: string;
  checkPresetId?: CheckPresetId;
}

export interface CreateThreadInput {
  projectId: string;
  providerId: ProviderId;
  model?: string;
  prompt: string;
  title?: string;
  sourceKind?: ThreadSourceKind;
  issueRef?: IssueRef | null;
  deferDispatch?: boolean;
}

export interface SendFollowUpInput {
  threadId: string;
  prompt: string;
  model?: string;
}

export interface AdmitIssueRunInput {
  commandId: string;
  issue: IssueSnapshot;
  profile: RunProfileConfig;
  policyId?: string | null;
  policyRevision?: string | null;
  prompt: string;
  deferDispatch?: boolean;
}

export interface AdmitIssueRunResult {
  thread: ThreadRecord;
  turn: TurnRecord | null;
  claim: IssueClaimRecord;
  competing: boolean;
}

export interface RecordReviewInput {
  threadId: string;
  turnId?: string | null;
  candidateCommit: string;
  reviewerProviderId: ProviderId;
  reviewerModel: string;
  verdict: ReviewVerdictKind;
  summary: string;
  findings?: string[];
}

const TERMINAL_TURN_STATUSES: ReadonlySet<TurnStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
  "outcome_unknown",
]);

function deriveThreadTitle(prompt: string, explicitTitle?: string): string {
  const cleaned = (explicitTitle?.trim() || prompt.trim())
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "Untitled thread";
  return cleaned.length > 72 ? `${cleaned.slice(0, 69)}...` : cleaned;
}

export class NeokodEngine {
  public readonly store: JournalStore;
  public readonly dataDir: string;
  public readonly worktreesDir: string;
  public readonly fixtureRepoPath: string;
  public readonly allowedRepoRoots: string[];
  public readonly hostVersion: string;
  public readonly git: GitPort;

  private readonly providers = new Map<ProviderId, ProviderAdapter>();
  private readonly providerStatuses = new Map<ProviderId, ProviderStatus>();
  private readonly runningTurns = new Map<string, RunningProviderTurn>();
  private readonly turnPromises = new Map<string, Promise<void>>();
  private readonly listeners = new Set<(event: JournalEvent) => void>();
  private holdDispatch: boolean;
  private initialized = false;

  constructor(options: NeokodEngineOptions) {
    this.dataDir = resolve(options.dataDir);
    mkdirSync(this.dataDir, { recursive: true });
    const realDataDir = realpathSync(this.dataDir);
    this.dataDir = realDataDir;

    this.worktreesDir = resolve(
      options.worktreesDir ?? join(realDataDir, "worktrees"),
    );
    mkdirSync(this.worktreesDir, { recursive: true });

    this.fixtureRepoPath = resolve(
      options.fixtureRepoPath ?? join(realDataDir, "fixture-repo"),
    );

    const extraRoots = options.allowedRepoRoots ?? [];
    const normalizedRoots = new Set<string>([realDataDir]);
    for (const root of extraRoots) {
      if (root.trim()) {
        normalizedRoots.add(resolve(root.trim()));
      }
    }
    this.allowedRepoRoots = Array.from(normalizedRoots);
    this.hostVersion = options.hostVersion ?? "v0.1.0-dev";
    this.git = options.git;
    this.holdDispatch = Boolean(options.holdDispatch);

    for (const adapter of options.providers) {
      this.providers.set(adapter.id, adapter);
    }

    const dbPath = resolve(options.dbPath ?? join(realDataDir, "neokod.sqlite"));
    this.store = new JournalStore(dbPath);
  }

  async init(): Promise<void> {
    if (this.initialized) return;

    // 1. Bootstrap default fixture Git repository and register if missing
    const fixtureRepo = await this.git.bootstrapFixtureRepo(this.fixtureRepoPath);
    const existingFixture = this.store.getProjectByPath(fixtureRepo.repoPath);
    if (!existingFixture) {
      const now = new Date().toISOString();
      const preset = this.git.getCheckPreset("bun-test");
      const project: ProjectRecord = {
        id: "proj-fixture",
        name: "Neokod Fixture App",
        repoPath: fixtureRepo.repoPath,
        defaultBranch: fixtureRepo.defaultBranch,
        checkPresetId: preset.id,
        checkCommandLabel: preset.label,
        isFixture: true,
        createdAt: now,
      };
      const event = this.store.runInTransaction(() => {
        this.store.insertProject(project);
        return this.store.appendEvent(
          "project.registered",
          null,
          null,
          { project },
          now,
        );
      });
      this.emit(event);
    }
    this.syncProjectsConfigFile();

    // 2. Probe providers honestly
    await this.refreshProviders();

    // 3. Fail-closed startup recovery for interrupted turns
    this.recoverInterruptedTurns();

    this.initialized = true;
  }

  private syncProjectsConfigFile(): void {
    const projects = this.store.listProjects();
    const configPath = join(this.dataDir, "projects.json");
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          updatedAt: new Date().toISOString(),
          allowedRepoRoots: this.allowedRepoRoots,
          projects,
        },
        null,
        2,
      ) + "\n",
    );
  }

  private recoverInterruptedTurns(): void {
    const uncertainTurns = this.store.listTurnsByStatuses([
      "launching",
      "running",
      "stopping",
    ]);

    for (const turn of uncertainTurns) {
      const now = new Date().toISOString();
      const reason =
        "Host restarted while provider turn was in progress; execution outcome could not be confirmed. Thread lock retained until operator resolves.";
      const events = this.store.runInTransaction(() => {
        this.store.updateTurn(turn.id, {
          status: "outcome_unknown",
          statusReason: reason,
          completedAt: now,
        });
        // Fail closed: keep activeTurnId set so no replacement launches silently
        this.store.updateThread(turn.threadId, {
          status: "outcome_unknown",
          activeTurnId: turn.id,
          statusReason: reason,
          updatedAt: now,
        });
        return [
          this.store.appendEvent(
            "turn.outcome_unknown",
            turn.threadId,
            turn.id,
            {
              turnId: turn.id,
              previousStatus: turn.status,
              reason,
              lockRetained: true,
            },
            now,
          ),
        ];
      });
      for (const ev of events) this.emit(ev);
    }

    // Turns still in `queued` were committed before launch intent was written.
    // Auto-dispatch manual queued turns on startup, but keep issue-sourced queued
    // turns paused so the Auto bridge can revalidate them before calling dispatchQueuedTurn.
    const queuedTurns = this.store.listTurnsByStatuses(["queued"]);
    if (!this.holdDispatch) {
      for (const turn of queuedTurns) {
        const thread = this.store.getThread(turn.threadId);
        if (thread && thread.sourceKind === "manual") {
          this.scheduleTurnDispatch(turn.id);
        }
      }
    }
  }

  async shutdown(): Promise<void> {
    const activeHandles = Array.from(this.runningTurns.values());
    await Promise.allSettled(activeHandles.map((h) => h.interrupt()));
    await Promise.allSettled(Array.from(this.turnPromises.values()));
    this.store.close();
  }

  setHoldDispatch(hold: boolean): void {
    this.holdDispatch = hold;
    if (!hold) {
      const queued = this.store.listTurnsByStatuses(["queued"]);
      for (const turn of queued) {
        if (this.store.getThread(turn.threadId)?.sourceKind === "manual") this.scheduleTurnDispatch(turn.id);
      }
    }
  }

  subscribe(listener: (event: JournalEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Broadcasts an already-committed journal event (for extensions such as Auto Mode
   * sharing the same SQLite journal and WebSocket cursor feed).
   */
  emitExternalEvent(event: JournalEvent): void {
    this.emit(event);
  }

  getProviderAdapter(providerId: ProviderId): ProviderAdapter | undefined {
    return this.providers.get(providerId);
  }

  /**
   * Dispatches a previously admitted queued turn (used by scheduled/deferred admission).
   */
  dispatchQueuedTurn(turnId: string): void {
    this.scheduleTurnDispatch(turnId);
  }

  private emit(event: JournalEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  async waitForTurn(turnId: string): Promise<TurnRecord> {
    const pending = this.turnPromises.get(turnId);
    if (pending) {
      await pending;
    }
    const turn = this.store.getTurn(turnId);
    if (!turn) {
      throw new EngineError("TURN_NOT_FOUND", 404, `Turn "${turnId}" not found.`);
    }
    return turn;
  }

  async refreshProviders(): Promise<ProviderStatus[]> {
    const entries = Array.from(this.providers.values());
    const results = await Promise.all(entries.map((adapter) => adapter.probe()));
    for (const status of results) {
      this.providerStatuses.set(status.id, status);
    }
    const now = new Date().toISOString();
    const ev = this.store.runInTransaction(() =>
      this.store.appendEvent(
        "providers.probed",
        null,
        null,
        {
          providers: results.map((p) => ({
            id: p.id,
            kind: p.kind,
            available: p.available,
            authenticated: p.authenticated,
          })),
        },
        now,
      ),
    );
    this.emit(ev);
    return results;
  }

  getProviderStatuses(): ProviderStatus[] {
    return Array.from(this.providerStatuses.values());
  }

  getSnapshot(): HostSnapshot {
    return {
      hostVersion: this.hostVersion,
      dataDir: this.dataDir,
      allowedRepoRoots: this.allowedRepoRoots,
      checkPresets: this.git.getCheckPresets(),
      projects: this.store.listProjects(),
      providers: this.getProviderStatuses(),
      threads: this.store.listThreads(),
      managedAttentionThreadIds: this.store.listManagedThreadsNeedingAttention(),
      latestSeq: this.store.getLatestSeq(),
    };
  }

  getEventsAfter(afterSeq: number, limit = 1000): JournalEvent[] {
    return this.store.getEventsAfter(afterSeq, limit);
  }

  async registerProject(
    commandId: string,
    input: RegisterProjectInput,
  ): Promise<CommandReceipt<{ project: ProjectRecord }>> {
    this.assertCommandId(commandId);
    const presetId: CheckPresetId = input.checkPresetId ?? "bun-test";
    const canonicalPayload = {
      repoPath: input.repoPath.trim(),
      name: input.name?.trim() || "",
      checkPresetId: presetId,
    };
    const payloadHash = hashCanonicalPayload(canonicalPayload);

    // Replay before refresh
    const existing = this.store.lookupCommand<{ project: ProjectRecord }>(
      commandId,
      payloadHash,
    );
    if (existing) return existing;

    const preset = this.git.getCheckPreset(presetId);
    const validated = await this.git.validateLocalRepo(
      canonicalPayload.repoPath,
      this.allowedRepoRoots,
    );

    const existingByPath = this.store.getProjectByPath(validated.repoPath);
    if (existingByPath) {
      const now = new Date().toISOString();
      const receipt = this.store.runInTransaction(() => {
        const replayCheck = this.store.lookupCommand<{ project: ProjectRecord }>(
          commandId,
          payloadHash,
        );
        if (replayCheck) return replayCheck;
        return this.store.insertCommandReceipt(
          commandId,
          "project.register",
          payloadHash,
          { project: existingByPath },
          now,
        );
      });
      return receipt;
    }

    const now = new Date().toISOString();
    const project: ProjectRecord = {
      id: `proj-${crypto.randomUUID().slice(0, 8)}`,
      name: canonicalPayload.name || basename(validated.repoPath),
      repoPath: validated.repoPath,
      defaultBranch: validated.defaultBranch,
      checkPresetId: preset.id,
      checkCommandLabel: preset.label,
      isFixture: false,
      createdAt: now,
    };

    const { receipt, event } = this.store.runInTransaction(() => {
      const replayCheck = this.store.lookupCommand<{ project: ProjectRecord }>(
        commandId,
        payloadHash,
      );
      if (replayCheck) {
        return { receipt: replayCheck, event: null as JournalEvent | null };
      }
      this.store.insertProject(project);
      const ev = this.store.appendEvent(
        "project.registered",
        null,
        null,
        { project },
        now,
      );
      const rec = this.store.insertCommandReceipt(
        commandId,
        "project.register",
        payloadHash,
        { project },
        now,
      );
      return { receipt: rec, event: ev };
    });

    this.syncProjectsConfigFile();
    if (event) this.emit(event);
    return receipt;
  }

  async createThread(
    commandId: string,
    input: CreateThreadInput,
  ): Promise<CommandReceipt<{ thread: ThreadRecord; turn: TurnRecord }>> {
    this.assertCommandId(commandId);
    const prompt = input.prompt.trim();
    const canonicalPayload = {
      projectId: input.projectId,
      providerId: input.providerId,
      model: input.model?.trim() || "",
      prompt,
      title: input.title?.trim() || "",
      sourceKind: input.sourceKind ?? "manual",
      issueRef: input.issueRef ?? null,
    };
    const payloadHash = hashCanonicalPayload(canonicalPayload);

    // Replay before refresh — must check before validating current state or creating worktrees
    const replayed = this.store.lookupCommand<{
      thread: ThreadRecord;
      turn: TurnRecord;
    }>(commandId, payloadHash);
    if (replayed) return replayed;

    if (!prompt) {
      throw new EngineError("EMPTY_PROMPT", 400, "Prompt cannot be empty.");
    }

    const project = this.store.getProject(input.projectId);
    if (!project) {
      throw new EngineError(
        "PROJECT_NOT_FOUND",
        404,
        `Project "${input.projectId}" not found.`,
      );
    }

    const adapter = this.providers.get(input.providerId);
    const status = this.providerStatuses.get(input.providerId);
    if (!adapter || !status) {
      throw new EngineError(
        "PROVIDER_NOT_FOUND",
        400,
        `Provider "${input.providerId}" is not configured on this host.`,
      );
    }
    if (!status.available) {
      throw new EngineError(
        "PROVIDER_UNAVAILABLE",
        400,
        status.error ?? `Provider "${status.label}" is currently unavailable.`,
      );
    }

    const resolvedModel = canonicalPayload.model || status.defaultModel;
    const threadId = `thr-${crypto.randomUUID().slice(0, 10)}`;
    const turnId = `trn-${crypto.randomUUID().slice(0, 10)}`;

    const worktree = await this.git.createWorktree(
      project.repoPath,
      this.worktreesDir,
      threadId,
    );

    const now = new Date().toISOString();
    const sessionContinuable = status.capabilities.some(
      (c) => c.key === "session_continuation" && c.available,
    );

    const thread: ThreadRecord = {
      id: threadId,
      projectId: project.id,
      title: deriveThreadTitle(prompt, canonicalPayload.title),
      sourceKind: input.sourceKind ?? "manual",
      issueRef: input.issueRef ?? null,
      providerId: adapter.id,
      providerKind: adapter.kind,
      model: resolvedModel,
      providerSessionId: null,
      sessionContinuable,
      baseCommit: worktree.baseCommit,
      worktreePath: worktree.worktreePath,
      worktreeBranch: worktree.worktreeBranch,
      status: "queued",
      activeTurnId: turnId,
      statusReason: null,
      createdAt: now,
      updatedAt: now,
    };

    const turn: TurnRecord = {
      id: turnId,
      threadId,
      turnNumber: 1,
      prompt,
      providerId: adapter.id,
      model: resolvedModel,
      providerSessionId: null,
      providerTurnId: null,
      resumedSession: false,
      status: "queued",
      statusReason: null,
      assistantText: "",
      planSteps: [],
      toolCalls: [],
      startedAt: null,
      completedAt: null,
      createdAt: now,
    };

    const { receipt, events, shouldDispatch } = this.store.runInTransaction(() => {
      const replayCheck = this.store.lookupCommand<{
        thread: ThreadRecord;
        turn: TurnRecord;
      }>(commandId, payloadHash);
      if (replayCheck) {
        return { receipt: replayCheck, events: [] as JournalEvent[], shouldDispatch: false };
      }

      this.store.insertThread(thread);
      this.store.insertTurn(turn);
      const evThread = this.store.appendEvent(
        "thread.created",
        thread.id,
        turn.id,
        { thread },
        now,
      );
      const evTurn = this.store.appendEvent(
        "turn.queued",
        thread.id,
        turn.id,
        { turn },
        now,
      );
      const rec = this.store.insertCommandReceipt(
        commandId,
        "thread.create",
        payloadHash,
        { thread, turn },
        now,
      );
      return { receipt: rec, events: [evThread, evTurn], shouldDispatch: true };
    });

    for (const ev of events) this.emit(ev);

    if (shouldDispatch && !this.holdDispatch && !input.deferDispatch) {
      this.scheduleTurnDispatch(turn.id);
    }

    return receipt;
  }

  async sendFollowUp(
    commandId: string,
    input: SendFollowUpInput,
  ): Promise<CommandReceipt<{ thread: ThreadRecord; turn: TurnRecord }>> {
    this.assertCommandId(commandId);
    const prompt = input.prompt.trim();
    const canonicalPayload = {
      threadId: input.threadId,
      prompt,
      model: input.model?.trim() || "",
    };
    const payloadHash = hashCanonicalPayload(canonicalPayload);

    // Replay before refresh
    const replayed = this.store.lookupCommand<{
      thread: ThreadRecord;
      turn: TurnRecord;
    }>(commandId, payloadHash);
    if (replayed) return replayed;

    if (!prompt) {
      throw new EngineError("EMPTY_PROMPT", 400, "Follow-up prompt cannot be empty.");
    }

    const now = new Date().toISOString();
    const { receipt, events, turnToDispatch } = this.store.runInTransaction(() => {
      const replayCheck = this.store.lookupCommand<{
        thread: ThreadRecord;
        turn: TurnRecord;
      }>(commandId, payloadHash);
      if (replayCheck) {
        return {
          receipt: replayCheck,
          events: [] as JournalEvent[],
          turnToDispatch: null as string | null,
        };
      }

      const thread = this.store.getThread(input.threadId);
      if (!thread) {
        throw new EngineError(
          "THREAD_NOT_FOUND",
          404,
          `Thread "${input.threadId}" not found.`,
        );
      }

      if (thread.activeTurnId) {
        const active = this.store.getTurn(thread.activeTurnId);
        if (thread.status === "outcome_unknown") {
          throw new EngineError(
            "OUTCOME_UNKNOWN_LOCKED",
            409,
            "Thread holds an unresolved Outcome unknown lock from a prior interrupted turn. Resolve it before starting a new turn.",
            { activeTurnId: thread.activeTurnId },
          );
        }
        throw new EngineError(
          "TURN_ALREADY_ACTIVE",
          409,
          `Thread already has an active turn (${active?.status ?? thread.status}). Wait for completion or stop it first.`,
          { activeTurnId: thread.activeTurnId },
        );
      }

      const activeClaim = this.store.getActiveClaimForThread(thread.id);
      if (activeClaim) {
        throw new EngineError(
          "ACTIVE_ISSUE_CLAIM",
          409,
          `Thread holds an active managed issue claim for ${activeClaim.issueKey}. Wait for check/review/publication to settle or stop the run first.`,
          {
            trackerId: activeClaim.trackerId,
            issueId: activeClaim.issueId,
            issueKey: activeClaim.issueKey,
          },
        );
      }

      const status = this.providerStatuses.get(thread.providerId);
      if (!status || !status.available) {
        throw new EngineError(
          "PROVIDER_UNAVAILABLE",
          400,
          status?.error ?? `Provider "${thread.providerId}" is currently unavailable.`,
        );
      }

      const turnId = `trn-${crypto.randomUUID().slice(0, 10)}`;
      const turnNumber = this.store.getNextTurnNumber(thread.id);
      const model = canonicalPayload.model || thread.model;

      const turn: TurnRecord = {
        id: turnId,
        threadId: thread.id,
        turnNumber,
        prompt,
        providerId: thread.providerId,
        model,
        providerSessionId: thread.providerSessionId,
        providerTurnId: null,
        resumedSession: Boolean(thread.providerSessionId && thread.sessionContinuable),
        status: "queued",
        statusReason: null,
        assistantText: "",
        planSteps: [],
        toolCalls: [],
        startedAt: null,
        completedAt: null,
        createdAt: now,
      };

      this.store.insertTurn(turn);
      const updatedThread = this.store.updateThread(thread.id, {
        status: "queued",
        activeTurnId: turn.id,
        statusReason: null,
        model,
        updatedAt: now,
      });
      const evTurn = this.store.appendEvent(
        "turn.queued",
        thread.id,
        turn.id,
        { turn },
        now,
      );
      const rec = this.store.insertCommandReceipt(
        commandId,
        "thread.follow_up",
        payloadHash,
        { thread: updatedThread, turn },
        now,
      );
      return { receipt: rec, events: [evTurn], turnToDispatch: turn.id };
    });

    for (const ev of events) this.emit(ev);

    if (turnToDispatch && !this.holdDispatch) {
      this.scheduleTurnDispatch(turnToDispatch);
    }

    return receipt;
  }

  async stopTurn(
    commandId: string,
    threadId: string,
  ): Promise<CommandReceipt<{ thread: ThreadRecord; turn: TurnRecord | null }>> {
    this.assertCommandId(commandId);
    const payloadHash = hashCanonicalPayload({ threadId });

    // Replay before refresh
    const replayed = this.store.lookupCommand<{
      thread: ThreadRecord;
      turn: TurnRecord | null;
    }>(commandId, payloadHash);
    if (replayed) return replayed;

    const now = new Date().toISOString();
    const prep = this.store.runInTransaction(() => {
      const thread = this.store.getThread(threadId);
      if (!thread) {
        throw new EngineError("THREAD_NOT_FOUND", 404, `Thread "${threadId}" not found.`);
      }
      if (!thread.activeTurnId) {
        return {
          mode: "noop" as const,
          thread,
          turn: null as TurnRecord | null,
          events: [] as JournalEvent[],
        };
      }
      const turn = this.store.getTurn(thread.activeTurnId);
      if (!turn || TERMINAL_TURN_STATUSES.has(turn.status)) {
        return {
          mode: "noop" as const,
          thread,
          turn,
          events: [] as JournalEvent[],
        };
      }

      if (turn.status === "queued" && !this.runningTurns.has(turn.id)) {
        // Queued and never launched: cancel immediately and cleanly
        const reason = "Stopped by operator before provider launch.";
        const cancelledTurn = this.store.updateTurn(turn.id, {
          status: "cancelled",
          statusReason: reason,
          completedAt: now,
        });
        const updatedThread = this.store.updateThread(thread.id, {
          status: "cancelled",
          activeTurnId: null,
          statusReason: reason,
          updatedAt: now,
        });
        const ev = this.store.appendEvent(
          "turn.cancelled",
          thread.id,
          turn.id,
          { turnId: turn.id, reason },
          now,
        );
        const released = this.store.releaseClaimForThread(thread.id, now);
        const evs: JournalEvent[] = [ev];
        if (released) {
          evs.push(
            this.store.appendEvent(
              "claim.released",
              thread.id,
              turn.id,
              {
                trackerId: released.trackerId,
                issueId: released.issueId,
                reason: "cancelled_before_launch",
              },
              now,
            ),
          );
        }
        return {
          mode: "cancelled_immediately" as const,
          thread: updatedThread,
          turn: cancelledTurn,
          events: evs,
        };
      }

      const stoppingTurn = this.store.updateTurn(turn.id, {
        status: "stopping",
        statusReason: "Stop requested by operator; awaiting provider confirmation.",
      });
      const stoppingThread = this.store.updateThread(thread.id, {
        status: "stopping",
        statusReason: "Stop requested by operator; awaiting provider confirmation.",
        updatedAt: now,
      });
      const ev = this.store.appendEvent(
        "turn.stopping",
        thread.id,
        turn.id,
        { turnId: turn.id },
        now,
      );
      return {
        mode: "interrupt_running" as const,
        thread: stoppingThread,
        turn: stoppingTurn,
        events: [ev],
      };
    });

    for (const ev of prep.events) this.emit(ev);

    if (prep.mode === "interrupt_running" && prep.turn) {
      const handle = this.runningTurns.get(prep.turn.id);
      if (handle) {
        await handle.interrupt();
        await this.waitForTurn(prep.turn.id);
      }
    }

    const finalThread = this.store.getThread(threadId)!;
    const finalTurn = prep.turn ? this.store.getTurn(prep.turn.id) : null;
    const receipt = this.store.runInTransaction(() => {
      const replayCheck = this.store.lookupCommand<{
        thread: ThreadRecord;
        turn: TurnRecord | null;
      }>(commandId, payloadHash);
      if (replayCheck) return replayCheck;
      return this.store.insertCommandReceipt(
        commandId,
        "thread.stop",
        payloadHash,
        { thread: finalThread, turn: finalTurn },
        new Date().toISOString(),
      );
    });
    return receipt;
  }

  async resolveUnknownOutcome(
    commandId: string,
    threadId: string,
    managed = false,
  ): Promise<CommandReceipt<{ thread: ThreadRecord }>> {
    this.assertCommandId(commandId);
    const payloadHash = hashCanonicalPayload({ threadId, action: "resolve_unknown", ...(managed ? { managed } : {}) });

    const replayed = this.store.lookupCommand<{ thread: ThreadRecord }>(
      commandId,
      payloadHash,
    );
    if (replayed) return replayed;

    const now = new Date().toISOString();
    const { receipt, events } = this.store.runInTransaction(() => {
      const replayCheck = this.store.lookupCommand<{ thread: ThreadRecord }>(
        commandId,
        payloadHash,
      );
      if (replayCheck) return { receipt: replayCheck, events: [] as JournalEvent[] };

      const thread = this.store.getThread(threadId);
      if (!thread) {
        throw new EngineError("THREAD_NOT_FOUND", 404, `Thread "${threadId}" not found.`);
      }
      if (thread.status !== "outcome_unknown") {
        throw new EngineError(
          "NOT_OUTCOME_UNKNOWN",
          409,
          `Thread "${threadId}" is in status "${thread.status}", not outcome_unknown.`,
        );
      }
      if (thread.sourceKind === "issue" && !managed) {
        throw new EngineError("MANAGED_RESOLUTION_REQUIRED", 409, "Resolve this issue through Auto Mode.");
      }

      const reason = "Operator acknowledged interrupted turn and released thread lock.";
      if (thread.activeTurnId) {
        this.store.updateTurn(thread.activeTurnId, {
          status: "failed",
          statusReason: reason,
          completedAt: now,
        });
      }
      const updated = this.store.updateThread(thread.id, {
        status: "idle",
        activeTurnId: null,
        statusReason: reason,
        updatedAt: now,
      });
      const ev = this.store.appendEvent(
        "turn.resolved",
        thread.id,
        thread.activeTurnId,
        { threadId: thread.id, resolvedTurnId: thread.activeTurnId, reason },
        now,
      );
      const released = managed ? null : this.store.releaseClaimForThread(thread.id, now);
      const events = [ev];
      if (released) {
        events.push(this.store.appendEvent(
          "claim.released",
          thread.id,
          thread.activeTurnId,
          {
            trackerId: released.trackerId,
            issueId: released.issueId,
            reason: "operator_resolved_unknown",
          },
          now,
        ));
      }
      const rec = this.store.insertCommandReceipt(
        commandId,
        "thread.resolve_unknown",
        payloadHash,
        { thread: updated },
        now,
      );
      return { receipt: rec, events };
    });

    for (const event of events) this.emit(event);
    return receipt;
  }

  async runCheck(
    commandId: string,
    threadId: string,
  ): Promise<CommandReceipt<{ check: CheckRecord }>> {
    this.assertCommandId(commandId);
    const payloadHash = hashCanonicalPayload({ threadId });

    // Replay before refresh
    const replayed = this.store.lookupCommand<{ check: CheckRecord }>(
      commandId,
      payloadHash,
    );
    if (replayed) return replayed;

    const thread = this.store.getThread(threadId);
    if (!thread) {
      throw new EngineError("THREAD_NOT_FOUND", 404, `Thread "${threadId}" not found.`);
    }
    const project = this.store.getProject(thread.projectId);
    if (!project) {
      throw new EngineError(
        "PROJECT_NOT_FOUND",
        404,
        `Project "${thread.projectId}" not found.`,
      );
    }

    const preset = this.git.getCheckPreset(project.checkPresetId);
    const turns = this.store.listTurnsForThread(thread.id);
    const latestTurnId = turns.length > 0 ? (turns[turns.length - 1]?.id ?? null) : null;

    const candidate = thread.sourceKind === "issue"
      ? await this.git.inspectWorktreeDiff(thread.worktreePath, thread.baseCommit) : null;
    if (candidate?.dirty) throw new EngineError("DIRTY_CANDIDATE", 409, "Commit the issue candidate before checking it.");
    const checkout = candidate ? await this.git.createDetachedCheckout(
      thread.worktreePath, this.worktreesDir, candidate.headCommit, `check-${latestTurnId ?? thread.id}`,
    ) : null;
    const output = await this.git.runNamedCheck(
      checkout?.path ?? thread.worktreePath, preset, thread.baseCommit,
    ).finally(() => checkout?.cleanup());

    const now = new Date().toISOString();
    const check: CheckRecord = {
      id: `chk-${crypto.randomUUID().slice(0, 10)}`,
      threadId: thread.id,
      turnId: latestTurnId,
      commandId,
      commandLabel: output.commandLabel,
      baseCommit: output.baseCommit,
      headCommit: output.headCommit,
      worktreeFingerprint: output.worktreeFingerprint,
      passed: output.passed,
      exitCode: output.exitCode,
      stdout: output.stdout,
      stderr: output.stderr,
      durationMs: output.durationMs,
      createdAt: now,
    };

    const { receipt, event } = this.store.runInTransaction(() => {
      const replayCheck = this.store.lookupCommand<{ check: CheckRecord }>(
        commandId,
        payloadHash,
      );
      if (replayCheck) return { receipt: replayCheck, event: null as JournalEvent | null };

      this.store.insertCheck(check);
      const ev = this.store.appendEvent(
        "check.completed",
        thread.id,
        check.turnId,
        {
          checkId: check.id,
          commandLabel: check.commandLabel,
          passed: check.passed,
          exitCode: check.exitCode,
          headCommit: check.headCommit,
          worktreeFingerprint: check.worktreeFingerprint,
          durationMs: check.durationMs,
        },
        now,
      );
      const rec = this.store.insertCommandReceipt(
        commandId,
        "thread.run_check",
        payloadHash,
        { check },
        now,
      );
      return { receipt: rec, event: ev };
    });

    if (event) this.emit(event);
    return receipt;
  }

  async getThreadDetail(threadId: string): Promise<ThreadDetail> {
    const thread = this.store.getThread(threadId);
    if (!thread) {
      throw new EngineError("THREAD_NOT_FOUND", 404, `Thread "${threadId}" not found.`);
    }
    const project = this.store.getProject(thread.projectId);
    if (!project) {
      throw new EngineError(
        "PROJECT_NOT_FOUND",
        404,
        `Project "${thread.projectId}" not found.`,
      );
    }

    const diff = await this.git.inspectWorktreeDiff(
      thread.worktreePath,
      thread.baseCommit,
    );
    const currentThread = this.store.getThread(thread.id) ?? thread;
    const turns = this.store.listTurnsForThread(thread.id);
    const rawChecks = this.store.listChecksForThread(thread.id);
    const checks: CheckRecordView[] = rawChecks.map((chk) => ({
      ...chk,
      stale: chk.worktreeFingerprint !== diff.fingerprint,
    }));
    const events = this.store.getThreadEvents(thread.id);

    return {
      thread: currentThread,
      project,
      turns,
      diff,
      checks,
      reviews: this.store.listReviewsForThread(thread.id).map((review) => ({
        ...review,
        stale: review.candidateCommit !== diff.headCommit || review.worktreeFingerprint !== diff.fingerprint,
      })),
      events,
      managedStage: this.store.getLatestManagedStage(thread.id, turns.at(-1)?.id),
      latestSeq: this.store.getLatestSeq(),
    };
  }

  /**
   * Records an external or late progress event for a specific turn.
   * Only the recorded and active non-terminal turn can advance thread state;
   * stale events are preserved against their original turn as `turn.late_event`.
   */
  recordTurnProgress(
    threadId: string,
    turnId: string,
    update:
      | { kind: "delta"; delta: string }
      | { kind: "plan"; steps: PlanStep[] }
      | { kind: "tool"; item: ToolCallItem },
  ): { applied: boolean; event: JournalEvent } {
    const now = new Date().toISOString();
    const result = this.store.runInTransaction(() => {
      const thread = this.store.getThread(threadId);
      const turn = this.store.getTurn(turnId);
      if (
        !thread ||
        !turn ||
        thread.activeTurnId !== turnId ||
        TERMINAL_TURN_STATUSES.has(turn.status)
      ) {
        const lateEv = this.store.appendEvent(
          "turn.late_event",
          threadId,
          turnId,
          {
            turnId,
            activeTurnId: thread?.activeTurnId ?? null,
            updateKind: update.kind,
            detail:
              update.kind === "delta"
                ? update.delta.slice(0, 200)
                : update.kind === "tool"
                  ? update.item.title
                  : `${update.steps.length} plan steps`,
          },
          now,
        );
        return { applied: false, event: lateEv };
      }

      if (update.kind === "delta") {
        this.store.updateTurn(turnId, {
          assistantText: turn.assistantText + update.delta,
        });
        const ev = this.store.appendEvent(
          "turn.delta",
          threadId,
          turnId,
          { delta: update.delta },
          now,
        );
        return { applied: true, event: ev };
      }

      if (update.kind === "plan") {
        this.store.updateTurn(turnId, { planSteps: update.steps });
        const ev = this.store.appendEvent(
          "turn.plan",
          threadId,
          turnId,
          { steps: update.steps },
          now,
        );
        return { applied: true, event: ev };
      }

      const nextTools = [...turn.toolCalls];
      const existingIdx = nextTools.findIndex((t) => t.id === update.item.id);
      if (existingIdx >= 0) {
        const prev = nextTools[existingIdx]!;
        nextTools[existingIdx] = {
          ...prev,
          title: update.item.title || prev.title,
          kind: update.item.kind || prev.kind,
          status: update.item.status || prev.status,
          detail: update.item.detail ?? prev.detail,
        };
      } else {
        nextTools.push(update.item);
      }
      this.store.updateTurn(turnId, { toolCalls: nextTools });
      const ev = this.store.appendEvent(
        "turn.tool",
        threadId,
        turnId,
        { item: update.item },
        now,
      );
      return { applied: true, event: ev };
    });

    this.emit(result.event);
    return result;
  }

  private scheduleTurnDispatch(turnId: string): void {
    if (this.turnPromises.has(turnId)) return;
    const p = this.dispatchTurn(turnId).finally(() => {
      this.turnPromises.delete(turnId);
    });
    this.turnPromises.set(turnId, p);
  }

  private async dispatchTurn(turnId: string): Promise<void> {
    const now = new Date().toISOString();

    // Persist launch intent (`queued -> launching`) BEFORE spawning provider subprocess
    const prep = this.store.runInTransaction(() => {
      const turn = this.store.getTurn(turnId);
      if (!turn || turn.status !== "queued") {
        return null;
      }
      const thread = this.store.getThread(turn.threadId);
      if (!thread || thread.activeTurnId !== turn.id) {
        return null;
      }
      const updatedTurn = this.store.updateTurn(turn.id, {
        status: "launching",
        startedAt: now,
      });
      const updatedThread = this.store.updateThread(thread.id, {
        status: "launching",
        updatedAt: now,
      });
      const ev = this.store.appendEvent(
        "turn.launching",
        thread.id,
        turn.id,
        {
          turnId: turn.id,
          providerId: turn.providerId,
          model: turn.model,
          resumeSessionId: thread.providerSessionId,
        },
        now,
      );
      return { thread: updatedThread, turn: updatedTurn, event: ev };
    });

    if (!prep) return;
    this.emit(prep.event);

    const adapter = this.providers.get(prep.turn.providerId);
    if (!adapter) {
      this.finalizeTurn(prep.thread.id, prep.turn.id, {
        status: "failed",
        providerSessionId: prep.thread.providerSessionId,
        providerTurnId: null,
        resumedSession: false,
        assistantText: "",
        reason: `Provider adapter "${prep.turn.providerId}" not registered.`,
      });
      return;
    }

    const running = adapter.startTurn({
      threadId: prep.thread.id,
      turnId: prep.turn.id,
      worktreePath: prep.thread.worktreePath,
      prompt: prep.turn.prompt,
      model: prep.turn.model,
      resumeSessionId: prep.thread.sessionContinuable
        ? prep.thread.providerSessionId
        : null,
      callbacks: {
        onSessionReady: (providerSessionId, resumed) => {
          const ts = new Date().toISOString();
          const ev = this.store.runInTransaction(() => {
            const thr = this.store.getThread(prep.thread.id);
            const trn = this.store.getTurn(prep.turn.id);
            if (
              !thr ||
              !trn ||
              thr.activeTurnId !== prep.turn.id ||
              TERMINAL_TURN_STATUSES.has(trn.status)
            ) {
              return this.store.appendEvent(
                "turn.late_event",
                prep.thread.id,
                prep.turn.id,
                { updateKind: "session_ready", providerSessionId },
                ts,
              );
            }
            this.store.updateTurn(prep.turn.id, {
              providerSessionId,
              resumedSession: resumed,
            });
            this.store.updateThread(prep.thread.id, {
              providerSessionId,
              updatedAt: ts,
            });
            return this.store.appendEvent(
              "turn.session_ready",
              prep.thread.id,
              prep.turn.id,
              {
                turnId: prep.turn.id,
                providerSessionId,
                resumedSession: resumed,
              },
              ts,
            );
          });
          this.emit(ev);
        },
        onTurnStarted: (providerTurnId) => {
          const ts = new Date().toISOString();
          const event = this.store.runInTransaction(() => {
            const thread = this.store.getThread(prep.thread.id);
            const trn = this.store.getTurn(prep.turn.id);
            if (!trn || thread?.activeTurnId !== trn.id || TERMINAL_TURN_STATUSES.has(trn.status)) {
              return this.store.appendEvent("turn.late_event", prep.thread.id, prep.turn.id, { updateKind: "turn_started", providerTurnId }, ts);
            }
            const status = trn.status === "stopping" ? "stopping" : "running";
            this.store.updateTurn(trn.id, { providerTurnId, status });
            this.store.updateThread(thread.id, { status, updatedAt: ts });
            return this.store.appendEvent(status === "running" ? "turn.running" : "turn.stopping", thread.id, trn.id, {
              turnId: trn.id, providerTurnId, providerSessionId: trn.providerSessionId, resumedSession: trn.resumedSession,
            }, ts);
          });
          this.emit(event);
        },
        onAssistantDelta: (delta) => {
          this.recordTurnProgress(prep.thread.id, prep.turn.id, {
            kind: "delta",
            delta,
          });
        },
        onPlanUpdate: (steps) => {
          this.recordTurnProgress(prep.thread.id, prep.turn.id, {
            kind: "plan",
            steps,
          });
        },
        onToolCall: (item) => {
          this.recordTurnProgress(prep.thread.id, prep.turn.id, {
            kind: "tool",
            item,
          });
        },
      },
    });

    this.runningTurns.set(prep.turn.id, running);
    try {
      const outcome = await running.result;
      this.finalizeTurn(prep.thread.id, prep.turn.id, outcome);
    } catch (err) {
      this.finalizeTurn(prep.thread.id, prep.turn.id, {
        status: "failed",
        providerSessionId: prep.thread.providerSessionId,
        providerTurnId: null,
        resumedSession: false,
        assistantText: "",
        reason: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.runningTurns.delete(prep.turn.id);
    }
  }

  private finalizeTurn(
    threadId: string,
    turnId: string,
    outcome: {
      status: "completed" | "cancelled" | "failed" | "outcome_unknown";
      providerSessionId: string | null;
      providerTurnId: string | null;
      resumedSession: boolean;
      assistantText: string;
      reason?: string;
    },
  ): void {
    const now = new Date().toISOString();
    const events = this.store.runInTransaction(() => {
      const thread = this.store.getThread(threadId);
      const turn = this.store.getTurn(turnId);
      if (
        !thread ||
        !turn ||
        thread.activeTurnId !== turnId ||
        TERMINAL_TURN_STATUSES.has(turn.status)
      ) {
        return [this.store.appendEvent(
          "turn.late_event",
          threadId,
          turnId,
          { updateKind: "completion", status: outcome.status },
          now,
        )];
      }

      const finalText = outcome.assistantText || turn.assistantText;
      const finalSessionId = outcome.providerSessionId ?? thread.providerSessionId;
      this.store.updateTurn(turnId, {
        status: outcome.status,
        statusReason: outcome.reason ?? null,
        providerSessionId: finalSessionId,
        providerTurnId: outcome.providerTurnId ?? turn.providerTurnId,
        resumedSession: outcome.resumedSession,
        assistantText: finalText,
        completedAt: now,
      });
      this.store.updateThread(threadId, {
        status: outcome.status,
        activeTurnId: outcome.status === "outcome_unknown" ? turnId : null,
        providerSessionId: finalSessionId,
        statusReason: outcome.reason ?? null,
        updatedAt: now,
      });

      const eventType =
        outcome.status === "completed"
          ? "turn.completed"
          : outcome.status === "cancelled"
            ? "turn.cancelled"
            : outcome.status === "outcome_unknown" ? "turn.outcome_unknown" : "turn.failed";

      const ev = this.store.appendEvent(
        eventType,
        threadId,
        turnId,
        {
          turnId,
          status: outcome.status,
          providerSessionId: finalSessionId,
          resumedSession: outcome.resumedSession,
          reason: outcome.reason ?? null,
        },
        now,
      );
      // Failed or cancelled turns release their issue claim immediately; completed
      // managed issue turns keep their claim active through check/review/publication
      // until the bridge calls `settleIssueRun`.
      const events = [ev];
      if (outcome.status !== "outcome_unknown" && (outcome.status !== "completed" || thread.sourceKind !== "issue")) {
        const released = this.store.releaseClaimForThread(threadId, now);
        if (released) {
          events.push(this.store.appendEvent(
            "claim.released",
            threadId,
            turnId,
            {
              trackerId: released.trackerId,
              issueId: released.issueId,
              reason: outcome.status,
            },
            now,
          ));
        }
      }
      return events;
    });

    for (const event of events) this.emit(event);
  }

  /**
   * Shared replay-safe issue admission primitive for manual issue starts and Auto Mode.
   * Atomically checks/acquires an active claim keyed by (trackerId, issueId), pins immutable
   * policy and RunProfileConfig, and records a competing receipt pointing to the existing
   * active thread when a valid request arrives for an already-claimed issue.
   */
  async admitIssueRun(
    input: AdmitIssueRunInput,
  ): Promise<CommandReceipt<AdmitIssueRunResult>> {
    this.assertCommandId(input.commandId);
    const prompt = input.prompt.trim();
    const canonicalPayload = {
      trackerId: input.issue.trackerId,
      issueId: input.issue.issueId,
      issueKey: input.issue.issueKey,
      issueRevision: input.issue.revision,
      profile: input.profile,
      policyId: input.policyId ?? null,
      policyRevision: input.policyRevision ?? null,
      prompt,
    };
    const payloadHash = hashCanonicalPayload(canonicalPayload);

    // Replay before refresh
    const replayed = this.store.lookupCommand<AdmitIssueRunResult>(
      input.commandId,
      payloadHash,
    );
    if (replayed) return replayed;

    if (!prompt) {
      throw new EngineError("EMPTY_PROMPT", 400, "Issue run prompt cannot be empty.");
    }

    // Check for existing active claim before creating any worktree
    const existingClaim = this.store.getIssueClaim(
      input.issue.trackerId,
      input.issue.issueId,
    );
    if (existingClaim && existingClaim.status === "active") {
      const existingThread = this.store.getThread(existingClaim.threadId);
      if (existingThread) {
        const now = new Date().toISOString();
        const existingTurn = existingThread.activeTurnId
          ? this.store.getTurn(existingThread.activeTurnId)
          : null;
        return this.store.runInTransaction(() => {
          const replayCheck = this.store.lookupCommand<AdmitIssueRunResult>(
            input.commandId,
            payloadHash,
          );
          if (replayCheck) return replayCheck;
          return this.store.insertCommandReceipt(
            input.commandId,
            "issue.admit",
            payloadHash,
            {
              thread: existingThread,
              turn: existingTurn,
              claim: existingClaim,
              competing: true,
            },
            now,
          );
        });
      }
    }

    const project = this.store.getProject(input.profile.projectId);
    if (!project) {
      throw new EngineError(
        "PROJECT_NOT_FOUND",
        404,
        `Project "${input.profile.projectId}" not found.`,
      );
    }

    const adapter = this.providers.get(input.profile.implementer.providerId);
    const status = this.providerStatuses.get(input.profile.implementer.providerId);
    if (!adapter || !status || !status.available) {
      throw new EngineError(
        "PROVIDER_UNAVAILABLE",
        400,
        status?.error ??
          `Provider "${input.profile.implementer.providerId}" is unavailable.`,
      );
    }

    const threadId = `thr-${crypto.randomUUID().slice(0, 10)}`;
    const turnId = `trn-${crypto.randomUUID().slice(0, 10)}`;
    const worktree = await this.git.createWorktree(
      project.repoPath,
      this.worktreesDir,
      threadId,
      input.profile.targetBranch,
    );

    const now = new Date().toISOString();
    const issueRef: IssueRef = {
      trackerId: input.issue.trackerId,
      issueId: input.issue.issueId,
      issueKey: input.issue.issueKey,
      issueRevision: input.issue.revision,
    };
    const model = input.profile.implementer.model || status.defaultModel;
    const sessionContinuable = status.capabilities.some(
      (c) => c.key === "session_continuation" && c.available,
    );

    const thread: ThreadRecord = {
      id: threadId,
      projectId: project.id,
      title: `${input.issue.issueKey}: ${input.issue.title}`.slice(0, 72),
      sourceKind: "issue",
      issueRef,
      providerId: adapter.id,
      providerKind: adapter.kind,
      model,
      providerSessionId: null,
      sessionContinuable,
      baseCommit: worktree.baseCommit,
      worktreePath: worktree.worktreePath,
      worktreeBranch: worktree.worktreeBranch,
      status: "queued",
      activeTurnId: turnId,
      statusReason: null,
      createdAt: now,
      updatedAt: now,
    };

    const turn: TurnRecord = {
      id: turnId,
      threadId,
      turnNumber: 1,
      prompt,
      providerId: adapter.id,
      model,
      providerSessionId: null,
      providerTurnId: null,
      resumedSession: false,
      status: "queued",
      statusReason: null,
      assistantText: "",
      planSteps: [],
      toolCalls: [],
      startedAt: null,
      completedAt: null,
      createdAt: now,
    };

    const claim: IssueClaimRecord = {
      trackerId: input.issue.trackerId,
      issueId: input.issue.issueId,
      issueKey: input.issue.issueKey,
      issueRevision: input.issue.revision,
      threadId,
      policyId: input.policyId ?? null,
      policyRevision: input.policyRevision ?? null,
      profile: input.profile,
      status: "active",
      createdAt: now,
      releasedAt: null,
    };

    const { receipt, events, shouldDispatch } = this.store.runInTransaction(() => {
      const replayCheck = this.store.lookupCommand<AdmitIssueRunResult>(
        input.commandId,
        payloadHash,
      );
      if (replayCheck) {
        return { receipt: replayCheck, events: [] as JournalEvent[], shouldDispatch: false };
      }

      // Re-check claim atomically inside the transaction
      const racedClaim = this.store.getIssueClaim(
        input.issue.trackerId,
        input.issue.issueId,
      );
      if (racedClaim && racedClaim.status === "active") {
        const racedThread = this.store.getThread(racedClaim.threadId);
        if (racedThread) {
          const racedTurn = racedThread.activeTurnId
            ? this.store.getTurn(racedThread.activeTurnId)
            : null;
          const compRec = this.store.insertCommandReceipt(
            input.commandId,
            "issue.admit",
            payloadHash,
            {
              thread: racedThread,
              turn: racedTurn,
              claim: racedClaim,
              competing: true,
            },
            now,
          );
          return { receipt: compRec, events: [] as JournalEvent[], shouldDispatch: false };
        }
      }

      this.store.insertThread(thread);
      this.store.insertTurn(turn);
      this.store.upsertIssueClaim(claim);
      const evThread = this.store.appendEvent(
        "thread.created",
        thread.id,
        turn.id,
        { thread, issueRef },
        now,
      );
      const evClaim = this.store.appendEvent(
        "claim.acquired",
        thread.id,
        turn.id,
        {
          trackerId: claim.trackerId,
          issueId: claim.issueId,
          issueKey: claim.issueKey,
          issueRevision: claim.issueRevision,
          policyId: claim.policyId,
          policyRevision: claim.policyRevision,
        },
        now,
      );
      const evTurn = this.store.appendEvent(
        "turn.queued",
        thread.id,
        turn.id,
        { turn },
        now,
      );
      const rec = this.store.insertCommandReceipt(
        input.commandId,
        "issue.admit",
        payloadHash,
        { thread, turn, claim, competing: false },
        now,
      );
      return {
        receipt: rec,
        events: [evThread, evClaim, evTurn],
        shouldDispatch: true,
      };
    });

    for (const ev of events) this.emit(ev);

    if (shouldDispatch && !this.holdDispatch && !input.deferDispatch) {
      this.scheduleTurnDispatch(turn.id);
    }

    return receipt;
  }

  /**
   * Looks up either the currently active claim/thread or the most recent thread
   * matching (trackerId, issueId, optional revision).
   */
  findIssueRun(
    trackerId: string,
    issueId: string,
    revision?: string,
  ): { thread: ThreadRecord; claim: IssueClaimRecord | null; active: boolean } | null {
    const claim = this.store.getIssueClaim(trackerId, issueId);
    if (claim && claim.status === "active") {
      const activeThread = this.store.getThread(claim.threadId);
      if (activeThread) {
        return { thread: activeThread, claim, active: true };
      }
    }
    const matches = this.store.findThreadsForIssue(trackerId, issueId, revision);
    const latest = matches[0];
    if (!latest) return null;
    return {
      thread: latest,
      claim: claim && claim.threadId === latest.id ? claim : null,
      active: false,
    };
  }

  /**
   * Explicitly settles a managed issue run and releases its active issue claim
   * once check, review and optional publication steps have reached a final outcome.
   */
  settleIssueRun(
    commandId: string,
    threadId: string,
    reason = "settled",
  ): CommandReceipt<{ thread: ThreadRecord; releasedClaim: IssueClaimRecord | null }> {
    this.assertCommandId(commandId);
    const payloadHash = hashCanonicalPayload({ threadId, reason });

    const replayed = this.store.lookupCommand<{
      thread: ThreadRecord;
      releasedClaim: IssueClaimRecord | null;
    }>(commandId, payloadHash);
    if (replayed) return replayed;

    const now = new Date().toISOString();
    const { receipt, event } = this.store.runInTransaction(() => {
      const replayCheck = this.store.lookupCommand<{
        thread: ThreadRecord;
        releasedClaim: IssueClaimRecord | null;
      }>(commandId, payloadHash);
      if (replayCheck) return { receipt: replayCheck, event: null as JournalEvent | null };

      const thread = this.store.getThread(threadId);
      if (!thread) {
        throw new EngineError("THREAD_NOT_FOUND", 404, `Thread "${threadId}" not found.`);
      }
      if (thread.status === "outcome_unknown") {
        throw new EngineError(
          "OUTCOME_UNKNOWN_LOCKED",
          409,
          "Cannot settle an Outcome unknown thread without operator resolution.",
        );
      }

      const releasedClaim = this.store.releaseClaimForThread(thread.id, now);
      const ev = releasedClaim
        ? this.store.appendEvent(
            "claim.released",
            thread.id,
            null,
            {
              trackerId: releasedClaim.trackerId,
              issueId: releasedClaim.issueId,
              issueKey: releasedClaim.issueKey,
              reason,
            },
            now,
          )
        : null;
      const rec = this.store.insertCommandReceipt(
        commandId,
        "issue.settle",
        payloadHash,
        { thread, releasedClaim },
        now,
      );
      return { receipt: rec, event: ev };
    });

    if (event) this.emit(event);
    return receipt;
  }

  /**
   * Prelaunch issue refresh check for queued issue runs.
   * If a material field changed or the issue became blocked before worker spawn,
   * holds the run and releases the issue claim because no worker was started.
   */
  revalidateQueuedIssueRun(
    threadId: string,
    turnId: string,
    refreshedIssue: IssueSnapshot | null,
  ): { valid: boolean; reason: string | null } {
    const now = new Date().toISOString();
    const outcome = this.store.runInTransaction(() => {
      const thread = this.store.getThread(threadId);
      const turn = this.store.getTurn(turnId);
      if (!thread || !turn || turn.status !== "queued") {
        return { valid: false, reason: "Turn is no longer queued.", events: [] as JournalEvent[] };
      }
      if (!thread.issueRef) {
        return { valid: true, reason: null, events: [] as JournalEvent[] };
      }

      let holdReason: string | null = null;
      if (!refreshedIssue) {
        holdReason = `Issue ${thread.issueRef.issueKey} could not be loaded before launch.`;
      } else if (refreshedIssue.revision !== thread.issueRef.issueRevision) {
        holdReason = `Issue ${thread.issueRef.issueKey} changed materially after preview (pinned ${thread.issueRef.issueRevision}, current ${refreshedIssue.revision}). Fresh preview required.`;
      } else if (refreshedIssue.blockedReason) {
        holdReason = `Issue ${thread.issueRef.issueKey} is blocked: ${refreshedIssue.blockedReason}`;
      } else if (
        refreshedIssue.conflictingProjectIds &&
        refreshedIssue.conflictingProjectIds.length > 1
      ) {
        holdReason = `Issue ${thread.issueRef.issueKey} has conflicting repository mappings.`;
      }

      if (!holdReason) {
        return { valid: true, reason: null, events: [] as JournalEvent[] };
      }

      this.store.updateTurn(turn.id, {
        status: "failed",
        statusReason: holdReason,
        completedAt: now,
      });
      this.store.updateThread(thread.id, {
        status: "failed",
        activeTurnId: null,
        statusReason: holdReason,
        updatedAt: now,
      });
      const released = this.store.releaseClaimForThread(thread.id, now);
      const evs: JournalEvent[] = [
        this.store.appendEvent(
          "turn.failed",
          thread.id,
          turn.id,
          { turnId: turn.id, reason: holdReason, prelaunchRevalidation: true },
          now,
        ),
      ];
      if (released) {
        evs.push(
          this.store.appendEvent(
            "claim.released",
            thread.id,
            turn.id,
            {
              trackerId: released.trackerId,
              issueId: released.issueId,
              reason: "prelaunch_revalidation_failed",
            },
            now,
          ),
        );
      }
      return { valid: false, reason: holdReason, events: evs };
    });

    for (const ev of outcome.events) this.emit(ev);
    return { valid: outcome.valid, reason: outcome.reason };
  }

  /**
   * Records a commit- and worktree-fingerprint-pinned reviewer verdict.
   */
  async recordReview(
    commandId: string,
    input: RecordReviewInput,
  ): Promise<CommandReceipt<{ review: ReviewRecord }>> {
    this.assertCommandId(commandId);
    const canonicalPayload = {
      threadId: input.threadId,
      turnId: input.turnId ?? null,
      candidateCommit: input.candidateCommit,
      reviewerProviderId: input.reviewerProviderId,
      reviewerModel: input.reviewerModel,
      verdict: input.verdict,
      summary: input.summary.trim(),
      findings: input.findings ?? [],
    };
    const payloadHash = hashCanonicalPayload(canonicalPayload);

    const replayed = this.store.lookupCommand<{ review: ReviewRecord }>(
      commandId,
      payloadHash,
    );
    if (replayed) return replayed;

    const thread = this.store.getThread(input.threadId);
    if (!thread) {
      throw new EngineError("THREAD_NOT_FOUND", 404, `Thread "${input.threadId}" not found.`);
    }

    const diff = await this.git.inspectWorktreeDiff(
      thread.worktreePath,
      thread.baseCommit,
    );
    if (diff.headCommit !== input.candidateCommit) {
      throw new EngineError(
        "CANDIDATE_COMMIT_MISMATCH",
        409,
        `Reviewer verified commit ${input.candidateCommit}, but worktree HEAD is ${diff.headCommit}.`,
        { expected: diff.headCommit, actual: input.candidateCommit },
      );
    }

    const now = new Date().toISOString();
    const review: ReviewRecord = {
      id: `rev-${crypto.randomUUID().slice(0, 10)}`,
      threadId: thread.id,
      turnId: input.turnId ?? null,
      candidateCommit: input.candidateCommit,
      worktreeFingerprint: diff.fingerprint,
      reviewerProviderId: input.reviewerProviderId,
      reviewerModel: input.reviewerModel,
      verdict: input.verdict,
      summary: canonicalPayload.summary,
      findings: canonicalPayload.findings,
      createdAt: now,
    };

    const { receipt, event } = this.store.runInTransaction(() => {
      const replayCheck = this.store.lookupCommand<{ review: ReviewRecord }>(
        commandId,
        payloadHash,
      );
      if (replayCheck) return { receipt: replayCheck, event: null as JournalEvent | null };

      this.store.insertReview(review);
      const ev = this.store.appendEvent(
        "review.recorded",
        thread.id,
        review.turnId,
        {
          reviewId: review.id,
          candidateCommit: review.candidateCommit,
          worktreeFingerprint: review.worktreeFingerprint,
          verdict: review.verdict,
        },
        now,
      );
      const rec = this.store.insertCommandReceipt(
        commandId,
        "thread.record_review",
        payloadHash,
        { review },
        now,
      );
      return { receipt: rec, event: ev };
    });

    if (event) this.emit(event);
    return receipt;
  }

  /**
   * Commit-pinned publication gate: ensures the exact current candidate commit
   * has a passing check, an approved review, clean worktree state and a completed thread.
   */
  async evaluatePublicationGate(threadId: string): Promise<PublicationGateResult> {
    const thread = this.store.getThread(threadId);
    if (!thread) {
      throw new EngineError("THREAD_NOT_FOUND", 404, `Thread "${threadId}" not found.`);
    }

    const diff = await this.git.inspectWorktreeDiff(
      thread.worktreePath,
      thread.baseCommit,
    );
    const checks = this.store.listChecksForThread(thread.id);
    const reviews = this.store.listReviewsForThread(thread.id);
    const latestCheck = checks[0] ?? null;
    const latestReview = reviews[0] ?? null;

    const reasons: string[] = [];
    if (thread.status !== "completed") {
      reasons.push(`Thread status is "${thread.status}" (must be "completed").`);
    }
    if (diff.dirty) {
      reasons.push("Worktree has uncommitted changes; candidate commit must be clean.");
    }
    if (diff.headCommit === thread.baseCommit) {
      reasons.push("Worktree HEAD matches base commit; no candidate commit to publish.");
    }

    const matchingCheck = checks.find(
      (c) =>
        c.headCommit === diff.headCommit &&
        c.worktreeFingerprint === diff.fingerprint,
    );
    if (!matchingCheck) {
      reasons.push(
        `No check recorded for exact candidate commit ${diff.headCommit.slice(0, 8)} and current worktree state.`,
      );
    } else if (!matchingCheck.passed) {
      reasons.push(
        `Latest check for commit ${diff.headCommit.slice(0, 8)} failed (exit ${matchingCheck.exitCode}).`,
      );
    }

    const matchingReview = reviews.find(
      (r) =>
        r.candidateCommit === diff.headCommit &&
        r.worktreeFingerprint === diff.fingerprint,
    );
    if (!matchingReview) {
      reasons.push(
        `No review verdict recorded for exact candidate commit ${diff.headCommit.slice(0, 8)}.`,
      );
    } else if (matchingReview.verdict !== "approve") {
      reasons.push(
        `Reviewer did not approve commit ${diff.headCommit.slice(0, 8)} (verdict: ${matchingReview.verdict}).`,
      );
    }

    return {
      eligible: reasons.length === 0,
      threadId: thread.id,
      baseCommit: thread.baseCommit,
      candidateCommit: diff.headCommit,
      worktreeFingerprint: diff.fingerprint,
      dirty: diff.dirty,
      reasons,
      latestCheck: matchingCheck ?? latestCheck,
      latestReview: matchingReview ?? latestReview,
    };
  }

  private assertCommandId(commandId: string): void {
    if (!commandId || !commandId.trim()) {
      throw new EngineError(
        "MISSING_COMMAND_ID",
        400,
        "Mutating commands require a non-empty commandId.",
      );
    }
  }
}

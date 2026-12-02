import type { Database } from "bun:sqlite";
import { hashCanonicalPayload, sha256Hex } from "../shared/canonical.ts";

export interface DraftPublicationRequest {
  runId: string;
  attemptId: string;
  owner: string;
  azureProject?: string;
  repo: string;
  baseBranch: string;
  candidateCommit: string;
  title: string;
  body: string;
}

export interface PublicationIntent extends DraftPublicationRequest {
  headBranch: string;
  marker: string;
}

export interface PublishedPullRequest {
  number: number;
  url: string;
  headCommit: string;
  draft: boolean;
  state: "open" | "closed";
}

export interface ObservedPullRequest extends PublishedPullRequest {
  headBranch: string;
  baseBranch: string;
  headRepository: string | null;
  body: string | null;
}

export type PublicationResult =
  | { status: "published"; pullRequest: PublishedPullRequest }
  | { status: "held" | "outcome_unknown"; reason: string };

export interface PublicationPort {
  ensureBranch(intent: PublicationIntent): Promise<void>;
  findPullRequests(intent: PublicationIntent): Promise<ObservedPullRequest[]>;
  createDraft(intent: PublicationIntent): Promise<ObservedPullRequest>;
}

// Null means the current attempt, clean candidate, check and approval evidence,
// and freshly fetched issue revision still authorise this external step.
export type VerifyCurrentEvidence = (intent: PublicationIntent) => Promise<string | null>;

type StoredPublication =
  | { intent: PublicationIntent; phase: "prepared" | "creating"; pullRequest: null }
  | { intent: PublicationIntent; phase: "published"; pullRequest: PublishedPullRequest };

export interface PublicationStore {
  prepare(intent: PublicationIntent): StoredPublication;
  get(attemptId: string): StoredPublication | null;
  beginCreate(attemptId: string): boolean;
  complete(attemptId: string, pullRequest: PublishedPullRequest): PublishedPullRequest;
}

export class SqlitePublicationStore implements PublicationStore {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS draft_publications (
        attempt_id TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        intent TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('prepared', 'creating', 'published')),
        pull_request TEXT,
        CHECK ((phase = 'published') = (pull_request IS NOT NULL))
      )
    `);
  }

  prepare(intent: PublicationIntent): StoredPublication {
    const requestHash = hashCanonicalPayload(intent);
    return this.db.transaction(() => {
      this.db.query(`
        INSERT INTO draft_publications (attempt_id, request_hash, intent, phase)
        VALUES (?, ?, ?, 'prepared') ON CONFLICT (attempt_id) DO NOTHING
      `).run(intent.attemptId, requestHash, JSON.stringify(intent));
      const row = this.read(intent.attemptId)!;
      if (row.request_hash !== requestHash) {
        throw new PublicationConflict("This attempt already has an intent for different publication details.");
      }
      return this.decode(row);
    }).immediate();
  }

  get(attemptId: string): StoredPublication | null {
    const row = this.read(attemptId);
    return row ? this.decode(row) : null;
  }

  findPublishedThread(url: string): { threadId: string; headCommit: string } | null {
    return this.db.query<{ threadId: string; headCommit: string }, [string]>(`
      SELECT json_extract(intent, '$.runId') AS threadId,
             json_extract(pull_request, '$.headCommit') AS headCommit
      FROM draft_publications WHERE phase = 'published'
        AND json_extract(pull_request, '$.url') = ? COLLATE NOCASE
      LIMIT 1
    `).get(url);
  }

  beginCreate(attemptId: string): boolean {
    return this.db.query(`
      UPDATE draft_publications SET phase = 'creating'
      WHERE attempt_id = ? AND phase = 'prepared'
    `).run(attemptId).changes === 1;
  }

  complete(attemptId: string, pullRequest: PublishedPullRequest): PublishedPullRequest {
    return this.db.transaction(() => {
      this.db.query(`
        UPDATE draft_publications SET phase = 'published', pull_request = ?
        WHERE attempt_id = ? AND phase IN ('prepared', 'creating')
      `).run(JSON.stringify(pullRequest), attemptId);
      const saved = this.get(attemptId);
      if (saved?.phase !== "published" || saved.pullRequest.number !== pullRequest.number) {
        throw new PublicationConflict("The observed PR disagrees with the stored publication result.");
      }
      return saved.pullRequest;
    }).immediate();
  }

  private read(attemptId: string) {
    return this.db.query<PublicationRow, [string]>(`
      SELECT request_hash, intent, phase, pull_request FROM draft_publications WHERE attempt_id = ?
    `).get(attemptId);
  }

  private decode(row: PublicationRow): StoredPublication {
    const intent = JSON.parse(row.intent) as PublicationIntent;
    if (row.phase === "published") {
      return { intent, phase: row.phase, pullRequest: JSON.parse(row.pull_request!) as PublishedPullRequest };
    }
    return { intent, phase: row.phase, pullRequest: null };
  }
}

interface PublicationRow {
  request_hash: string;
  intent: string;
  phase: StoredPublication["phase"];
  pull_request: string | null;
}

export class PublicationConflict extends Error {}
export class PublicationEvidenceUnavailable extends Error {}

function validAzurePath(value: string): boolean {
  return Boolean(value.trim()) && !/^\.+$/.test(value) && !/[\x00-\x1f/\\?#]/.test(value);
}

function buildIntent(request: DraftPublicationRequest): PublicationIntent {
  if (!request.runId || !request.attemptId || !request.title.trim()
    || !/^[a-z\d](?:[a-z\d-]{0,38})$/i.test(request.owner)
    || !(request.azureProject === undefined ? /^[\w.-]+$/.test(request.repo) : validAzurePath(request.azureProject) && validAzurePath(request.repo))
    || /^\.+$/.test(request.repo)
    || !request.baseBranch.trim() || !/^[a-f\d]{40}$/i.test(request.candidateCommit)) {
    throw new PublicationConflict("Draft publication requires a run, attempt, SCM repository, target, title and full Git commit.");
  }
  const key = sha256Hex(JSON.stringify([request.runId, request.attemptId]));
  return {
    ...request,
    candidateCommit: request.candidateCommit.toLowerCase(),
    headBranch: `neokod/attempt-${key}`,
    marker: `<!-- neokod-publication:${key} -->`,
  };
}

export class DraftPublisher {
  constructor(private readonly store: PublicationStore, private readonly port: PublicationPort) {}

  async publish(request: DraftPublicationRequest, verifyCurrent: VerifyCurrentEvidence): Promise<PublicationResult> {
    try {
      const intent = buildIntent(request);
      const saved = this.store.prepare(intent);
      if (saved.phase !== "prepared") return this.reconcile(intent.attemptId);

      const observed = this.recordObservation(intent, await this.port.findPullRequests(intent));
      if (observed) return observed;

      const beforePush = await verifyCurrent(intent);
      if (beforePush !== null) return { status: "held", reason: beforePush };
      await this.port.ensureBranch(intent);

      const beforeCreate = await verifyCurrent(intent);
      if (beforeCreate !== null) return { status: "held", reason: beforeCreate };
      if (!this.store.beginCreate(intent.attemptId)) return this.reconcile(intent.attemptId);

      try {
        const created = await this.port.createDraft(intent);
        return this.recordObservation(intent, [created])!;
      } catch {
        return this.reconcile(intent.attemptId);
      }
    } catch (error) {
      if (error instanceof PublicationEvidenceUnavailable) throw error;
      return {
        status: "held",
        reason: error instanceof PublicationConflict || error instanceof PublicationPortError
          ? error.message
          : "Could not prepare publication. Verify local state and SCM connectivity before retrying.",
      };
    }
  }

  async reconcileAfterOperatorReview(attemptId: string): Promise<PublicationResult> {
    const saved = this.store.get(attemptId);
    if (!saved || saved.phase === "prepared") return { status: "held", reason: "PR creation was not started." };
    if (saved.phase === "published") return { status: "published", pullRequest: saved.pullRequest };
    try {
      const observed = this.recordObservation(saved.intent, await this.port.findPullRequests(saved.intent));
      return observed ?? { status: "held", reason: "The SCM provider reports no PR for this attempt branch. The ticket can be retried." };
    } catch {
      return { status: "outcome_unknown", reason: "The SCM provider could not confirm the publication state. The issue remains held." };
    }
  }

  async reconcile(attemptId: string): Promise<PublicationResult> {
    const saved = this.store.get(attemptId);
    if (!saved) return { status: "held", reason: "No publication intent exists for this attempt." };
    if (saved.phase === "published") return { status: "published", pullRequest: saved.pullRequest };
    if (saved.phase === "prepared") return { status: "held", reason: "PR creation was not started." };

    try {
      const observed = this.recordObservation(saved.intent, await this.port.findPullRequests(saved.intent));
      if (observed) return observed;
    } catch {
      return { status: "outcome_unknown", reason: "Publication could not be confirmed. Retry reconciliation." };
    }
    return { status: "outcome_unknown", reason: "The SCM provider has not confirmed the PR. Reconcile before starting another publication." };
  }

  private recordObservation(intent: PublicationIntent, rows: ObservedPullRequest[]): PublicationResult | null {
    if (rows.length === 0) return null;
    const row = rows[0]!;
    if (rows.length !== 1 || !row.draft || row.state !== "open" || row.headBranch !== intent.headBranch || row.baseBranch !== intent.baseBranch
      || row.headCommit.toLowerCase() !== intent.candidateCommit
      || row.headRepository?.toLowerCase() !== `${intent.owner}/${intent.repo}`.toLowerCase()
      || !row.body?.includes(intent.marker)) {
      return { status: "held", reason: "A PR exists on the publication branch with conflicting identity or candidate evidence." };
    }
    const { number, url, headCommit, draft, state } = row;
    const pullRequest = this.store.complete(intent.attemptId, { number, url, headCommit, draft, state });
    return { status: "published", pullRequest };
  }
}

// Transport errors carry only messages safe for the run journal and browser.
export class PublicationPortError extends Error {}

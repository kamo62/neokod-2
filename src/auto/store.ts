import type { IssueSnapshot } from "../engine/ports.ts";
import type { JournalStore } from "../engine/store.ts";
import type { AutoPolicy, AutoQueueItem, AutoRunRequest } from "./types.ts";

export interface QueueRecord extends AutoQueueItem {
  issue: IssueSnapshot | null;
  filterRank: number | null;
  manual: boolean;
  request: AutoRunRequest | null;
  retryOfThreadId: string | null;
  refreshRevision?: boolean;
}

export interface TrackerBackoff {
  failures: number;
  retryAt: number;
}

interface Row {
  data: string;
}

export class AutoStore {
  constructor(private readonly journal: JournalStore) {
    this.journal.db.exec(`
      CREATE TABLE IF NOT EXISTS auto_policies (
        id TEXT PRIMARY KEY,
        tracker_id TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auto_queue (
        id TEXT PRIMARY KEY,
        policy_id TEXT NOT NULL REFERENCES auto_policies(id),
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auto_tracker_backoff (
        tracker_id TEXT PRIMARY KEY,
        failures INTEGER NOT NULL,
        retry_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_auto_queue_policy ON auto_queue(policy_id);
    `);
  }

  policies(trackerId: string): AutoPolicy[] {
    return this.journal.db.query<Row, [string]>("SELECT data FROM auto_policies WHERE tracker_id = ? ORDER BY rowid")
      .all(trackerId).map((row) => JSON.parse(row.data) as AutoPolicy);
  }

  policy(id: string, trackerId: string): AutoPolicy | null {
    const row = this.journal.db.query<Row, [string, string]>("SELECT data FROM auto_policies WHERE id = ? AND tracker_id = ?")
      .get(id, trackerId);
    return row ? JSON.parse(row.data) as AutoPolicy : null;
  }

  savePolicy(policy: AutoPolicy, trackerId: string): void {
    this.journal.db.query(`INSERT INTO auto_policies (id, tracker_id, data) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data`)
      .run(policy.id, trackerId, JSON.stringify(policy));
  }

  queue(trackerId: string): QueueRecord[] {
    return this.journal.db.query<Row, [string]>(`SELECT q.data FROM auto_queue q
      JOIN auto_policies p ON q.policy_id = p.id WHERE p.tracker_id = ? ORDER BY q.rowid`)
      .all(trackerId).map((row) => JSON.parse(row.data) as QueueRecord);
  }

  item(id: string, trackerId: string): QueueRecord | null {
    const row = this.journal.db.query<Row, [string, string]>(`SELECT q.data FROM auto_queue q
      JOIN auto_policies p ON q.policy_id = p.id WHERE q.id = ? AND p.tracker_id = ?`)
      .get(id, trackerId);
    return row ? JSON.parse(row.data) as QueueRecord : null;
  }

  saveItem(item: QueueRecord): void {
    this.journal.db.query(`INSERT INTO auto_queue (id, policy_id, data) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data`)
      .run(item.id, item.policyId, JSON.stringify(item));
  }

  backoff(trackerId: string): TrackerBackoff | null {
    return this.journal.db.query<TrackerBackoff, [string]>(`SELECT failures, retry_at as retryAt
      FROM auto_tracker_backoff WHERE tracker_id = ?`).get(trackerId);
  }

  saveBackoff(trackerId: string, backoff: TrackerBackoff): void {
    this.journal.db.query(`INSERT INTO auto_tracker_backoff (tracker_id, failures, retry_at) VALUES (?, ?, ?)
      ON CONFLICT(tracker_id) DO UPDATE SET failures = excluded.failures, retry_at = excluded.retry_at`)
      .run(trackerId, backoff.failures, backoff.retryAt);
  }

  clearBackoff(trackerId: string): void {
    this.journal.db.query("DELETE FROM auto_tracker_backoff WHERE tracker_id = ?").run(trackerId);
  }
}

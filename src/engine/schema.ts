import type { Database } from "bun:sqlite";

export function applySchema(db: Database): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      repo_path TEXT NOT NULL UNIQUE,
      default_branch TEXT NOT NULL,
      check_preset_id TEXT NOT NULL,
      check_command_label TEXT NOT NULL,
      is_fixture INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS commands (
      command_id TEXT PRIMARY KEY,
      command_type TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      title TEXT NOT NULL,
      source_kind TEXT NOT NULL DEFAULT 'manual',
      issue_ref_json TEXT,
      provider_id TEXT NOT NULL,
      provider_kind TEXT NOT NULL,
      model TEXT NOT NULL,
      provider_session_id TEXT,
      session_continuable INTEGER NOT NULL DEFAULT 0,
      base_commit TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      worktree_branch TEXT NOT NULL,
      status TEXT NOT NULL,
      active_turn_id TEXT,
      status_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id),
      turn_number INTEGER NOT NULL,
      prompt TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      model TEXT NOT NULL,
      provider_session_id TEXT,
      provider_turn_id TEXT,
      resumed_session INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      status_reason TEXT,
      assistant_text TEXT NOT NULL DEFAULT '',
      plan_steps_json TEXT NOT NULL DEFAULT '[]',
      tool_calls_json TEXT NOT NULL DEFAULT '[]',
      started_at TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(thread_id, turn_number)
    );

    CREATE TABLE IF NOT EXISTS checks (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id),
      turn_id TEXT REFERENCES turns(id),
      command_id TEXT NOT NULL,
      command_label TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      head_commit TEXT NOT NULL,
      worktree_fingerprint TEXT NOT NULL,
      passed INTEGER NOT NULL,
      exit_code INTEGER NOT NULL,
      stdout TEXT NOT NULL,
      stderr TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id),
      turn_id TEXT REFERENCES turns(id),
      candidate_commit TEXT NOT NULL,
      worktree_fingerprint TEXT NOT NULL,
      reviewer_provider_id TEXT NOT NULL,
      reviewer_model TEXT NOT NULL,
      verdict TEXT NOT NULL,
      summary TEXT NOT NULL,
      findings_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS issue_claims (
      tracker_id TEXT NOT NULL,
      issue_id TEXT NOT NULL,
      issue_key TEXT NOT NULL,
      issue_revision TEXT NOT NULL,
      thread_id TEXT NOT NULL REFERENCES threads(id),
      policy_id TEXT,
      policy_revision TEXT,
      profile_json TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      released_at TEXT,
      PRIMARY KEY (tracker_id, issue_id)
    );

    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      thread_id TEXT,
      turn_id TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_turns_thread ON turns(thread_id, turn_number);
    CREATE INDEX IF NOT EXISTS idx_checks_thread ON checks(thread_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_reviews_thread ON reviews(thread_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_claims_thread ON issue_claims(thread_id);
    CREATE INDEX IF NOT EXISTS idx_events_thread ON events(thread_id, seq);
  `);
}

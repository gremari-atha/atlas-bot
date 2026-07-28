/**
 * Database - SQLite wrapper with system tables
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import DatabaseConstructor, {
  type Database as BetterSqlite3Database,
  type RunResult,
} from "better-sqlite3";

export class Database {
  private db: BetterSqlite3Database;

  constructor(dbPath: string) {
    // Ensure directory exists
    const dir = dirname(dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    this.db = new DatabaseConstructor(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
  }

  /**
   * Initialize system tables
   */
  initSystemTables(): void {
    // Key-Value Store
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sys_kv_store (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT (datetime('now'))
      )
    `);

    // Task Queue & History
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sys_tasks (
        id TEXT PRIMARY KEY,
        execution_id TEXT,
        module_instance_id TEXT NOT NULL,
        type TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'INTERNAL',
        status TEXT NOT NULL DEFAULT 'PENDING',
        payload TEXT DEFAULT '{}',
        execute_at TEXT DEFAULT (datetime('now')),
        created_at TEXT DEFAULT (datetime('now')),
        started_at TEXT,
        completed_at TEXT,
        error TEXT,
        max_retries INTEGER DEFAULT 0,
        retry_count INTEGER DEFAULT 0,
        reported INTEGER DEFAULT 0
      )
    `);

    try {
      this.db.exec(
        "ALTER TABLE sys_tasks ADD COLUMN reported INTEGER DEFAULT 0",
      );
    } catch {
      // Kolom mungkin sudah ada, abaikan
    }

    const taskColumns = new Set(
      this.all<{ name: string }>("PRAGMA table_info(sys_tasks)").map(
        ({ name }) => name,
      ),
    );
    if (!taskColumns.has("execution_id")) {
      this.db.exec("ALTER TABLE sys_tasks ADD COLUMN execution_id TEXT");
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sys_task_reports (
        completion_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        execution_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('COMPLETED', 'FAILED')),
        message TEXT,
        state TEXT NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'ACKED')),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        acked_at TEXT,
        ack_error TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(task_id, execution_id)
      );
      CREATE INDEX IF NOT EXISTS idx_task_reports_state
        ON sys_task_reports(state, created_at);
    `);

    // Preserve completions created by older bot versions without inventing an
    // execution identity the old schema never stored.
    const legacyReports = this.all<{
      id: string;
      status: "COMPLETED" | "FAILED";
      error: string | null;
    }>(
      `SELECT id, status, error FROM sys_tasks
       WHERE source = 'EXTERNAL'
         AND status IN ('COMPLETED', 'FAILED')
         AND reported = 0
         AND NOT EXISTS (
           SELECT 1 FROM sys_task_reports WHERE task_id = sys_tasks.id
         )`,
    );
    for (const task of legacyReports) {
      this.run(
        `INSERT INTO sys_task_reports
          (completion_id, task_id, execution_id, status, message)
         VALUES (?, ?, '', ?, ?)`,
        [randomUUID(), task.id, task.status, task.error],
      );
    }

    // Create index for faster queue queries
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON sys_tasks(status)
    `);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tasks_instance ON sys_tasks(module_instance_id)
    `);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tasks_execute_at ON sys_tasks(execute_at)
    `);
  }

  /**
   * Get single row
   */
  get<T>(query: string, params: unknown[] = []): T | undefined {
    const stmt = this.db.prepare(query);
    return stmt.get(...params) as T | undefined;
  }

  /**
   * Get all rows
   */
  all<T>(query: string, params: unknown[] = []): T[] {
    const stmt = this.db.prepare(query);
    return stmt.all(...params) as T[];
  }

  /**
   * Run a query (insert, update, delete)
   */
  run(query: string, params: unknown[] = []): RunResult {
    const stmt = this.db.prepare(query);
    return stmt.run(...params);
  }

  /**
   * Execute raw SQL (for DDL statements)
   */
  exec(query: string): void {
    this.db.exec(query);
  }

  /**
   * Run multiple statements in a transaction
   */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * Close database connection
   */
  close(): void {
    this.db.close();
  }

  /**
   * Get raw database instance (for advanced usage)
   */
  getRaw(): BetterSqlite3Database {
    return this.db;
  }
}

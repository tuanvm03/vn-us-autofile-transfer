import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INITIAL_SCHEMA_PATH = resolve(__dirname, '../../../migrations/0001_initial_schema.sql');

class SqliteD1PreparedStatement {
  private readonly db: DatabaseSync;
  private readonly query: string;
  private boundValues: SQLInputValue[] = [];

  constructor(db: DatabaseSync, query: string, values: SQLInputValue[] = []) {
    this.db = db;
    this.query = query;
    this.boundValues = values;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    const normalized = values.map((v) => (v === undefined ? null : (v as SQLInputValue)));
    return new SqliteD1PreparedStatement(
      this.db,
      this.query,
      normalized,
    ) as unknown as D1PreparedStatement;
  }

  private prepareExecution(): { sql: string; params: SQLInputValue[] } {
    if (!/\?\d+/.test(this.query)) {
      return { sql: this.query, params: this.boundValues };
    }
    const expandedParams: SQLInputValue[] = [];
    const normalizedSql = this.query.replace(/\?(\d+)/g, (_match, digits: string) => {
      const idx = Number.parseInt(digits, 10) - 1;
      const val = idx >= 0 && idx < this.boundValues.length ? this.boundValues[idx]! : null;
      expandedParams.push(val);
      return '?';
    });
    return { sql: normalizedSql, params: expandedParams };
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const { sql, params } = this.prepareExecution();
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...params) as Record<string, unknown> | undefined;
    if (!row) {
      return null;
    }
    if (colName) {
      return ((row[colName] as T) ?? null);
    }
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const { sql, params } = this.prepareExecution();
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params) as T[];
    return {
      results: rows,
      success: true,
      meta: {
        duration: 0,
        changes: 0,
        last_row_id: 0,
        changed_db: false,
        size_after: 0,
        rows_read: rows.length,
        rows_written: 0,
      },
    };
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const { sql, params } = this.prepareExecution();
    const stmt = this.db.prepare(sql);
    const info = stmt.run(...params);
    return {
      results: [],
      success: true,
      meta: {
        duration: 0,
        changes: Number(info.changes),
        last_row_id: Number(info.lastInsertRowid),
        changed_db: Number(info.changes) > 0,
        size_after: 0,
        rows_read: 0,
        rows_written: Number(info.changes),
      },
    };
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    const res = await this.all<Record<string, unknown>>();
    return (res.results ?? []).map((row) => Object.values(row) as unknown as T);
  }
}

/**
 * Creates an in-memory SQLite instance backed by Node v22 `node:sqlite`,
 * executes `migrations/0001_initial_schema.sql`, and exposes a Cloudflare `D1Database`-compatible adapter.
 */
export function createInMemoryD1(): { db: D1Database; rawSqlite: DatabaseSync } {
  const rawSqlite = new DatabaseSync(':memory:');
  const migrationSql = readFileSync(INITIAL_SCHEMA_PATH, 'utf-8');
  rawSqlite.exec(migrationSql);

  const d1Adapter = {
    prepare(query: string): D1PreparedStatement {
      return new SqliteD1PreparedStatement(rawSqlite, query) as unknown as D1PreparedStatement;
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      rawSqlite.exec('BEGIN');
      try {
        const out: D1Result<T>[] = [];
        for (const stmt of statements) {
          out.push(await stmt.run<T>());
        }
        rawSqlite.exec('COMMIT');
        return out;
      } catch (err) {
        rawSqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(query: string): Promise<D1ExecResult> {
      rawSqlite.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;

  return { db: d1Adapter, rawSqlite };
}

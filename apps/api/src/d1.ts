/**
 * The slice of Cloudflare's D1 binding this package uses.
 *
 * Declared here rather than pulled from @cloudflare/workers-types so the package type-checks
 * and tests under plain Node; the real binding is a superset.
 */

export interface D1Result<T> {
  results: T[];
  success: boolean;
  meta: { changes: number; last_row_id: number };
}

export interface D1Stmt {
  bind(...values: unknown[]): D1Stmt;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  raw<T = unknown[]>(): Promise<T[]>;
}

export interface D1Like {
  prepare(sql: string): D1Stmt;
  batch<T = unknown>(stmts: D1Stmt[]): Promise<D1Result<T>[]>;
  exec(sql: string): Promise<unknown>;
}

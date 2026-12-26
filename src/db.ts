// Postgres access. Uses DATABASE_URL (Neon). Without it, an in-process Postgres (PGlite) is used
// so that tests run with no account. PGlite data is lost on restart.
import pg from "pg";

export type Query = (sql: string, params?: unknown[]) => Promise<any[]>;
type Db = { query: Query; tx: <T>(fn: (q: Query) => Promise<T>) => Promise<T> };

async function connect(): Promise<Db> {
  if (process.env.DATABASE_URL) {
    // pg already treats "require" as "verify-full"; saying so explicitly silences its warning.
    const connectionString = process.env.DATABASE_URL.replace(/sslmode=(prefer|require|verify-ca)\b/, "sslmode=verify-full");
    const pool = new pg.Pool({ connectionString, max: 5 });
    pool.on("error", (e) => console.error("idle database connection dropped:", e.message)); // Neon sleeps when idle
    return {
      query: async (sql, params) => (await pool.query(sql, params)).rows,
      tx: async (fn) => {
        const c = await pool.connect();
        try {
          await c.query("BEGIN");
          const out = await fn(async (sql, params) => (await c.query(sql, params)).rows);
          await c.query("COMMIT");
          return out;
        } catch (e) {
          await c.query("ROLLBACK").catch(() => {});
          throw e;
        } finally {
          c.release();
        }
      },
    };
  }
  const { PGlite } = await import("@electric-sql/pglite");
  const lite = new PGlite(process.env.PGLITE_DIR);
  return {
    query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any[],
    tx: (fn) => lite.transaction((t) => fn(async (sql, params) => (await t.query(sql, params as any[])).rows as any[])) as any,
  };
}

export const db = await connect();

for (const sql of [
  `CREATE TABLE IF NOT EXISTS users (id uuid PRIMARY KEY, profile jsonb NOT NULL, extra jsonb NOT NULL DEFAULT '[]', cart jsonb NOT NULL DEFAULT '{}')`,
  `CREATE TABLE IF NOT EXISTS tokens (hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id))`,
  `CREATE TABLE IF NOT EXISTS confirmations (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), cart_hash text NOT NULL, expires_at timestamptz NOT NULL, used boolean NOT NULL DEFAULT false, warnings jsonb NOT NULL)`,
  `ALTER TABLE confirmations ADD COLUMN IF NOT EXISTS asked boolean NOT NULL DEFAULT false`,
  `CREATE TABLE IF NOT EXISTS orders (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), items jsonb NOT NULL, total integer NOT NULL, placed_at timestamptz NOT NULL DEFAULT now(), cancelled boolean NOT NULL DEFAULT false)`,
  `CREATE TABLE IF NOT EXISTS accounts (email text PRIMARY KEY, password_hash text NOT NULL, user_id uuid NOT NULL UNIQUE REFERENCES users(id))`,
  `CREATE TABLE IF NOT EXISTS sessions (hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), expires_at timestamptz NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS chats (user_id uuid PRIMARY KEY REFERENCES users(id), history jsonb NOT NULL, state jsonb NOT NULL)`,
]) await db.query(sql);

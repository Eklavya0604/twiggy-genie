import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import pg from 'pg';

const { Pool } = pg;
const SNAPSHOT_ID = 'primary';

async function ensureTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS twiggy_snapshots (
      id TEXT PRIMARY KEY,
      data BYTEA NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export async function restoreFromNeon(databaseUrl, databasePath) {
  const pool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 15_000 });
  try {
    await ensureTable(pool);
    const { rows } = await pool.query('SELECT data FROM twiggy_snapshots WHERE id = $1', [SNAPSHOT_ID]);
    if (rows[0]?.data?.length) {
      mkdirSync(dirname(databasePath), { recursive: true });
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(databasePath + suffix)) rmSync(databasePath + suffix, { force: true });
      }
      writeFileSync(databasePath, rows[0].data);
      console.log(`Restored SQLite snapshot from Neon Postgres (${rows[0].data.length} bytes).`);
    } else {
      console.log('Neon Postgres connected — no prior snapshot found; starting fresh.');
    }
    return pool;
  } catch (error) {
    console.warn(`Neon restore failed (${error.message}); continuing with local SQLite.`);
    await pool.end().catch(() => {});
    return null;
  }
}

export function startNeonSync(pool, databasePath, store, intervalMs = 30_000) {
  if (!pool) return { syncNow: async () => {}, stop: async () => {} };
  let lastHash = existsSync(databasePath)
    ? createHash('sha256').update(readFileSync(databasePath)).digest('hex')
    : '';
  let syncing = false;

  async function syncNow(force = false) {
    if (syncing || !existsSync(databasePath)) return;
    syncing = true;
    try {
      store.checkpoint?.();
      const buffer = readFileSync(databasePath);
      const hash = createHash('sha256').update(buffer).digest('hex');
      if (!force && hash === lastHash) return;
      await pool.query(
        `INSERT INTO twiggy_snapshots (id, data, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
        [SNAPSHOT_ID, buffer],
      );
      lastHash = hash;
      console.log(`Synced SQLite snapshot to Neon Postgres (${buffer.length} bytes).`);
    } catch (error) {
      console.warn(`Neon sync failed (${error.message}).`);
    } finally {
      syncing = false;
    }
  }

  const timer = setInterval(() => { syncNow(); }, intervalMs);
  timer.unref();

  return {
    syncNow,
    stop: async () => {
      clearInterval(timer);
      await syncNow(true);
      await pool.end().catch(() => {});
    },
  };
}

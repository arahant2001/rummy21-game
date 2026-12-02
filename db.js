import pg from 'pg';

const { Pool, Client } = pg;

function buildPoolConfig(databaseUrl) {
  const raw = typeof databaseUrl === 'string' ? databaseUrl.trim() : '';
  if (!raw) return null;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    console.warn('[db] Invalid PostgreSQL URL format; falling back to in-memory stats.');
    return null;
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    console.warn('[db] Unsupported PostgreSQL URL protocol; falling back to in-memory stats.');
    return null;
  }

  const sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
  const useLibpqCompat = (parsed.searchParams.get('uselibpqcompat') || '').toLowerCase() === 'true';
  const host = (parsed.hostname || '').toLowerCase();
  const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '::1';

  let ssl;
  if (sslMode === 'disable' || (isLocalHost && sslMode !== 'require' && sslMode !== 'verify-full')) {
    ssl = false;
  } else if (sslMode === 'no-verify') {
    ssl = { rejectUnauthorized: false };
  } else {
    ssl = { rejectUnauthorized: true };
    if (!useLibpqCompat && (sslMode === 'prefer' || sslMode === 'require' || sslMode === 'verify-ca')) {
      // Avoid pg-connection-string warning while keeping strict verify-full certificate validation
      parsed.searchParams.set('sslmode', 'verify-full');
    }
  }

  return {
    connectionString: parsed.toString(),
    ssl,
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  };
}

export function createStatsStore({
  databaseUrl = process.env.DATABASE_URL,
  directDatabaseUrl = process.env.DATABASE_URL_UNPOOLED,
  poolFactory = null
} = {}) {
  const poolConfig = poolFactory ? { custom: true } : buildPoolConfig(databaseUrl);
  const directConfig = poolFactory || !directDatabaseUrl || directDatabaseUrl.trim() === (databaseUrl || '').trim()
    ? null
    : buildPoolConfig(directDatabaseUrl);

  const pool = poolConfig
    ? (poolFactory ? poolFactory() : new Pool(poolConfig))
    : null;

  if (pool && typeof pool.on === 'function') {
    // Prevent idle serverless Postgres disconnects (e.g. Neon scale-to-zero) from crashing the process
    pool.on('error', (err) => {
      console.error('[db] Idle Postgres client error:', err?.message || 'Unknown error');
    });
  }

  const liveStats = {
    totalTablesOpened: 0,
    totalTablesStarted: 0,
    totalHandsDealt: 0,
    peakConcurrentTables: 0
  };

  const pendingDelta = {
    tablesOpened: 0,
    tablesStarted: 0,
    handsDealt: 0,
    maxConcurrent: 0
  };

  let schemaInitialized = false;
  let opChain = Promise.resolve();

  function applyRowWithPending(row) {
    const baseOpened = Math.max(0, Number(row?.total_tables_opened) || 0);
    const baseStarted = Math.max(0, Number(row?.total_tables_started) || 0);
    const baseDealt = Math.max(0, Number(row?.total_hands_dealt) || 0);
    const basePeak = Math.max(0, Number(row?.peak_concurrent_tables) || 0);

    liveStats.totalTablesOpened = baseOpened + pendingDelta.tablesOpened;
    liveStats.totalTablesStarted = baseStarted + pendingDelta.tablesStarted;
    liveStats.totalHandsDealt = baseDealt + pendingDelta.handsDealt;
    liveStats.peakConcurrentTables = Math.max(basePeak, pendingDelta.maxConcurrent);
  }

  async function runSchemaSql(executor) {
    await executor.query(`
      CREATE TABLE IF NOT EXISTS rummy_server_stats (
        id INTEGER PRIMARY KEY,
        total_tables_opened INTEGER NOT NULL DEFAULT 0,
        total_tables_started INTEGER NOT NULL DEFAULT 0,
        total_hands_dealt INTEGER NOT NULL DEFAULT 0,
        peak_concurrent_tables INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await executor.query(
      `INSERT INTO rummy_server_stats (
         id, total_tables_opened, total_tables_started, total_hands_dealt, peak_concurrent_tables
       ) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO NOTHING`,
      [1, 0, 0, 0, 0]
    );
  }

  async function ensureSchema() {
    if (!pool || schemaInitialized) return;
    // Prefer direct (unpooled) connection for DDL when provided, per Neon PgBouncer best practices
    if (directConfig) {
      const directClient = new Client(directConfig);
      try {
        await directClient.connect();
        await runSchemaSql(directClient);
        schemaInitialized = true;
        return;
      } catch (err) {
        console.warn('[db] Direct schema init failed, retrying via pooled connection:', err?.message || 'Unknown error');
      } finally {
        await directClient.end().catch(() => {});
      }
    }
    await runSchemaSql(pool);
    schemaInitialized = true;
  }

  function hasPendingDeltas() {
    return (
      pendingDelta.tablesOpened > 0 ||
      pendingDelta.tablesStarted > 0 ||
      pendingDelta.handsDealt > 0 ||
      pendingDelta.maxConcurrent > 0
    );
  }

  function enqueue(task) {
    const next = opChain.then(task);
    opChain = next.catch(() => {});
    return next;
  }

  async function syncWithDb({ readIfClean = false } = {}) {
    if (!pool) return getLocalCopy();

    return enqueue(async () => {
      await ensureSchema();

      if (hasPendingDeltas()) {
        const batch = {
          tablesOpened: pendingDelta.tablesOpened,
          tablesStarted: pendingDelta.tablesStarted,
          handsDealt: pendingDelta.handsDealt,
          maxConcurrent: pendingDelta.maxConcurrent
        };
        pendingDelta.tablesOpened = 0;
        pendingDelta.tablesStarted = 0;
        pendingDelta.handsDealt = 0;
        pendingDelta.maxConcurrent = 0;

        try {
          const res = await pool.query(
            `UPDATE rummy_server_stats
             SET total_tables_opened = total_tables_opened + $1,
                 total_tables_started = total_tables_started + $2,
                 total_hands_dealt = total_hands_dealt + $3,
                 peak_concurrent_tables = GREATEST(peak_concurrent_tables, $4),
                 updated_at = NOW()
             WHERE id = $5
             RETURNING total_tables_opened, total_tables_started, total_hands_dealt, peak_concurrent_tables`,
            [batch.tablesOpened, batch.tablesStarted, batch.handsDealt, batch.maxConcurrent, 1]
          );
          if (res?.rows?.[0]) {
            applyRowWithPending(res.rows[0]);
          }
        } catch (err) {
          // Restore batch on failure so no counts are lost before retrying later
          pendingDelta.tablesOpened += batch.tablesOpened;
          pendingDelta.tablesStarted += batch.tablesStarted;
          pendingDelta.handsDealt += batch.handsDealt;
          pendingDelta.maxConcurrent = Math.max(pendingDelta.maxConcurrent, batch.maxConcurrent);
          throw err;
        }
      } else if (readIfClean) {
        const res = await pool.query(
          `SELECT total_tables_opened, total_tables_started, total_hands_dealt, peak_concurrent_tables
           FROM rummy_server_stats
           WHERE id = $1`,
          [1]
        );
        if (res?.rows?.[0]) {
          applyRowWithPending(res.rows[0]);
        }
      }

      return getLocalCopy();
    });
  }

  function getLocalCopy() {
    return {
      totalTablesOpened: liveStats.totalTablesOpened,
      totalTablesStarted: liveStats.totalTablesStarted,
      totalHandsDealt: liveStats.totalHandsDealt,
      peakConcurrentTables: liveStats.peakConcurrentTables
    };
  }

  return {
    isPersisted() {
      return Boolean(pool);
    },

    record({ tablesOpened = 0, tablesStarted = 0, handsDealt = 0, concurrentTables = 0 } = {}) {
      const dOpened = Math.max(0, Number(tablesOpened) || 0);
      const dStarted = Math.max(0, Number(tablesStarted) || 0);
      const dDealt = Math.max(0, Number(handsDealt) || 0);
      const concurrent = Math.max(0, Number(concurrentTables) || 0);

      liveStats.totalTablesOpened += dOpened;
      liveStats.totalTablesStarted += dStarted;
      liveStats.totalHandsDealt += dDealt;
      if (concurrent > liveStats.peakConcurrentTables) {
        liveStats.peakConcurrentTables = concurrent;
      }

      if (!pool) return;

      pendingDelta.tablesOpened += dOpened;
      pendingDelta.tablesStarted += dStarted;
      pendingDelta.handsDealt += dDealt;
      if (concurrent > pendingDelta.maxConcurrent) {
        pendingDelta.maxConcurrent = concurrent;
      }

      syncWithDb({ readIfClean: false }).catch((err) => {
        console.error('[db] Failed to persist server stats:', err?.message || 'Unknown error');
      });
    },

    async getSnapshot() {
      if (!pool) return getLocalCopy();
      try {
        return await syncWithDb({ readIfClean: true });
      } catch (err) {
        console.error('[db] Failed to read server stats; serving cached totals:', err?.message || 'Unknown error');
        return getLocalCopy();
      }
    },

    async warmup() {
      if (!pool) return getLocalCopy();
      try {
        return await syncWithDb({ readIfClean: true });
      } catch (err) {
        console.error('[db] Stats store warmup deferred:', err?.message || 'Unknown error');
        return getLocalCopy();
      }
    },

    async close() {
      if (pool && typeof pool.end === 'function') {
        await pool.end();
      }
    }
  };
}

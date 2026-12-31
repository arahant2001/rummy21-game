import pg from 'pg';
import crypto from 'crypto';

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

  const UNKNOWN_GUEST_LABEL = 'Unknown (pre-tracking)';
  const MAX_GUEST_NAME_GROUPS = 200;

  function sanitizeGuestName(name) {
    if (name === null || name === undefined) return null;
    const cleaned = String(name).replace(/\s+/g, ' ').trim().slice(0, 48);
    return cleaned || null;
  }

  function guestNameGroupKey(name) {
    const cleaned = sanitizeGuestName(name);
    return cleaned ? cleaned.toLowerCase() : '';
  }

  const UNKNOWN_SOLO_LABEL = 'Unnamed Solo';

  const liveStats = {
    totalTablesOpened: 0,
    totalTablesStarted: 0,
    totalHandsDealt: 0,
    peakConcurrentTables: 0,
    guests: {
      today: 0,
      lastWeek: 0,
      lastMonth: 0,
      total: 0,
      byName: []
    },
    solo: {
      sessionsToday: 0,
      sessionsWeek: 0,
      sessionsMonth: 0,
      sessionsTotal: 0,
      handsTotal: 0,
      winsTotal: 0,
      byName: []
    }
  };

  const pendingDelta = {
    tablesOpened: 0,
    tablesStarted: 0,
    handsDealt: 0,
    maxConcurrent: 0
  };
  let pendingGuestEvents = []; // { roomId, guestName, ts }
  let lastDbGuestByName = [];
  const memGuestEvents = []; // { ts, roomId, guestName } when DATABASE_URL is unset
  let pendingSoloEvents = []; // { eventType, playerName, playerWon, isRegistered, ts }
  let lastDbSoloByName = [];
  const memSoloEvents = []; // { ts, eventType, playerName, playerWon, isRegistered } when DATABASE_URL is unset

  let schemaInitialized = false;
  let opChain = Promise.resolve();

  function groupGuestEvents(events) {
    const map = new Map();
    for (const ev of events) {
      const ts = Number(ev?.ts) || 0;
      const roomId = ev?.roomId ? String(ev.roomId).slice(0, 64) : null;
      const guestName = sanitizeGuestName(ev?.guestName);
      const key = guestName ? guestName.toLowerCase() : '';
      let entry = map.get(key);
      if (!entry) {
        entry = {
          name: guestName || UNKNOWN_GUEST_LABEL,
          isUnnamed: !guestName,
          joins: 0,
          lastSeenMs: 0,
          lastRoom: null,
          lastRoomMs: 0,
          rooms: new Set()
        };
        map.set(key, entry);
      }
      entry.joins += 1;
      if (guestName && ts >= entry.lastSeenMs) {
        entry.name = guestName;
      }
      if (ts >= entry.lastSeenMs) {
        entry.lastSeenMs = ts;
      }
      if (roomId) {
        entry.rooms.add(roomId);
        if (ts >= entry.lastRoomMs) {
          entry.lastRoom = roomId;
          entry.lastRoomMs = ts;
        }
      }
    }
    return Array.from(map.values())
      .sort((a, b) => (b.joins - a.joins) || (b.lastSeenMs - a.lastSeenMs))
      .slice(0, MAX_GUEST_NAME_GROUPS)
      .map((e) => ({
        name: e.name,
        isUnnamed: e.isUnnamed,
        joins: e.joins,
        roomsCount: e.rooms.size,
        lastRoom: e.lastRoom,
        lastSeen: e.lastSeenMs > 0 ? new Date(e.lastSeenMs).toISOString() : null
      }));
  }

  function mergePendingIntoByName(baseByName, pendingEvents) {
    if (!Array.isArray(pendingEvents) || pendingEvents.length === 0) {
      return (baseByName || []).map((x) => ({ ...x }));
    }
    const map = new Map();
    for (const row of baseByName || []) {
      const key = row.isUnnamed ? '' : guestNameGroupKey(row.name);
      map.set(key, {
        name: row.name,
        isUnnamed: Boolean(row.isUnnamed),
        joins: Math.max(0, Number(row.joins) || 0),
        roomsCount: Math.max(0, Number(row.roomsCount) || 0),
        lastRoom: row.lastRoom || null,
        lastSeenMs: row.lastSeen ? (Date.parse(row.lastSeen) || 0) : 0,
        pendingRooms: new Set()
      });
    }
    for (const ev of pendingEvents) {
      const guestName = sanitizeGuestName(ev?.guestName);
      const key = guestName ? guestName.toLowerCase() : '';
      const ts = Number(ev?.ts) || Date.now();
      const roomId = ev?.roomId ? String(ev.roomId).slice(0, 64) : null;
      let entry = map.get(key);
      if (!entry) {
        entry = {
          name: guestName || UNKNOWN_GUEST_LABEL,
          isUnnamed: !guestName,
          joins: 0,
          roomsCount: 0,
          lastRoom: null,
          lastSeenMs: 0,
          pendingRooms: new Set()
        };
        map.set(key, entry);
      }
      entry.joins += 1;
      if (guestName && ts >= entry.lastSeenMs) {
        entry.name = guestName;
      }
      if (ts >= entry.lastSeenMs) {
        entry.lastSeenMs = ts;
      }
      if (roomId) {
        if (roomId !== entry.lastRoom && !entry.pendingRooms.has(roomId)) {
          entry.roomsCount += 1;
        }
        entry.pendingRooms.add(roomId);
        entry.lastRoom = roomId;
      }
    }
    return Array.from(map.values())
      .sort((a, b) => (b.joins - a.joins) || (b.lastSeenMs - a.lastSeenMs))
      .slice(0, MAX_GUEST_NAME_GROUPS)
      .map((e) => ({
        name: e.name,
        isUnnamed: e.isUnnamed,
        joins: e.joins,
        roomsCount: e.roomsCount,
        lastRoom: e.lastRoom,
        lastSeen: e.lastSeenMs > 0 ? new Date(e.lastSeenMs).toISOString() : null
      }));
  }

  function recomputeMemGuestStats() {
    const now = Date.now();
    const d = new Date(now);
    const startOfUtcDay = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const weekCutoff = now - 7 * 24 * 60 * 60 * 1000;
    const monthCutoff = now - 30 * 24 * 60 * 60 * 1000;
    let today = 0;
    let lastWeek = 0;
    let lastMonth = 0;
    for (const ev of memGuestEvents) {
      const ts = Number(ev?.ts) || 0;
      if (ts >= startOfUtcDay) today += 1;
      if (ts >= weekCutoff) lastWeek += 1;
      if (ts >= monthCutoff) lastMonth += 1;
    }
    liveStats.guests = {
      today,
      lastWeek,
      lastMonth,
      total: memGuestEvents.length,
      byName: groupGuestEvents(memGuestEvents)
    };
  }

  function groupSoloEvents(events) {
    const map = new Map();
    for (const ev of events) {
      const ts = Number(ev?.ts) || 0;
      const evType = ev?.eventType === 'hand_end' ? 'hand_end' : 'session_start';
      const playerName = sanitizeGuestName(ev?.playerName);
      const key = playerName ? playerName.toLowerCase() : '';
      let entry = map.get(key);
      if (!entry) {
        entry = {
          name: playerName || UNKNOWN_SOLO_LABEL,
          isRegistered: Boolean(ev?.isRegistered),
          sessions: 0,
          hands: 0,
          wins: 0,
          lastSeenMs: 0
        };
        map.set(key, entry);
      }
      if (evType === 'session_start') entry.sessions += 1;
      else {
        entry.hands += 1;
        if (ev?.playerWon) entry.wins += 1;
      }
      if (ev?.isRegistered) entry.isRegistered = true;
      if (playerName && ts >= entry.lastSeenMs) entry.name = playerName;
      if (ts >= entry.lastSeenMs) entry.lastSeenMs = ts;
    }
    return Array.from(map.values())
      .sort((a, b) => (b.sessions - a.sessions) || (b.hands - a.hands) || (b.lastSeenMs - a.lastSeenMs))
      .slice(0, MAX_GUEST_NAME_GROUPS)
      .map((e) => ({
        name: e.name,
        isRegistered: e.isRegistered,
        sessions: e.sessions,
        hands: e.hands,
        wins: e.wins,
        lastSeen: e.lastSeenMs > 0 ? new Date(e.lastSeenMs).toISOString() : null
      }));
  }

  function mergePendingSoloIntoByName(baseByName, pendingEvents) {
    if (!Array.isArray(pendingEvents) || pendingEvents.length === 0) {
      return (baseByName || []).map((x) => ({ ...x }));
    }
    const map = new Map();
    for (const row of baseByName || []) {
      const key = row.name === UNKNOWN_SOLO_LABEL ? '' : guestNameGroupKey(row.name);
      map.set(key, {
        name: row.name,
        isRegistered: Boolean(row.isRegistered),
        sessions: Math.max(0, Number(row.sessions) || 0),
        hands: Math.max(0, Number(row.hands) || 0),
        wins: Math.max(0, Number(row.wins) || 0),
        lastSeenMs: row.lastSeen ? (Date.parse(row.lastSeen) || 0) : 0
      });
    }
    for (const ev of pendingEvents) {
      const evType = ev?.eventType === 'hand_end' ? 'hand_end' : 'session_start';
      const playerName = sanitizeGuestName(ev?.playerName);
      const key = playerName ? playerName.toLowerCase() : '';
      const ts = Number(ev?.ts) || Date.now();
      let entry = map.get(key);
      if (!entry) {
        entry = {
          name: playerName || UNKNOWN_SOLO_LABEL,
          isRegistered: Boolean(ev?.isRegistered),
          sessions: 0,
          hands: 0,
          wins: 0,
          lastSeenMs: 0
        };
        map.set(key, entry);
      }
      if (evType === 'session_start') entry.sessions += 1;
      else {
        entry.hands += 1;
        if (ev?.playerWon) entry.wins += 1;
      }
      if (ev?.isRegistered) entry.isRegistered = true;
      if (playerName && ts >= entry.lastSeenMs) entry.name = playerName;
      if (ts >= entry.lastSeenMs) entry.lastSeenMs = ts;
    }
    return Array.from(map.values())
      .sort((a, b) => (b.sessions - a.sessions) || (b.hands - a.hands) || (b.lastSeenMs - a.lastSeenMs))
      .slice(0, MAX_GUEST_NAME_GROUPS)
      .map((e) => ({
        name: e.name,
        isRegistered: e.isRegistered,
        sessions: e.sessions,
        hands: e.hands,
        wins: e.wins,
        lastSeen: e.lastSeenMs > 0 ? new Date(e.lastSeenMs).toISOString() : null
      }));
  }

  function recomputeMemSoloStats() {
    const now = Date.now();
    const d = new Date(now);
    const startOfUtcDay = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const weekCutoff = now - 7 * 24 * 60 * 60 * 1000;
    const monthCutoff = now - 30 * 24 * 60 * 60 * 1000;
    let sessionsToday = 0;
    let sessionsWeek = 0;
    let sessionsMonth = 0;
    let sessionsTotal = 0;
    let handsTotal = 0;
    let winsTotal = 0;
    for (const ev of memSoloEvents) {
      const ts = Number(ev?.ts) || 0;
      if (ev?.eventType === 'hand_end') {
        handsTotal += 1;
        if (ev?.playerWon) winsTotal += 1;
      } else {
        sessionsTotal += 1;
        if (ts >= startOfUtcDay) sessionsToday += 1;
        if (ts >= weekCutoff) sessionsWeek += 1;
        if (ts >= monthCutoff) sessionsMonth += 1;
      }
    }
    liveStats.solo = {
      sessionsToday,
      sessionsWeek,
      sessionsMonth,
      sessionsTotal,
      handsTotal,
      winsTotal,
      byName: groupSoloEvents(memSoloEvents)
    };
  }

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

  function applyGuestRowWithPending(row, groupedRows = null) {
    const q = pendingGuestEvents.length;
    if (Array.isArray(groupedRows)) {
      lastDbGuestByName = groupedRows.map((r) => ({
        name: r.name || UNKNOWN_GUEST_LABEL,
        isUnnamed: r.name_key === '',
        joins: Math.max(0, Number(r.joins) || 0),
        roomsCount: Math.max(0, Number(r.rooms_count) || 0),
        lastRoom: r.last_room || null,
        lastSeen: r.last_seen ? new Date(r.last_seen).toISOString() : null
      }));
    }
    liveStats.guests = {
      today: Math.max(0, Number(row?.guests_today) || 0) + q,
      lastWeek: Math.max(0, Number(row?.guests_week) || 0) + q,
      lastMonth: Math.max(0, Number(row?.guests_month) || 0) + q,
      total: Math.max(0, Number(row?.guests_total) || 0) + q,
      byName: mergePendingIntoByName(lastDbGuestByName, pendingGuestEvents)
    };
  }

  function applySoloRowWithPending(row, groupedRows = null) {
    let pSessions = 0;
    let pHands = 0;
    let pWins = 0;
    for (const ev of pendingSoloEvents) {
      if (ev?.eventType === 'hand_end') {
        pHands += 1;
        if (ev?.playerWon) pWins += 1;
      } else {
        pSessions += 1;
      }
    }
    if (Array.isArray(groupedRows)) {
      lastDbSoloByName = groupedRows.map((r) => ({
        name: r.name || UNKNOWN_SOLO_LABEL,
        isRegistered: Boolean(r.is_registered),
        sessions: Math.max(0, Number(r.sessions) || 0),
        hands: Math.max(0, Number(r.hands) || 0),
        wins: Math.max(0, Number(r.wins) || 0),
        lastSeen: r.last_seen ? new Date(r.last_seen).toISOString() : null
      }));
    }
    liveStats.solo = {
      sessionsToday: Math.max(0, Number(row?.sessions_today) || 0) + pSessions,
      sessionsWeek: Math.max(0, Number(row?.sessions_week) || 0) + pSessions,
      sessionsMonth: Math.max(0, Number(row?.sessions_month) || 0) + pSessions,
      sessionsTotal: Math.max(0, Number(row?.sessions_total) || 0) + pSessions,
      handsTotal: Math.max(0, Number(row?.hands_total) || 0) + pHands,
      winsTotal: Math.max(0, Number(row?.wins_total) || 0) + pWins,
      byName: mergePendingSoloIntoByName(lastDbSoloByName, pendingSoloEvents)
    };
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
    await executor.query(`
      CREATE TABLE IF NOT EXISTS rummy_guest_events (
        id SERIAL PRIMARY KEY,
        room_id TEXT,
        guest_name TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await executor.query(`
      ALTER TABLE rummy_guest_events ADD COLUMN IF NOT EXISTS guest_name TEXT
    `);
    await executor.query(`
      CREATE INDEX IF NOT EXISTS idx_rummy_guest_events_created ON rummy_guest_events(created_at DESC)
    `);
    await executor.query(`
      CREATE TABLE IF NOT EXISTS rummy_solo_events (
        id SERIAL PRIMARY KEY,
        event_type TEXT NOT NULL,
        player_name TEXT,
        player_won BOOLEAN,
        is_registered BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await executor.query(`
      CREATE INDEX IF NOT EXISTS idx_rummy_solo_events_created ON rummy_solo_events(created_at DESC)
    `);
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

      if (pendingGuestEvents.length > 0) {
        const guestBatch = pendingGuestEvents.slice();
        pendingGuestEvents = [];
        try {
          await pool.query(
            `INSERT INTO rummy_guest_events (room_id, guest_name)
             SELECT r, n FROM UNNEST($1::text[], $2::text[]) AS t(r, n)`,
            [
              guestBatch.map((ev) => ev.roomId),
              guestBatch.map((ev) => ev.guestName)
            ]
          );
        } catch (err) {
          pendingGuestEvents = [...guestBatch, ...pendingGuestEvents];
          throw err;
        }
      }

      if (readIfClean || pendingGuestEvents.length === 0) {
        const [gRes, groupedRes] = await Promise.all([
          pool.query(
            `SELECT
               COUNT(*) FILTER (WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::int AS guests_today,
               COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int AS guests_week,
               COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')::int AS guests_month,
               COUNT(*)::int AS guests_total
             FROM rummy_guest_events`
          ),
          pool.query(
            `SELECT
               CASE WHEN NULLIF(TRIM(guest_name), '') IS NULL THEN '' ELSE LOWER(TRIM(guest_name)) END AS name_key,
               COALESCE(
                 (ARRAY_AGG(NULLIF(TRIM(guest_name), '') ORDER BY created_at DESC)
                   FILTER (WHERE NULLIF(TRIM(guest_name), '') IS NOT NULL))[1],
                 $1
               ) AS name,
               COUNT(*)::int AS joins,
               MAX(created_at) AS last_seen,
               (ARRAY_AGG(room_id ORDER BY created_at DESC) FILTER (WHERE room_id IS NOT NULL))[1] AS last_room,
               COUNT(DISTINCT room_id) FILTER (WHERE room_id IS NOT NULL)::int AS rooms_count
             FROM rummy_guest_events
             GROUP BY name_key
             ORDER BY joins DESC, last_seen DESC
             LIMIT $2`,
            [UNKNOWN_GUEST_LABEL, MAX_GUEST_NAME_GROUPS]
          )
        ]);
        if (gRes?.rows?.[0]) {
          applyGuestRowWithPending(gRes.rows[0], groupedRes?.rows || []);
        }
      }

      if (pendingSoloEvents.length > 0) {
        const soloBatch = pendingSoloEvents.slice();
        pendingSoloEvents = [];
        try {
          await pool.query(
            `INSERT INTO rummy_solo_events (event_type, player_name, player_won, is_registered)
             SELECT e, n, w, r FROM UNNEST($1::text[], $2::text[], $3::boolean[], $4::boolean[]) AS t(e, n, w, r)`,
            [
              soloBatch.map((ev) => ev.eventType),
              soloBatch.map((ev) => ev.playerName),
              soloBatch.map((ev) => ev.playerWon),
              soloBatch.map((ev) => Boolean(ev.isRegistered))
            ]
          );
        } catch (err) {
          pendingSoloEvents = [...soloBatch, ...pendingSoloEvents];
          throw err;
        }
      }

      if (readIfClean || pendingSoloEvents.length === 0) {
        const [sRes, sGroupedRes] = await Promise.all([
          pool.query(
            `SELECT
               COUNT(*) FILTER (WHERE event_type = 'session_start' AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::int AS sessions_today,
               COUNT(*) FILTER (WHERE event_type = 'session_start' AND created_at >= NOW() - INTERVAL '7 days')::int AS sessions_week,
               COUNT(*) FILTER (WHERE event_type = 'session_start' AND created_at >= NOW() - INTERVAL '30 days')::int AS sessions_month,
               COUNT(*) FILTER (WHERE event_type = 'session_start')::int AS sessions_total,
               COUNT(*) FILTER (WHERE event_type = 'hand_end')::int AS hands_total,
               COUNT(*) FILTER (WHERE event_type = 'hand_end' AND player_won = TRUE)::int AS wins_total
             FROM rummy_solo_events`
          ),
          pool.query(
            `SELECT
               CASE WHEN NULLIF(TRIM(player_name), '') IS NULL THEN '' ELSE LOWER(TRIM(player_name)) END AS name_key,
               COALESCE(
                 (ARRAY_AGG(NULLIF(TRIM(player_name), '') ORDER BY created_at DESC)
                   FILTER (WHERE NULLIF(TRIM(player_name), '') IS NOT NULL))[1],
                 $1
               ) AS name,
               BOOL_OR(is_registered) AS is_registered,
               COUNT(*) FILTER (WHERE event_type = 'session_start')::int AS sessions,
               COUNT(*) FILTER (WHERE event_type = 'hand_end')::int AS hands,
               COUNT(*) FILTER (WHERE event_type = 'hand_end' AND player_won = TRUE)::int AS wins,
               MAX(created_at) AS last_seen
             FROM rummy_solo_events
             GROUP BY name_key
             ORDER BY sessions DESC, hands DESC, last_seen DESC
             LIMIT $2`,
            [UNKNOWN_SOLO_LABEL, MAX_GUEST_NAME_GROUPS]
          )
        ]);
        if (sRes?.rows?.[0]) {
          applySoloRowWithPending(sRes.rows[0], sGroupedRes?.rows || []);
        }
      }

      return getLocalCopy();
    });
  }

  function getLocalCopy() {
    if (!pool) {
      recomputeMemGuestStats();
      recomputeMemSoloStats();
    }
    return {
      totalTablesOpened: liveStats.totalTablesOpened,
      totalTablesStarted: liveStats.totalTablesStarted,
      totalHandsDealt: liveStats.totalHandsDealt,
      peakConcurrentTables: liveStats.peakConcurrentTables,
      guests: {
        ...liveStats.guests,
        byName: (liveStats.guests.byName || []).map((x) => ({ ...x }))
      },
      solo: {
        ...liveStats.solo,
        byName: (liveStats.solo.byName || []).map((x) => ({ ...x }))
      }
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

    recordGuestJoin({ roomId = null, guestName = null } = {}) {
      const cleanRoomId = roomId ? String(roomId).slice(0, 64) : null;
      const cleanGuestName = sanitizeGuestName(guestName);
      const ts = Date.now();
      if (!pool) {
        memGuestEvents.push({ ts, roomId: cleanRoomId, guestName: cleanGuestName });
        recomputeMemGuestStats();
        return;
      }
      liveStats.guests.today += 1;
      liveStats.guests.lastWeek += 1;
      liveStats.guests.lastMonth += 1;
      liveStats.guests.total += 1;
      pendingGuestEvents.push({ roomId: cleanRoomId, guestName: cleanGuestName, ts });
      liveStats.guests.byName = mergePendingIntoByName(lastDbGuestByName, pendingGuestEvents);

      syncWithDb({ readIfClean: false }).catch((err) => {
        console.error('[db] Failed to persist guest join event:', err?.message || 'Unknown error');
      });
    },

    recordSoloEvent({ eventType = 'session_start', playerName = null, playerWon = null, isRegistered = false } = {}) {
      const cleanType = eventType === 'hand_end' ? 'hand_end' : 'session_start';
      const cleanPlayerName = sanitizeGuestName(playerName);
      const cleanWon = cleanType === 'hand_end' ? Boolean(playerWon) : null;
      const cleanReg = Boolean(isRegistered);
      const ts = Date.now();
      if (!pool) {
        memSoloEvents.push({
          ts,
          eventType: cleanType,
          playerName: cleanPlayerName,
          playerWon: cleanWon,
          isRegistered: cleanReg
        });
        recomputeMemSoloStats();
        return;
      }
      if (cleanType === 'hand_end') {
        liveStats.solo.handsTotal += 1;
        if (cleanWon) liveStats.solo.winsTotal += 1;
      } else {
        liveStats.solo.sessionsToday += 1;
        liveStats.solo.sessionsWeek += 1;
        liveStats.solo.sessionsMonth += 1;
        liveStats.solo.sessionsTotal += 1;
      }
      pendingSoloEvents.push({
        eventType: cleanType,
        playerName: cleanPlayerName,
        playerWon: cleanWon,
        isRegistered: cleanReg,
        ts
      });
      liveStats.solo.byName = mergePendingSoloIntoByName(lastDbSoloByName, pendingSoloEvents);

      syncWithDb({ readIfClean: false }).catch((err) => {
        console.error('[db] Failed to persist solo stat event:', err?.message || 'Unknown error');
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

export const STARTING_CHIPS = 5000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

function isValidEmailFormat(email) {
  return typeof email === 'string' && email.length >= 3 && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function sanitizeDisplayName(raw, fallbackEmail = '') {
  const cleaned = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 32);
  if (cleaned) return cleaned;
  if (fallbackEmail && fallbackEmail.includes('@')) {
    return fallbackEmail.split('@')[0].slice(0, 32) || 'Player';
  }
  return 'Player';
}

function hashTokenSha256(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function hashPasswordScrypt(password, salt) {
  return crypto.scryptSync(String(password), String(salt), 64).toString('hex');
}

function verifyPasswordScrypt(password, salt, expectedHashHex) {
  if (!password || !salt || !expectedHashHex) return false;
  try {
    const derived = crypto.scryptSync(String(password), String(salt), 64);
    const stored = Buffer.from(String(expectedHashHex), 'hex');
    return derived.length === stored.length && crypto.timingSafeEqual(derived, stored);
  } catch (_) {
    return false;
  }
}

function toPublicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name ?? row.displayName,
    authProvider: row.auth_provider ?? row.authProvider ?? 'email',
    chips: Math.max(0, Number(row.chips ?? STARTING_CHIPS) || 0),
    sessionsPlayed: Math.max(0, Number(row.sessions_played ?? row.sessionsPlayed ?? 0) || 0),
    handsPlayed: Math.max(0, Number(row.hands_played ?? row.handsPlayed ?? 0) || 0),
    handsWon: Math.max(0, Number(row.hands_won ?? row.handsWon ?? 0) || 0),
    createdAt: row.created_at ?? row.createdAt ?? null,
    firstPlayedAt: row.first_played_at ?? row.firstPlayedAt ?? null,
    lastPlayedAt: row.last_played_at ?? row.lastPlayedAt ?? null
  };
}

export function createAuthAndChipsStore({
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
    pool.on('error', (err) => {
      console.error('[auth-db] Idle Postgres client error:', err?.message || 'Unknown error');
    });
  }

  let schemaInitialized = false;
  let schemaPromise = null;

  // In-memory fallback when DATABASE_URL is not configured
  const memUsers = new Map(); // id -> row
  const memSessions = new Map(); // tokenHash -> { userId, expiresAt }
  const memLedger = []; // { id, userId, roomId, handNumber, delta, balanceAfter, reason, createdAt }
  const memPausedTournaments = new Map(); // roomId -> paused row
  let memLedgerSeq = 1;

  async function runSchemaSql(executor) {
    await executor.query(`
      CREATE TABLE IF NOT EXISTS rummy_users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        display_name TEXT NOT NULL,
        auth_provider TEXT NOT NULL DEFAULT 'email',
        google_sub TEXT UNIQUE,
        password_salt TEXT,
        password_hash TEXT,
        chips INTEGER NOT NULL DEFAULT 5000,
        sessions_played INTEGER NOT NULL DEFAULT 0,
        hands_played INTEGER NOT NULL DEFAULT 0,
        hands_won INTEGER NOT NULL DEFAULT 0,
        first_played_at TIMESTAMPTZ,
        last_played_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await executor.query(`
      ALTER TABLE rummy_users
        ADD COLUMN IF NOT EXISTS sessions_played INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS first_played_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS last_played_at TIMESTAMPTZ
    `);
    await executor.query(`
      CREATE TABLE IF NOT EXISTS rummy_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES rummy_users(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await executor.query(`
      CREATE INDEX IF NOT EXISTS idx_rummy_sessions_user ON rummy_sessions(user_id)
    `);
    await executor.query(`
      CREATE TABLE IF NOT EXISTS rummy_chip_ledger (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES rummy_users(id) ON DELETE CASCADE,
        room_id TEXT,
        hand_number INTEGER,
        delta INTEGER NOT NULL,
        balance_after INTEGER NOT NULL,
        reason TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await executor.query(`
      CREATE INDEX IF NOT EXISTS idx_rummy_chip_ledger_user_created ON rummy_chip_ledger(user_id, id DESC)
    `);
    await executor.query(`
      CREATE TABLE IF NOT EXISTS rummy_paused_tournaments (
        room_id TEXT PRIMARY KEY,
        host_user_id TEXT,
        host_name TEXT,
        is_chips_table BOOLEAN NOT NULL DEFAULT FALSE,
        tournament_pot INTEGER NOT NULL DEFAULT 0,
        hand_number INTEGER NOT NULL DEFAULT 0,
        player_user_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
        state_json JSONB NOT NULL,
        paused_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL
      )
    `);
    await executor.query(`
      CREATE INDEX IF NOT EXISTS idx_rummy_paused_tournaments_expires
      ON rummy_paused_tournaments(expires_at)
    `);
    await executor.query(`
      CREATE INDEX IF NOT EXISTS idx_rummy_paused_tournaments_player_uids
      ON rummy_paused_tournaments USING GIN (player_user_ids)
    `);
    // Backfill historical play timestamps and distinct room session counts from chip ledger once
    await executor.query(`
      UPDATE rummy_users u
      SET
        sessions_played = CASE
          WHEN u.sessions_played = 0 THEN GREATEST(u.sessions_played, agg.ledger_sessions)
          ELSE u.sessions_played
        END,
        first_played_at = COALESCE(u.first_played_at, agg.first_play),
        last_played_at = COALESCE(u.last_played_at, agg.last_play)
      FROM (
        SELECT
          user_id,
          COUNT(DISTINCT NULLIF(room_id, ''))::int AS ledger_sessions,
          MIN(created_at) AS first_play,
          MAX(created_at) AS last_play
        FROM rummy_chip_ledger
        WHERE room_id IS NOT NULL AND room_id <> ''
        GROUP BY user_id
      ) agg
      WHERE u.id = agg.user_id
        AND (u.sessions_played = 0 OR u.first_played_at IS NULL OR u.last_played_at IS NULL)
    `);
    await executor.query(`
      UPDATE rummy_users
      SET
        sessions_played = GREATEST(sessions_played, 1),
        first_played_at = COALESCE(first_played_at, created_at),
        last_played_at = COALESCE(last_played_at, updated_at, created_at)
      WHERE hands_played > 0
        AND (sessions_played = 0 OR first_played_at IS NULL OR last_played_at IS NULL)
    `);
  }

  async function ensureSchema() {
    if (!pool || schemaInitialized) return;
    if (schemaPromise) return schemaPromise;
    schemaPromise = (async () => {
      if (directConfig) {
        const directClient = new Client(directConfig);
        try {
          await directClient.connect();
          await runSchemaSql(directClient);
          schemaInitialized = true;
          return;
        } catch (err) {
          console.warn('[auth-db] Direct schema init failed, retrying via pool:', err?.message || 'Unknown error');
        } finally {
          await directClient.end().catch(() => {});
        }
      }
      await runSchemaSql(pool);
      schemaInitialized = true;
    })().finally(() => {
      if (!schemaInitialized) schemaPromise = null;
    });
    return schemaPromise;
  }

  async function registerEmailUser({ email, password, displayName }) {
    const cleanEmail = normalizeEmail(email);
    if (!isValidEmailFormat(cleanEmail)) {
      const err = new Error('Please enter a valid email address.');
      err.code = 'INVALID_EMAIL';
      throw err;
    }
    const rawPassword = typeof password === 'string' ? password : '';
    if (rawPassword.length < 6 || rawPassword.length > 128) {
      const err = new Error('Password must be between 6 and 128 characters.');
      err.code = 'INVALID_PASSWORD';
      throw err;
    }
    const cleanName = sanitizeDisplayName(displayName, cleanEmail);
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPasswordScrypt(rawPassword, salt);
    const userId = `usr_${crypto.randomUUID()}`;

    if (!pool) {
      for (const u of memUsers.values()) {
        if (u.email === cleanEmail) {
          const err = new Error('An account with this email already exists. Please sign in instead.');
          err.code = 'EMAIL_EXISTS';
          throw err;
        }
      }
      const nowIso = new Date().toISOString();
      const row = {
        id: userId,
        email: cleanEmail,
        display_name: cleanName,
        auth_provider: 'email',
        google_sub: null,
        password_salt: salt,
        password_hash: hash,
        chips: STARTING_CHIPS,
        sessions_played: 0,
        hands_played: 0,
        hands_won: 0,
        first_played_at: null,
        last_played_at: null,
        created_at: nowIso,
        updated_at: nowIso
      };
      memUsers.set(userId, row);
      memLedger.push({
        id: memLedgerSeq++,
        userId,
        roomId: null,
        handNumber: null,
        delta: STARTING_CHIPS,
        balanceAfter: STARTING_CHIPS,
        reason: 'Welcome bonus (5,000 starting Chips)',
        createdAt: new Date().toISOString()
      });
      return toPublicUser(row);
    }

    await ensureSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query('SELECT id FROM rummy_users WHERE email = $1', [cleanEmail]);
      if (existing.rows.length > 0) {
        const err = new Error('An account with this email already exists. Please sign in instead.');
        err.code = 'EMAIL_EXISTS';
        throw err;
      }
      const inserted = await client.query(
        `INSERT INTO rummy_users (id, email, display_name, auth_provider, password_salt, password_hash, chips)
         VALUES ($1, $2, $3, 'email', $4, $5, $6)
         RETURNING id, email, display_name, auth_provider, chips, hands_played, hands_won`,
        [userId, cleanEmail, cleanName, salt, hash, STARTING_CHIPS]
      );
      await client.query(
        `INSERT INTO rummy_chip_ledger (user_id, room_id, hand_number, delta, balance_after, reason)
         VALUES ($1, NULL, NULL, $2, $3, $4)`,
        [userId, STARTING_CHIPS, STARTING_CHIPS, 'Welcome bonus (5,000 starting Chips)']
      );
      await client.query('COMMIT');
      return toPublicUser(inserted.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err?.code === '23505') {
        const dupErr = new Error('An account with this email already exists. Please sign in instead.');
        dupErr.code = 'EMAIL_EXISTS';
        throw dupErr;
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async function loginEmailUser({ email, password }) {
    const cleanEmail = normalizeEmail(email);
    if (!isValidEmailFormat(cleanEmail) || typeof password !== 'string' || password.length === 0 || password.length > 128) {
      const err = new Error('Invalid email or password.');
      err.code = 'INVALID_CREDENTIALS';
      throw err;
    }

    let row = null;
    if (!pool) {
      for (const u of memUsers.values()) {
        if (u.email === cleanEmail) {
          row = u;
          break;
        }
      }
    } else {
      await ensureSchema();
      const res = await pool.query(
        `SELECT id, email, display_name, auth_provider, password_salt, password_hash, chips, hands_played, hands_won
         FROM rummy_users
         WHERE email = $1`,
        [cleanEmail]
      );
      row = res.rows[0] || null;
    }

    if (!row) {
      const err = new Error('Invalid email or password.');
      err.code = 'INVALID_CREDENTIALS';
      throw err;
    }
    if (!row.password_hash || !row.password_salt) {
      const err = new Error('This email uses Google Sign-In. Please click "Continue with Google".');
      err.code = 'GOOGLE_ONLY_ACCOUNT';
      throw err;
    }
    if (!verifyPasswordScrypt(password, row.password_salt, row.password_hash)) {
      const err = new Error('Invalid email or password.');
      err.code = 'INVALID_CREDENTIALS';
      throw err;
    }
    return toPublicUser(row);
  }

  async function upsertGoogleUser({ googleSub, email, displayName }) {
    const cleanSub = String(googleSub || '').trim();
    const cleanEmail = normalizeEmail(email);
    if (!cleanSub || !isValidEmailFormat(cleanEmail)) {
      const err = new Error('Invalid Google account profile.');
      err.code = 'INVALID_GOOGLE_PROFILE';
      throw err;
    }
    const cleanName = sanitizeDisplayName(displayName, cleanEmail);

    if (!pool) {
      let existing = null;
      for (const u of memUsers.values()) {
        if (u.google_sub === cleanSub || u.email === cleanEmail) {
          existing = u;
          break;
        }
      }
      if (existing) {
        existing.google_sub = cleanSub;
        existing.email = cleanEmail;
        existing.auth_provider = existing.password_hash ? 'both' : 'google';
        return toPublicUser(existing);
      }
      const userId = `usr_${crypto.randomUUID()}`;
      const nowIso = new Date().toISOString();
      const row = {
        id: userId,
        email: cleanEmail,
        display_name: cleanName,
        auth_provider: 'google',
        google_sub: cleanSub,
        password_salt: null,
        password_hash: null,
        chips: STARTING_CHIPS,
        sessions_played: 0,
        hands_played: 0,
        hands_won: 0,
        first_played_at: null,
        last_played_at: null,
        created_at: nowIso,
        updated_at: nowIso
      };
      memUsers.set(userId, row);
      memLedger.push({
        id: memLedgerSeq++,
        userId,
        roomId: null,
        handNumber: null,
        delta: STARTING_CHIPS,
        balanceAfter: STARTING_CHIPS,
        reason: 'Welcome bonus (5,000 starting Chips)',
        createdAt: new Date().toISOString()
      });
      return toPublicUser(row);
    }

    await ensureSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const bySub = await client.query(
        `SELECT id, email, display_name, auth_provider, password_hash, chips, hands_played, hands_won
         FROM rummy_users WHERE google_sub = $1`,
        [cleanSub]
      );
      let existing = bySub.rows[0] || null;
      if (!existing) {
        const byEmail = await client.query(
          `SELECT id, email, display_name, auth_provider, password_hash, chips, hands_played, hands_won
           FROM rummy_users WHERE email = $1`,
          [cleanEmail]
        );
        existing = byEmail.rows[0] || null;
      }

      if (existing) {
        const nextProvider = existing.password_hash ? 'both' : 'google';
        const updated = await client.query(
          `UPDATE rummy_users
           SET google_sub = $1, email = $2, auth_provider = $3, updated_at = NOW()
           WHERE id = $4
           RETURNING id, email, display_name, auth_provider, chips, hands_played, hands_won`,
          [cleanSub, cleanEmail, nextProvider, existing.id]
        );
        await client.query('COMMIT');
        return toPublicUser(updated.rows[0]);
      }

      const userId = `usr_${crypto.randomUUID()}`;
      const inserted = await client.query(
        `INSERT INTO rummy_users (id, email, display_name, auth_provider, google_sub, chips)
         VALUES ($1, $2, $3, 'google', $4, $5)
         RETURNING id, email, display_name, auth_provider, chips, hands_played, hands_won`,
        [userId, cleanEmail, cleanName, cleanSub, STARTING_CHIPS]
      );
      await client.query(
        `INSERT INTO rummy_chip_ledger (user_id, room_id, hand_number, delta, balance_after, reason)
         VALUES ($1, NULL, NULL, $2, $3, $4)`,
        [userId, STARTING_CHIPS, STARTING_CHIPS, 'Welcome bonus (5,000 starting Chips)']
      );
      await client.query('COMMIT');
      return toPublicUser(inserted.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function upsertFirebaseEmailUser({ firebaseUid, email, emailVerified = false, displayName }) {
    const cleanUid = String(firebaseUid || '').trim();
    const cleanEmail = normalizeEmail(email);
    if (!cleanUid || cleanUid.length > 128 || !isValidEmailFormat(cleanEmail)) {
      const err = new Error('Invalid email account profile.');
      err.code = 'INVALID_FIREBASE_PROFILE';
      throw err;
    }
    const cleanName = sanitizeDisplayName(displayName, cleanEmail);

    if (!pool) {
      let existing = null;
      for (const u of memUsers.values()) {
        if (u.google_sub === cleanUid) {
          existing = u;
          break;
        }
      }
      if (existing) {
        existing.email = cleanEmail;
        return toPublicUser(existing);
      }
      for (const u of memUsers.values()) {
        if (u.email === cleanEmail) {
          existing = u;
          break;
        }
      }
      if (existing) {
        if (!emailVerified) {
          const err = new Error('An account already exists for this email. Please verify your email address from your inbox first, or use your original sign-in method.');
          err.code = 'EMAIL_NOT_VERIFIED';
          throw err;
        }
        existing.google_sub = cleanUid;
        existing.auth_provider = (existing.auth_provider === 'google' || existing.auth_provider === 'both' || existing.password_hash) ? 'both' : 'email';
        return toPublicUser(existing);
      }
      const userId = `usr_${crypto.randomUUID()}`;
      const nowIso = new Date().toISOString();
      const row = {
        id: userId,
        email: cleanEmail,
        display_name: cleanName,
        auth_provider: 'email',
        google_sub: cleanUid,
        password_salt: null,
        password_hash: null,
        chips: STARTING_CHIPS,
        sessions_played: 0,
        hands_played: 0,
        hands_won: 0,
        first_played_at: null,
        last_played_at: null,
        created_at: nowIso,
        updated_at: nowIso
      };
      memUsers.set(userId, row);
      memLedger.push({
        id: memLedgerSeq++,
        userId,
        roomId: null,
        handNumber: null,
        delta: STARTING_CHIPS,
        balanceAfter: STARTING_CHIPS,
        reason: 'Welcome bonus (5,000 starting Chips)',
        createdAt: new Date().toISOString()
      });
      return toPublicUser(row);
    }

    await ensureSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const byUid = await client.query(
        `SELECT id, email, display_name, auth_provider, password_hash, chips, hands_played, hands_won
         FROM rummy_users WHERE google_sub = $1`,
        [cleanUid]
      );
      if (byUid.rows[0]) {
        const existing = byUid.rows[0];
        if (existing.email !== cleanEmail) {
          const updated = await client.query(
            `UPDATE rummy_users SET email = $1, updated_at = NOW() WHERE id = $2
             RETURNING id, email, display_name, auth_provider, chips, hands_played, hands_won`,
            [cleanEmail, existing.id]
          );
          await client.query('COMMIT');
          return toPublicUser(updated.rows[0]);
        }
        await client.query('COMMIT');
        return toPublicUser(existing);
      }

      const byEmail = await client.query(
        `SELECT id, email, display_name, auth_provider, password_hash, chips, hands_played, hands_won
         FROM rummy_users WHERE email = $1`,
        [cleanEmail]
      );
      if (byEmail.rows[0]) {
        if (!emailVerified) {
          await client.query('ROLLBACK');
          const err = new Error('An account already exists for this email. Please verify your email address from your inbox first, or use your original sign-in method.');
          err.code = 'EMAIL_NOT_VERIFIED';
          throw err;
        }
        const existing = byEmail.rows[0];
        const nextProvider = (existing.auth_provider === 'google' || existing.auth_provider === 'both' || existing.password_hash) ? 'both' : 'email';
        const updated = await client.query(
          `UPDATE rummy_users
           SET google_sub = $1, auth_provider = $2, updated_at = NOW()
           WHERE id = $3
           RETURNING id, email, display_name, auth_provider, chips, hands_played, hands_won`,
          [cleanUid, nextProvider, existing.id]
        );
        await client.query('COMMIT');
        return toPublicUser(updated.rows[0]);
      }

      const userId = `usr_${crypto.randomUUID()}`;
      const inserted = await client.query(
        `INSERT INTO rummy_users (id, email, display_name, auth_provider, google_sub, chips)
         VALUES ($1, $2, $3, 'email', $4, $5)
         RETURNING id, email, display_name, auth_provider, chips, hands_played, hands_won`,
        [userId, cleanEmail, cleanName, cleanUid, STARTING_CHIPS]
      );
      await client.query(
        `INSERT INTO rummy_chip_ledger (user_id, room_id, hand_number, delta, balance_after, reason)
         VALUES ($1, NULL, NULL, $2, $3, $4)`,
        [userId, STARTING_CHIPS, STARTING_CHIPS, 'Welcome bonus (5,000 starting Chips)']
      );
      await client.query('COMMIT');
      return toPublicUser(inserted.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashTokenSha256(token);
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

    if (!pool) {
      const now = Date.now();
      for (const [k, v] of memSessions.entries()) {
        if (!v || v.expiresAt <= now) memSessions.delete(k);
      }
      memSessions.set(tokenHash, { userId, expiresAt: expiresAt.getTime() });
      return { token, expiresAt: expiresAt.toISOString() };
    }

    await ensureSchema();
    await pool.query('DELETE FROM rummy_sessions WHERE expires_at <= NOW()');
    await pool.query(
      `INSERT INTO rummy_sessions (token_hash, user_id, expires_at)
       VALUES ($1, $2, $3)`,
      [tokenHash, userId, expiresAt]
    );
    return { token, expiresAt: expiresAt.toISOString() };
  }

  async function getUserBySessionToken(token) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) {
      return null;
    }
    const tokenHash = hashTokenSha256(token);

    if (!pool) {
      const sess = memSessions.get(tokenHash);
      if (!sess || sess.expiresAt <= Date.now()) {
        if (sess) memSessions.delete(tokenHash);
        return null;
      }
      return toPublicUser(memUsers.get(sess.userId));
    }

    await ensureSchema();
    const res = await pool.query(
      `SELECT u.id, u.email, u.display_name, u.auth_provider, u.chips, u.hands_played, u.hands_won
       FROM rummy_sessions s
       JOIN rummy_users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
      [tokenHash]
    );
    return res.rows[0] ? toPublicUser(res.rows[0]) : null;
  }

  async function deleteSession(token) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) return;
    const tokenHash = hashTokenSha256(token);
    if (!pool) {
      memSessions.delete(tokenHash);
      return;
    }
    await ensureSchema();
    await pool.query('DELETE FROM rummy_sessions WHERE token_hash = $1', [tokenHash]);
  }

  async function getUserById(userId) {
    if (!userId) return null;
    if (!pool) return toPublicUser(memUsers.get(userId));
    await ensureSchema();
    const res = await pool.query(
      `SELECT id, email, display_name, auth_provider, chips, hands_played, hands_won
       FROM rummy_users WHERE id = $1`,
      [userId]
    );
    return res.rows[0] ? toPublicUser(res.rows[0]) : null;
  }

  async function updateDisplayName(userId, displayName) {
    const cleanName = sanitizeDisplayName(displayName);
    if (!userId) return null;
    if (!pool) {
      const row = memUsers.get(userId);
      if (!row) return null;
      row.display_name = cleanName;
      return toPublicUser(row);
    }
    await ensureSchema();
    const res = await pool.query(
      `UPDATE rummy_users
       SET display_name = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id, email, display_name, auth_provider, chips, hands_played, hands_won`,
      [cleanName, userId]
    );
    return res.rows[0] ? toPublicUser(res.rows[0]) : null;
  }

  async function getChipHistory(userId, limit = 25) {
    const clampedLimit = Math.max(1, Math.min(100, Math.round(Number(limit) || 25)));
    if (!userId) return [];
    if (!pool) {
      return memLedger
        .filter(e => e.userId === userId)
        .slice(-clampedLimit)
        .reverse();
    }
    await ensureSchema();
    const res = await pool.query(
      `SELECT id, room_id, hand_number, delta, balance_after, reason, created_at
       FROM rummy_chip_ledger
       WHERE user_id = $1
       ORDER BY id DESC
       LIMIT $2`,
      [userId, clampedLimit]
    );
    return res.rows.map(r => ({
      id: r.id,
      roomId: r.room_id,
      handNumber: r.hand_number,
      delta: r.delta,
      balanceAfter: r.balance_after,
      reason: r.reason,
      createdAt: r.created_at
    }));
  }

  async function settleChipsHand({ roomId, handNumber, winnerUserId, deductions = [], participantUserIds = [] }) {
    const balancesByUserId = {};
    const deltasByUserId = {};
    const actualPaidByUserId = {};
    const allIds = Array.from(new Set([
      ...(winnerUserId ? [winnerUserId] : []),
      ...deductions.map(d => d.userId).filter(Boolean),
      ...participantUserIds.filter(Boolean)
    ]));
    if (allIds.length === 0) {
      return { balancesByUserId, deltasByUserId, actualPaidByUserId };
    }

    if (!pool) {
      let totalCollected = 0;
      const nowIso = new Date().toISOString();
      for (const uid of allIds) {
        const u = memUsers.get(uid);
        if (u) {
          if (participantUserIds.includes(uid)) {
            u.hands_played = (u.hands_played || 0) + 1;
            if (!u.first_played_at) u.first_played_at = nowIso;
            u.last_played_at = nowIso;
          }
          if (uid === winnerUserId) u.hands_won = (u.hands_won || 0) + 1;
          u.updated_at = nowIso;
          deltasByUserId[uid] = 0;
          balancesByUserId[uid] = u.chips;
        }
      }
      for (const d of deductions) {
        const u = memUsers.get(d.userId);
        if (!u || d.userId === winnerUserId) continue;
        const owed = Math.max(0, Math.round(Number(d.owedChips) || 0));
        const paid = Math.min(u.chips, owed);
        u.chips -= paid;
        totalCollected += paid;
        actualPaidByUserId[d.userId] = paid;
        deltasByUserId[d.userId] = (deltasByUserId[d.userId] || 0) - paid;
        balancesByUserId[d.userId] = u.chips;
        if (paid > 0) {
          memLedger.push({
            id: memLedgerSeq++,
            userId: d.userId,
            roomId,
            handNumber,
            delta: -paid,
            balanceAfter: u.chips,
            reason: d.reason || `Table ${roomId} Hand #${handNumber}`,
            createdAt: new Date().toISOString()
          });
        }
      }
      if (winnerUserId && memUsers.has(winnerUserId)) {
        const w = memUsers.get(winnerUserId);
        w.chips += totalCollected;
        deltasByUserId[winnerUserId] = totalCollected;
        balancesByUserId[winnerUserId] = w.chips;
        if (totalCollected > 0) {
          memLedger.push({
            id: memLedgerSeq++,
            userId: winnerUserId,
            roomId,
            handNumber,
            delta: totalCollected,
            balanceAfter: w.chips,
            reason: `Won Table ${roomId} Hand #${handNumber}`,
            createdAt: new Date().toISOString()
          });
        }
      }
      return { balancesByUserId, deltasByUserId, actualPaidByUserId };
    }

    await ensureSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query(
        `SELECT id, chips, hands_played, hands_won
         FROM rummy_users
         WHERE id = ANY($1::text[])
         ORDER BY id
         FOR UPDATE`,
        [allIds]
      );
      const userMap = new Map(locked.rows.map(r => [r.id, { ...r }]));
      for (const uid of allIds) {
        if (userMap.has(uid)) {
          deltasByUserId[uid] = 0;
          balancesByUserId[uid] = Math.max(0, Number(userMap.get(uid).chips) || 0);
        }
      }

      let totalCollected = 0;
      for (const d of deductions) {
        const u = userMap.get(d.userId);
        if (!u || d.userId === winnerUserId) continue;
        const owed = Math.max(0, Math.round(Number(d.owedChips) || 0));
        const curChips = Math.max(0, Number(u.chips) || 0);
        const paid = Math.min(curChips, owed);
        u.chips = curChips - paid;
        totalCollected += paid;
        actualPaidByUserId[d.userId] = paid;
        deltasByUserId[d.userId] = (deltasByUserId[d.userId] || 0) - paid;
        balancesByUserId[d.userId] = u.chips;
        if (paid > 0) {
          await client.query(
            `INSERT INTO rummy_chip_ledger (user_id, room_id, hand_number, delta, balance_after, reason)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [d.userId, roomId, handNumber, -paid, u.chips, d.reason || `Table ${roomId} Hand #${handNumber}`]
          );
        }
      }

      if (winnerUserId && userMap.has(winnerUserId)) {
        const w = userMap.get(winnerUserId);
        w.chips = Math.max(0, Number(w.chips) || 0) + totalCollected;
        deltasByUserId[winnerUserId] = totalCollected;
        balancesByUserId[winnerUserId] = w.chips;
        if (totalCollected > 0) {
          await client.query(
            `INSERT INTO rummy_chip_ledger (user_id, room_id, hand_number, delta, balance_after, reason)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [winnerUserId, roomId, handNumber, totalCollected, w.chips, `Won Table ${roomId} Hand #${handNumber}`]
          );
        }
      }

      for (const [uid, u] of userMap.entries()) {
        const playedInc = participantUserIds.includes(uid) ? 1 : 0;
        const wonInc = uid === winnerUserId ? 1 : 0;
        await client.query(
          `UPDATE rummy_users
           SET chips = $1,
               hands_played = hands_played + $2,
               hands_won = hands_won + $3,
               first_played_at = CASE WHEN $5::boolean THEN COALESCE(first_played_at, NOW()) ELSE first_played_at END,
               last_played_at = CASE WHEN $5::boolean THEN NOW() ELSE last_played_at END,
               updated_at = NOW()
           WHERE id = $4`,
          [u.chips, playedInc, wonInc, uid, playedInc > 0 || wonInc > 0]
        );
      }

      await client.query('COMMIT');
      return { balancesByUserId, deltasByUserId, actualPaidByUserId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function collectTournamentPot({ roomId, buyInChips, userIds = [] }) {
    const buyIn = Math.max(1, Math.floor(Number(buyInChips) || 0));
    const uniqueIds = Array.from(new Set((userIds || []).filter(Boolean)));
    const balancesByUserId = {};
    const deltasByUserId = {};
    if (uniqueIds.length === 0) {
      return { potAmount: 0, buyInChips: buyIn, balancesByUserId, deltasByUserId };
    }

    if (!pool) {
      const shortIds = [];
      for (const uid of uniqueIds) {
        const u = memUsers.get(uid);
        if (!u || (Number(u.chips) || 0) < buyIn) {
          shortIds.push(u ? u.display_name : uid);
        }
      }
      if (shortIds.length > 0) {
        const err = new Error(`Insufficient Chips for ${buyIn}-Chip tournament buy-in: ${shortIds.join(', ')}`);
        err.code = 'INSUFFICIENT_POT_BUYIN';
        err.shortNames = shortIds;
        throw err;
      }
      let potAmount = 0;
      const nowIso = new Date().toISOString();
      for (const uid of uniqueIds) {
        const u = memUsers.get(uid);
        u.chips = Math.max(0, (Number(u.chips) || 0) - buyIn);
        if (!u.first_played_at) u.first_played_at = nowIso;
        u.last_played_at = nowIso;
        u.updated_at = nowIso;
        potAmount += buyIn;
        balancesByUserId[uid] = u.chips;
        deltasByUserId[uid] = -buyIn;
        memLedger.push({
          id: memLedgerSeq++,
          userId: uid,
          roomId,
          handNumber: null,
          delta: -buyIn,
          balanceAfter: u.chips,
          reason: `Tournament Pot buy-in (Table ${roomId})`,
          createdAt: nowIso
        });
      }
      return { potAmount, buyInChips: buyIn, balancesByUserId, deltasByUserId };
    }

    await ensureSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query(
        `SELECT id, display_name, chips
         FROM rummy_users
         WHERE id = ANY($1::text[])
         ORDER BY id
         FOR UPDATE`,
        [uniqueIds]
      );
      const userMap = new Map(locked.rows.map(r => [r.id, { ...r }]));
      const shortNames = [];
      for (const uid of uniqueIds) {
        const u = userMap.get(uid);
        if (!u || Math.max(0, Number(u.chips) || 0) < buyIn) {
          shortNames.push(u ? u.display_name : uid);
        }
      }
      if (shortNames.length > 0) {
        const err = new Error(`Insufficient Chips for ${buyIn}-Chip tournament buy-in: ${shortNames.join(', ')}`);
        err.code = 'INSUFFICIENT_POT_BUYIN';
        err.shortNames = shortNames;
        throw err;
      }

      let potAmount = 0;
      for (const uid of uniqueIds) {
        const u = userMap.get(uid);
        const curChips = Math.max(0, Number(u.chips) || 0);
        const nextChips = curChips - buyIn;
        u.chips = nextChips;
        potAmount += buyIn;
        balancesByUserId[uid] = nextChips;
        deltasByUserId[uid] = -buyIn;
        await client.query(
          `UPDATE rummy_users
           SET chips = $1,
               first_played_at = COALESCE(first_played_at, NOW()),
               last_played_at = NOW(),
               updated_at = NOW()
           WHERE id = $2`,
          [nextChips, uid]
        );
        await client.query(
          `INSERT INTO rummy_chip_ledger (user_id, room_id, hand_number, delta, balance_after, reason)
           VALUES ($1, $2, NULL, $3, $4, $5)`,
          [uid, roomId, -buyIn, nextChips, `Tournament Pot buy-in (Table ${roomId})`]
        );
      }

      await client.query('COMMIT');
      return { potAmount, buyInChips: buyIn, balancesByUserId, deltasByUserId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function awardTournamentPot({ roomId, winnerUserId, potAmount, handNumber = null }) {
    const amt = Math.max(0, Math.floor(Number(potAmount) || 0));
    const balancesByUserId = {};
    if (!winnerUserId || amt <= 0) {
      return { awardedAmount: 0, balancesByUserId };
    }

    if (!pool) {
      const w = memUsers.get(winnerUserId);
      if (!w) return { awardedAmount: 0, balancesByUserId };
      w.chips = Math.max(0, (Number(w.chips) || 0) + amt);
      balancesByUserId[winnerUserId] = w.chips;
      memLedger.push({
        id: memLedgerSeq++,
        userId: winnerUserId,
        roomId,
        handNumber,
        delta: amt,
        balanceAfter: w.chips,
        reason: `Won Tournament Pot (Table ${roomId})`,
        createdAt: new Date().toISOString()
      });
      return { awardedAmount: amt, balancesByUserId };
    }

    await ensureSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query(
        `SELECT id, chips FROM rummy_users WHERE id = $1 FOR UPDATE`,
        [winnerUserId]
      );
      if (locked.rows.length === 0) {
        await client.query('ROLLBACK');
        return { awardedAmount: 0, balancesByUserId };
      }
      const nextChips = Math.max(0, Number(locked.rows[0].chips) || 0) + amt;
      await client.query(
        `UPDATE rummy_users SET chips = $1, updated_at = NOW() WHERE id = $2`,
        [nextChips, winnerUserId]
      );
      await client.query(
        `INSERT INTO rummy_chip_ledger (user_id, room_id, hand_number, delta, balance_after, reason)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [winnerUserId, roomId, handNumber, amt, nextChips, `Won Tournament Pot (Table ${roomId})`]
      );
      balancesByUserId[winnerUserId] = nextChips;
      await client.query('COMMIT');
      return { awardedAmount: amt, balancesByUserId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function refundTournamentPot({ roomId, contributions = [], reason = null }) {
    const valid = (contributions || [])
      .map(c => ({ userId: c?.userId, amount: Math.max(0, Math.floor(Number(c?.amount) || 0)) }))
      .filter(c => c.userId && c.amount > 0);
    const balancesByUserId = {};
    if (valid.length === 0) {
      return { refundedTotal: 0, balancesByUserId };
    }

    if (!pool) {
      let refundedTotal = 0;
      for (const c of valid) {
        const u = memUsers.get(c.userId);
        if (!u) continue;
        u.chips = Math.max(0, (Number(u.chips) || 0) + c.amount);
        refundedTotal += c.amount;
        balancesByUserId[c.userId] = u.chips;
        memLedger.push({
          id: memLedgerSeq++,
          userId: c.userId,
          roomId,
          handNumber: null,
          delta: c.amount,
          balanceAfter: u.chips,
          reason: reason || `Tournament Pot refund (Table ${roomId})`,
          createdAt: new Date().toISOString()
        });
      }
      return { refundedTotal, balancesByUserId };
    }

    await ensureSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ids = Array.from(new Set(valid.map(c => c.userId)));
      const locked = await client.query(
        `SELECT id, chips FROM rummy_users WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
        [ids]
      );
      const userMap = new Map(locked.rows.map(r => [r.id, { ...r }]));
      let refundedTotal = 0;
      for (const c of valid) {
        const u = userMap.get(c.userId);
        if (!u) continue;
        const nextChips = Math.max(0, Number(u.chips) || 0) + c.amount;
        u.chips = nextChips;
        refundedTotal += c.amount;
        balancesByUserId[c.userId] = nextChips;
        await client.query(
          `UPDATE rummy_users SET chips = $1, updated_at = NOW() WHERE id = $2`,
          [nextChips, c.userId]
        );
        await client.query(
          `INSERT INTO rummy_chip_ledger (user_id, room_id, hand_number, delta, balance_after, reason)
           VALUES ($1, $2, NULL, $3, $4, $5)`,
          [c.userId, roomId, c.amount, nextChips, reason || `Tournament Pot refund (Table ${roomId})`]
        );
      }
      await client.query('COMMIT');
      return { refundedTotal, balancesByUserId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function recordUsersActivity({
    incrementSessionForUserIds = [],
    participantUserIds = [],
    winnerUserId = null,
    touchLastPlayedUserIds = []
  } = {}) {
    const sessionSet = new Set((incrementSessionForUserIds || []).filter(Boolean));
    const handSet = new Set((participantUserIds || []).filter(Boolean));
    const touchSet = new Set((touchLastPlayedUserIds || []).filter(Boolean));
    const allIds = Array.from(new Set([
      ...sessionSet,
      ...handSet,
      ...touchSet,
      ...(winnerUserId ? [winnerUserId] : [])
    ]));
    if (allIds.length === 0) return;

    if (!pool) {
      const nowIso = new Date().toISOString();
      for (const uid of allIds) {
        const u = memUsers.get(uid);
        if (!u) continue;
        if (sessionSet.has(uid)) u.sessions_played = (u.sessions_played || 0) + 1;
        if (handSet.has(uid)) u.hands_played = (u.hands_played || 0) + 1;
        if (uid === winnerUserId) u.hands_won = (u.hands_won || 0) + 1;
        if (!u.first_played_at) u.first_played_at = nowIso;
        u.last_played_at = nowIso;
        u.updated_at = nowIso;
      }
      return;
    }

    await ensureSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const uid of allIds) {
        const sessInc = sessionSet.has(uid) ? 1 : 0;
        const handInc = handSet.has(uid) ? 1 : 0;
        const winInc = uid === winnerUserId ? 1 : 0;
        await client.query(
          `UPDATE rummy_users
           SET sessions_played = sessions_played + $1,
               hands_played = hands_played + $2,
               hands_won = hands_won + $3,
               first_played_at = COALESCE(first_played_at, NOW()),
               last_played_at = NOW(),
               updated_at = NOW()
           WHERE id = $4`,
          [sessInc, handInc, winInc, uid]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function listAllUsersForDev() {
    if (!pool) {
      const users = Array.from(memUsers.values())
        .map(row => toPublicUser(row))
        .sort((a, b) => {
          const ta = Date.parse(a.lastPlayedAt || a.createdAt || 0) || 0;
          const tb = Date.parse(b.lastPlayedAt || b.createdAt || 0) || 0;
          return tb - ta;
        });
      return users;
    }

    await ensureSchema();
    const res = await pool.query(
      `SELECT id, email, display_name, auth_provider, chips,
              sessions_played, hands_played, hands_won,
              created_at, first_played_at, last_played_at
       FROM rummy_users
       ORDER BY COALESCE(last_played_at, created_at) DESC, created_at DESC`
    );
    return res.rows.map(row => toPublicUser(row));
  }

  function toPausedTournamentRecord(row) {
    if (!row) return null;
    const state = (row.state_json && typeof row.state_json === 'object') ? row.state_json : (row.state || {});
    return {
      roomId: row.room_id ?? row.roomId,
      hostUserId: row.host_user_id ?? row.hostUserId ?? null,
      hostName: row.host_name ?? row.hostName ?? null,
      isChipsTable: Boolean(row.is_chips_table ?? row.isChipsTable),
      tournamentPot: Math.max(0, Math.floor(Number(row.tournament_pot ?? row.tournamentPot) || 0)),
      handNumber: Math.max(0, Math.floor(Number(row.hand_number ?? row.handNumber) || 0)),
      playerUserIds: Array.isArray(row.player_user_ids ?? row.playerUserIds) ? (row.player_user_ids ?? row.playerUserIds) : [],
      state,
      pausedAt: row.paused_at ?? row.pausedAt ?? null,
      expiresAt: row.expires_at ?? row.expiresAt ?? null
    };
  }

  function toPausedTournamentSummary(rec) {
    if (!rec) return null;
    const players = Array.isArray(rec.state?.players) ? rec.state.players : [];
    const activeCount = players.filter(p => p && !p.isEliminated && !p.hasLeft).length;
    return {
      roomId: rec.roomId,
      hostUserId: rec.hostUserId,
      hostName: rec.hostName,
      isChipsTable: rec.isChipsTable,
      isTournament: Boolean(rec.state?.rules?.eliminationEnabled),
      pausedByName: rec.state?.pausedByName || null,
      tournamentPot: rec.tournamentPot,
      tournamentBuyIn: Math.max(0, Math.floor(Number(rec.state?.tournamentBuyIn) || 0)),
      scoreLimit: Math.max(0, Math.floor(Number(rec.state?.rules?.scoreLimit) || 500)),
      handNumber: rec.handNumber,
      playerCount: players.filter(p => p && !p.hasLeft).length,
      activeCount,
      playerNames: players.filter(p => p && !p.hasLeft).map(p => String(p.name || '')).filter(Boolean),
      pausedAt: rec.pausedAt,
      expiresAt: rec.expiresAt
    };
  }

  async function savePausedTournament({
    roomId,
    hostUserId = null,
    hostName = null,
    isChipsTable = false,
    tournamentPot = 0,
    handNumber = 0,
    playerUserIds = [],
    state = {},
    expiresAt
  }) {
    const cleanRoomId = String(roomId || '').trim().toUpperCase().slice(0, 64);
    if (!cleanRoomId) throw new Error('roomId is required.');
    const cleanUserIds = Array.from(new Set((playerUserIds || []).filter(Boolean).map(String)));
    const nowDate = new Date();
    const expDate = expiresAt instanceof Date ? expiresAt : new Date(expiresAt || (Date.now() + 14 * 24 * 60 * 60 * 1000));
    const safePot = Math.max(0, Math.floor(Number(tournamentPot) || 0));
    const safeHand = Math.max(0, Math.floor(Number(handNumber) || 0));
    const safeHostName = hostName ? String(hostName).slice(0, 64) : null;
    const safeHostUid = hostUserId ? String(hostUserId) : null;

    if (!pool) {
      const rec = {
        roomId: cleanRoomId,
        hostUserId: safeHostUid,
        hostName: safeHostName,
        isChipsTable: Boolean(isChipsTable),
        tournamentPot: safePot,
        handNumber: safeHand,
        playerUserIds: cleanUserIds,
        state: JSON.parse(JSON.stringify(state || {})),
        pausedAt: nowDate.toISOString(),
        expiresAt: expDate.toISOString()
      };
      memPausedTournaments.set(cleanRoomId, rec);
      return rec;
    }

    await ensureSchema();
    const res = await pool.query(
      `INSERT INTO rummy_paused_tournaments (
         room_id, host_user_id, host_name, is_chips_table, tournament_pot,
         hand_number, player_user_ids, state_json, paused_at, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::jsonb, NOW(), $9)
       ON CONFLICT (room_id) DO UPDATE SET
         host_user_id = EXCLUDED.host_user_id,
         host_name = EXCLUDED.host_name,
         is_chips_table = EXCLUDED.is_chips_table,
         tournament_pot = EXCLUDED.tournament_pot,
         hand_number = EXCLUDED.hand_number,
         player_user_ids = EXCLUDED.player_user_ids,
         state_json = EXCLUDED.state_json,
         paused_at = NOW(),
         expires_at = EXCLUDED.expires_at
       RETURNING *`,
      [cleanRoomId, safeHostUid, safeHostName, Boolean(isChipsTable), safePot, safeHand, cleanUserIds, JSON.stringify(state || {}), expDate]
    );
    return toPausedTournamentRecord(res.rows[0]);
  }

  async function getPausedTournament(roomId) {
    const cleanRoomId = String(roomId || '').trim().toUpperCase().slice(0, 64);
    if (!cleanRoomId) return null;

    if (!pool) {
      const rec = memPausedTournaments.get(cleanRoomId) || null;
      return rec ? JSON.parse(JSON.stringify(rec)) : null;
    }

    await ensureSchema();
    const res = await pool.query(
      `SELECT * FROM rummy_paused_tournaments WHERE room_id = $1`,
      [cleanRoomId]
    );
    return res.rows[0] ? toPausedTournamentRecord(res.rows[0]) : null;
  }

  async function deletePausedTournament(roomId) {
    const cleanRoomId = String(roomId || '').trim().toUpperCase().slice(0, 64);
    if (!cleanRoomId) return null;

    if (!pool) {
      const existing = memPausedTournaments.get(cleanRoomId) || null;
      memPausedTournaments.delete(cleanRoomId);
      return existing ? JSON.parse(JSON.stringify(existing)) : null;
    }

    await ensureSchema();
    const res = await pool.query(
      `DELETE FROM rummy_paused_tournaments WHERE room_id = $1 RETURNING *`,
      [cleanRoomId]
    );
    return res.rows[0] ? toPausedTournamentRecord(res.rows[0]) : null;
  }

  async function listPausedTournamentsForUser(userId) {
    const cleanUid = String(userId || '').trim();
    if (!cleanUid) return [];
    const nowMs = Date.now();

    if (!pool) {
      const list = [];
      for (const rec of memPausedTournaments.values()) {
        if ((Date.parse(rec.expiresAt) || 0) <= nowMs) continue;
        if (rec.hostUserId === cleanUid || (rec.playerUserIds || []).includes(cleanUid)) {
          list.push(toPausedTournamentSummary(rec));
        }
      }
      return list.sort((a, b) => (Date.parse(b.pausedAt || 0) || 0) - (Date.parse(a.pausedAt || 0) || 0));
    }

    await ensureSchema();
    const res = await pool.query(
      `SELECT *
       FROM rummy_paused_tournaments
       WHERE expires_at > NOW()
         AND (host_user_id = $1 OR $1 = ANY(player_user_ids))
       ORDER BY paused_at DESC
       LIMIT 25`,
      [cleanUid]
    );
    return res.rows.map(r => toPausedTournamentSummary(toPausedTournamentRecord(r)));
  }

  async function popExpiredPausedTournaments() {
    const nowMs = Date.now();
    if (!pool) {
      const expired = [];
      for (const [k, rec] of memPausedTournaments.entries()) {
        if ((Date.parse(rec.expiresAt) || 0) <= nowMs) {
          expired.push(JSON.parse(JSON.stringify(rec)));
          memPausedTournaments.delete(k);
        }
      }
      return expired;
    }

    await ensureSchema();
    const res = await pool.query(
      `DELETE FROM rummy_paused_tournaments
       WHERE expires_at <= NOW()
       RETURNING *`
    );
    return (res.rows || []).map(r => toPausedTournamentRecord(r));
  }

  return {
    isPersisted() {
      return Boolean(pool);
    },
    async warmup() {
      if (!pool) return;
      try {
        await ensureSchema();
      } catch (err) {
        console.error('[auth-db] Schema warmup failed:', err?.message || 'Unknown error');
      }
    },
    registerEmailUser,
    loginEmailUser,
    upsertGoogleUser,
    upsertFirebaseEmailUser,
    createSession,
    getUserBySessionToken,
    deleteSession,
    getUserById,
    updateDisplayName,
    getChipHistory,
    settleChipsHand,
    collectTournamentPot,
    awardTournamentPot,
    refundTournamentPot,
    recordUsersActivity,
    listAllUsersForDev,
    savePausedTournament,
    getPausedTournament,
    deletePausedTournament,
    listPausedTournamentsForUser,
    popExpiredPausedTournaments,
    async close() {
      if (pool && typeof pool.end === 'function') {
        await pool.end();
      }
    }
  };
}

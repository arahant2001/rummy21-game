import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import { createServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { createDeck, resolveJokerRoles, calculateMaal, calculateDeadwood, calculateGroupedDeadwood, getDeadwoodCards, validateShow, countDoubles, countTunellas, isWildCard, autoArrangeHandToGroups, CONFIG, DEFAULT_RULES, RULE_PRESETS, sanitizeRules, MAX_PLAYERS, MIN_NON_HAND_CARDS, shuffleCards, getMaxPlayersForRules } from './rules.js';
import { createStatsStore } from './db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env.local (created by `neon deploy` / `neon env pull`) and .env without overriding host env vars
for (const envFile of ['.env.local', '.env']) {
  const envPath = path.join(__dirname, envFile);
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, quiet: true });
  }
}

const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ server });

app.use(express.json({ limit: '16kb' }));
app.use('/cards', express.static(path.join(__dirname, 'public', 'cards'), {
  maxAge: '365d',
  immutable: true
}));
app.use(express.static(path.join(__dirname, 'public')));

// Render health check / quick deployment sanity check
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, service: 'rummy21-game', rooms: rooms.size });
});

const rooms = new Map();
const SERVER_STARTED_AT = Date.now();
const statsStore = createStatsStore();
const ROOM_INACTIVITY_TIMEOUT_MS = Math.max(
  1000,
  parseInt(process.env.ROOM_INACTIVITY_TIMEOUT_MS || String(60 * 60 * 1000), 10) || (60 * 60 * 1000)
);

// --- Developer Rooms Backdoor Auth & Inspector ---
const DEV_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const DEV_LOGIN_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const DEV_LOGIN_MAX_ATTEMPTS = 12;
const devSessions = new Map(); // token -> { expiresAt }
const devLoginAttempts = new Map(); // ip -> { count, resetAt }
let claimedDevAuth = null; // { salt, hash } when DEV_ADMIN_PASSCODE is unset

function getConfiguredDevPasscode() {
  const raw = process.env.DEV_ADMIN_PASSCODE;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

function verifyDevPasscode(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 256) return false;
  const envPass = getConfiguredDevPasscode();
  if (envPass) {
    // Configured env passcode always overrides any claimed fallback hash
    return crypto.timingSafeEqual(sha256Buffer(candidate), sha256Buffer(envPass));
  }
  if (!claimedDevAuth) return false;
  const derived = crypto.scryptSync(candidate, claimedDevAuth.salt, 64);
  const stored = Buffer.from(claimedDevAuth.hash, 'hex');
  return derived.length === stored.length && crypto.timingSafeEqual(derived, stored);
}

function createDevSessionToken() {
  const now = Date.now();
  // Prune expired sessions opportunistically
  for (const [tok, meta] of devSessions.entries()) {
    if (!meta || meta.expiresAt <= now) devSessions.delete(tok);
  }
  const token = crypto.randomBytes(32).toString('hex');
  devSessions.set(token, { expiresAt: now + DEV_SESSION_TTL_MS });
  return token;
}

function extractBearerToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return null;
  const match = auth.match(/^Bearer\s+([a-f0-9]{64})$/i);
  return match ? match[1] : null;
}

function isDevRequestAuthenticated(req) {
  const token = extractBearerToken(req);
  if (token) {
    const sess = devSessions.get(token);
    if (sess && sess.expiresAt > Date.now()) {
      return true;
    }
    if (sess) devSessions.delete(token);
  }
  const headerPass = req.headers['x-dev-passcode'];
  if (typeof headerPass === 'string' && headerPass.length > 0) {
    const rl = checkDevLoginRateLimit(req);
    if (rl.allowed && verifyDevPasscode(headerPass)) {
      return true;
    }
  }
  return false;
}

function checkDevLoginRateLimit(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const now = Date.now();
  if (devLoginAttempts.size > 500) {
    for (const [k, v] of devLoginAttempts.entries()) {
      if (!v || v.resetAt <= now) devLoginAttempts.delete(k);
    }
  }
  const rec = devLoginAttempts.get(ip);
  if (!rec || rec.resetAt <= now) {
    devLoginAttempts.set(ip, { count: 1, resetAt: now + DEV_LOGIN_WINDOW_MS });
    return { allowed: true };
  }
  if (rec.count >= DEV_LOGIN_MAX_ATTEMPTS) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) };
  }
  rec.count += 1;
  return { allowed: true };
}

function formatDurationCompact(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function buildTableConfigSummary(rules) {
  const r = sanitizeRules(rules || DEFAULT_RULES);
  const preset = r.presetName || 'Custom';
  const modeStr = r.eliminationEnabled ? `Tournament (${r.scoreLimit} cap)` : preset;
  const extras = [];
  if (r.allowDoublesShow) extras.push(`Doubles ${r.dealtDoublesForShow}/${r.drawnDoublesForShow}`);
  if (r.allow3TunellasShow) extras.push('3-Tunellas');
  if (r.count3CardPureAsDeadwood) extras.push('3-Pure DW');
  const extrasText = extras.length > 0 ? ` • ${extras.join(', ')}` : '';
  return `${modeStr} • ${r.cardsPerPlayer} cards • ${r.decks} decks (${r.poochiesPerDeck} Poochie/deck) • ${r.minPureSequences} Pure min • Max DW ${r.maxDeadwood} • Drops ${r.firstDrop}/${r.middleDrop}/${r.forfeitPenalty}${extrasText}`;
}

async function buildDevRoomsSnapshot() {
  const now = Date.now();
  const persistedStats = await statsStore.getSnapshot();
  const list = [];
  for (const room of rooms.values()) {
    const r = sanitizeRules(room.rules || DEFAULT_RULES);
    const createdAt = room.createdAt || room.lastActivityAt || now;
    const startedAt = room.startedAt || null;
    const handStartedAt = room.handStartedAt || null;
    const lastActivityAt = room.lastActivityAt || createdAt;
    const playingMs = startedAt ? Math.max(0, now - startedAt) : 0;
    const handElapsedMs = handStartedAt ? Math.max(0, now - handStartedAt) : 0;
    const roomAgeMs = Math.max(0, now - createdAt);
    const idleMs = Math.max(0, now - lastActivityAt);
    const turnPlayer = Array.isArray(room.players) ? room.players[room.turnIndex] : null;

    const players = (room.players || []).map(p => ({
      name: p.name,
      connected: Boolean(p.ws && p.ws.readyState === WebSocket.OPEN),
      isCreator: Boolean(room.creatorId && p.id === room.creatorId),
      hasDropped: Boolean(p.hasDropped),
      hasForfeited: Boolean(p.hasForfeited),
      isEliminated: Boolean(p.isEliminated),
      cardCount: Array.isArray(p.hand) ? p.hand.length : 0
    }));

    list.push({
      id: room.id,
      status: room.status,
      hasStarted: Boolean(room.hasStarted),
      handNumber: room.handNumber || 1,
      creatorName: room.creatorName || players[0]?.name || null,
      turnPlayerName: turnPlayer ? turnPlayer.name : null,
      turnStage: room.turnStage || 'WAITING',
      deckCount: Array.isArray(room.deck) ? room.deck.length : 0,
      playerCount: players.length,
      connectedCount: players.filter(p => p.connected).length,
      maxPlayers: getMaxPlayersForRules(r),
      players,
      configSummary: buildTableConfigSummary(r),
      config: {
        presetName: r.presetName,
        eliminationEnabled: r.eliminationEnabled,
        scoreLimit: r.scoreLimit,
        cardsPerPlayer: r.cardsPerPlayer,
        decks: r.decks,
        poochiesPerDeck: r.poochiesPerDeck,
        minPureSequences: r.minPureSequences,
        maxDeadwood: r.maxDeadwood,
        firstDrop: r.firstDrop,
        middleDrop: r.middleDrop,
        forfeitPenalty: r.forfeitPenalty,
        groupingTimeSec: r.groupingTimeSec,
        allowDoublesShow: r.allowDoublesShow,
        dealtDoublesForShow: r.dealtDoublesForShow,
        drawnDoublesForShow: r.drawnDoublesForShow,
        allow3TunellasShow: r.allow3TunellasShow,
        count3CardPureAsDeadwood: r.count3CardPureAsDeadwood,
        blockDiscardedJokerPickup: r.blockDiscardedJokerPickup,
        honors: {
          marriagePts: r.marriagePts,
          tiplu1: r.tiplu1,
          tiplu2: r.tiplu2,
          poochie1: r.poochie1,
          poochie2: r.poochie2,
          poochie3: r.poochie3,
          papluTaplu1: r.papluTaplu1,
          papluTaplu2: r.papluTaplu2,
          papluTaplu3: r.papluTaplu3
        }
      },
      createdAt,
      startedAt,
      handStartedAt,
      lastActivityAt,
      playingMs,
      playingFormatted: startedAt ? formatDurationCompact(playingMs) : 'Not started',
      handElapsedMs,
      handElapsedFormatted: handStartedAt ? formatDurationCompact(handElapsedMs) : '—',
      roomAgeMs,
      roomAgeFormatted: formatDurationCompact(roomAgeMs),
      idleMs,
      idleFormatted: formatDurationCompact(idleMs)
    });
  }

  // Sort active playing/grouping rooms first, then by longest playing time / newest creation
  const statusRank = { PLAYING: 0, GROUPING: 1, ROUND_OVER: 2, LOBBY: 3 };
  list.sort((a, b) => {
    const rDiff = (statusRank[a.status] ?? 9) - (statusRank[b.status] ?? 9);
    if (rDiff !== 0) return rDiff;
    if (b.playingMs !== a.playingMs) return b.playingMs - a.playingMs;
    return b.createdAt - a.createdAt;
  });

  return {
    serverTime: now,
    serverUptimeMs: Math.max(0, now - SERVER_STARTED_AT),
    serverUptimeFormatted: formatDurationCompact(now - SERVER_STARTED_AT),
    totals: {
      rooms: list.length,
      playingRooms: list.filter(r => r.status === 'PLAYING' || r.status === 'GROUPING').length,
      lobbyRooms: list.filter(r => r.status === 'LOBBY').length,
      playersSeated: list.reduce((sum, r) => sum + r.playerCount, 0),
      playersConnected: list.reduce((sum, r) => sum + r.connectedCount, 0),
      totalTablesOpened: persistedStats.totalTablesOpened,
      totalTablesStarted: persistedStats.totalTablesStarted,
      totalHandsDealt: persistedStats.totalHandsDealt,
      peakConcurrentTables: persistedStats.peakConcurrentTables
    },
    rooms: list
  };
}

app.get('/dev', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'dev.html'));
});

app.get('/api/dev/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const envConfigured = Boolean(getConfiguredDevPasscode());
  res.json({
    envConfigured,
    needsSetup: !envConfigured && !claimedDevAuth,
    authenticated: isDevRequestAuthenticated(req)
  });
});

app.post('/api/dev/setup', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (getConfiguredDevPasscode()) {
    return res.status(403).json({ error: 'Developer passcode is already configured via environment variable.' });
  }
  if (claimedDevAuth) {
    return res.status(409).json({ error: 'Developer passcode has already been claimed. Please sign in.' });
  }
  const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
  if (passcode.length < 8 || passcode.length > 128) {
    return res.status(400).json({ error: 'Passcode must be between 8 and 128 characters.' });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(passcode, salt, 64).toString('hex');
  claimedDevAuth = { salt, hash };
  const token = createDevSessionToken();
  return res.status(201).json({ ok: true, token });
});

app.post('/api/dev/login', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rl = checkDevLoginRateLimit(req);
  if (!rl.allowed) {
    return res.status(429).json({ error: `Too many attempts. Try again in ${rl.retryAfterSec}s.` });
  }
  if (!getConfiguredDevPasscode() && !claimedDevAuth) {
    return res.status(409).json({ error: 'Developer passcode not initialized yet. Complete first-run setup.' });
  }
  const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
  if (!verifyDevPasscode(passcode)) {
    return res.status(401).json({ error: 'Invalid developer passcode.' });
  }
  const token = createDevSessionToken();
  return res.json({ ok: true, token });
});

app.post('/api/dev/logout', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = extractBearerToken(req);
  if (token) devSessions.delete(token);
  res.json({ ok: true });
});

app.get('/api/dev/rooms', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!isDevRequestAuthenticated(req)) {
    return res.status(401).json({ error: 'Unauthorized. Sign in with your developer passcode.' });
  }
  try {
    return res.json(await buildDevRoomsSnapshot());
  } catch (err) {
    console.error('Failed to build dev rooms snapshot:', err?.message || 'Unknown error');
    return res.status(500).json({ error: 'Failed to load rooms snapshot.' });
  }
});

function clearRoomTimers(room) {
  if (!room) return;
  if (room.groupingTimer) {
    clearTimeout(room.groupingTimer);
    room.groupingTimer = null;
  }
  if (room.cleanupTimer) {
    clearTimeout(room.cleanupTimer);
    room.cleanupTimer = null;
  }
  if (room.inactivityTimer) {
    clearTimeout(room.inactivityTimer);
    room.inactivityTimer = null;
  }
}

function touchRoomActivity(room) {
  if (!room) return;
  room.lastActivityAt = Date.now();
  if (room.inactivityTimer) {
    clearTimeout(room.inactivityTimer);
    room.inactivityTimer = null;
  }
  room.inactivityTimer = setTimeout(() => {
    if (!rooms.has(room.id) || rooms.get(room.id) !== room) return;
    (room.players || []).forEach(p => {
      if (p.ws && p.ws.readyState === WebSocket.OPEN) {
        try {
          p.ws.send(JSON.stringify({
            type: 'ROOM_CLOSED',
            reason: 'inactivity_timeout',
            message: `Table "${room.id}" was closed after 1 hour of inactivity.`
          }));
        } catch (_) {}
      }
    });
    clearRoomTimers(room);
    rooms.delete(room.id);
  }, ROOM_INACTIVITY_TIMEOUT_MS);
}

function recycleDiscardIntoStock(room) {
  if (!room || !Array.isArray(room.discardPile) || room.discardPile.length <= 1) {
    return 0;
  }
  const top = room.discardPile.pop();
  const recycled = room.discardPile.map(card => {
    const clean = { ...card };
    delete clean.isInitialOpenCard;
    delete clean.discardedBy;
    delete clean.isDiscardedJoker;
    delete clean.isJoker;
    return clean;
  });
  shuffleCards(recycled);
  room.deck = recycled;
  room.discardPile = top ? [top] : [];
  return recycled.length;
}

function ensurePlayerHand(player, room, targetCount = null) {
  if (!player.hand) player.hand = [];
  const rConfig = room.rules || DEFAULT_RULES;
  const handTarget = targetCount ?? (rConfig.cardsPerPlayer || 21);
  if (!room.deck || !Array.isArray(room.deck)) room.deck = createDeck(rConfig);
  while (player.hand.length < handTarget) {
    if (room.deck.length === 0) {
      recycleDiscardIntoStock(room);
      if (room.deck.length === 0) {
        room.deck = createDeck(rConfig);
      }
    }
    const nextCard = room.deck.pop();
    if (!nextCard) break;
    player.hand.push(nextCard);
  }
  // Clamp invariant: player hand never exceeds handTarget + 1 cards
  if (player.hand.length > handTarget + 1) {
    player.hand = player.hand.slice(0, handTarget + 1);
  }
}

function getSafeRoom(room) {
  const rawTop = room.discardPile[room.discardPile.length - 1] || null;
  const isTopJoker = rawTop && room.cutCard ? isWildCard(rawTop, room.cutCard) : false;
  const rConfig = room.rules || DEFAULT_RULES;
  const topDiscard = rawTop ? {
    ...rawTop,
    isInitialOpenCard: Boolean(rawTop.isInitialOpenCard),
    isDiscardedJoker: Boolean(isTopJoker && !rawTop.isInitialOpenCard && (rConfig.blockDiscardedJokerPickup !== false))
  } : null;

  return {
    id: room.id,
    status: room.status,
    hasStarted: Boolean(room.hasStarted),
    hasPickedUpInHand: Boolean(room.hasPickedUpInHand),
    creatorId: room.creatorId || null,
    creatorName: room.creatorName || null,
    maxPlayers: getMaxPlayersForRules(rConfig),
    rules: rConfig,
    winnerId: room.winnerId || null,
    winnerName: room.winnerName || null,
    tournamentFinished: Boolean(room.tournamentFinished),
    tournamentWinnerId: room.tournamentWinnerId || null,
    tournamentWinnerName: room.tournamentWinnerName || null,
    groupingDeadline: room.groupingDeadline || null,
    turnPlayerId: room.players[room.turnIndex]?.id || null,
    turnPlayerName: room.players[room.turnIndex]?.name || '',
    turnStage: room.turnStage,
    lastMove: room.lastMove || null,
    cutCard: room.cutCard,
    roles: room.cutCard ? resolveJokerRoles(room.cutCard) : null,
    topDiscard,
    // Return all buried discards with metadata so players can inspect full discard history
    discardHistory: room.discardPile.slice(0, Math.max(0, room.discardPile.length - 1)).map(c => ({
      ...c,
      isInitialOpenCard: Boolean(c.isInitialOpenCard),
      isJoker: room.cutCard ? isWildCard(c, room.cutCard) : false
    })),
    deckCount: room.deck.length,

    lastAction: room.lastAction || '',
    handNumber: room.handNumber || 1,
    starterIndex: room.starterIndex || 0,
    dealerId: room.dealerId || (room.players.length > 0 ? room.players[(room.starterIndex - 1 + room.players.length) % room.players.length]?.id : null),
    readyPlayers: room.players.filter(p => p.readyForNextHand).map(p => p.id),
    sessionScores: Object.values(room.sessionScores || {}).filter(sc => {
      if (!sc || !sc.name) return false;
      const isSeated = (room.players || []).some(p => (p.name || '').trim().toLowerCase() === sc.name.trim().toLowerCase());
      return sc.handsPlayed > 0 || isSeated;
    }).map(sc => ({ ...sc, playerId: sc.id })),
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      cardCount: p.hand.length,
      connected: Boolean(p.ws && p.ws.readyState === WebSocket.OPEN),
      hasDropped: Boolean(p.hasDropped),
      hasForfeited: Boolean(p.hasForfeited),
      isEliminated: Boolean(p.isEliminated),
      dropType: p.dropType || (p.hasForfeited ? 'FORFEIT' : p.hasDropped ? (p.turnsTaken === 0 ? 'FIRST_DROP' : 'MIDDLE_DROP') : null),
      dropPenalty: p.dropPenalty || 0,
      turnsTaken: p.turnsTaken || 0,
      isGrouped: Boolean(p.isGrouped),
      readyForNextHand: Boolean(p.readyForNextHand)
    }))
  };
}

function getHonorEligibleHand(player) {
  if (!player) return [];
  const cards = (Array.isArray(player.hand) && player.hand.length > 0)
    ? player.hand
    : (Array.isArray(player._finalHandSnapshot) ? player._finalHandSnapshot : []);
  const finId = player.finalDiscard && player.finalDiscard.id ? player.finalDiscard.id : null;
  return finId ? cards.filter(c => c && c.id !== finId) : cards;
}

function broadcastRoom(room) {
  const safeState = getSafeRoom(room);
  room.players.forEach(p => {
    if (p.ws && p.ws.readyState === WebSocket.OPEN) {
      p.ws.send(JSON.stringify({
        type: 'SYNC',
        room: safeState,
        yourPlayerId: p.id,
        yourHand: p.hand,
        yourMaal: room.cutCard ? calculateMaal(getHonorEligibleHand(p), room.cutCard, room.rules || DEFAULT_RULES) : null
      }));
    }
  });
}

function finalizeRound(userRoom) {
  if (!userRoom || userRoom.status === 'ROUND_OVER') return;
  if (userRoom.groupingTimer) {
    clearTimeout(userRoom.groupingTimer);
    userRoom.groupingTimer = null;
  }
  userRoom.status = 'ROUND_OVER';
  userRoom.turnStage = 'WAITING';

  const rConfig = userRoom.rules || DEFAULT_RULES;
  const winner = userRoom.players.find(p => p.id === userRoom.winnerId) || userRoom.players[0];
  const winnerMaal = calculateMaal(getHonorEligibleHand(winner), userRoom.cutCard, rConfig);

  userRoom.sessionScores = userRoom.sessionScores || {};
  // Paying losers: only active participants in this hand (excluding spectators/rejoiners not dealt in, winner, and Free Scoots)
  const handParticipants = userRoom.players.filter(pl => pl._inCurrentHand === true || (!pl.isEliminated && pl._inCurrentHand !== false));
  const payingLosersCount = handParticipants.filter(pl => pl.id !== winner.id && !pl.isFreeScoot && pl.dropType !== 'FREE_SCOOT').length;

  const results = userRoom.players.map(p => {
    // Ensure player session entry exists keyed by normalized player name
    const scoreKey = (p.name || '').trim().toLowerCase();
    if (!userRoom.sessionScores[scoreKey]) {
      userRoom.sessionScores[scoreKey] = {
        id: p.id,
        name: p.name,
        handsPlayed: 0,
        handsWon: 0,
        points: 0,
        honors: 0,
        maal: 0,
        totalScore: 0,
        isEliminated: Boolean(p.isEliminated),
        eliminatedInHand: null
      };
    }
    const sc = userRoom.sessionScores[scoreKey];
    sc.name = p.name;
    sc.id = p.id;
    p.readyForNextHand = false;

    // Players eliminated earlier or who rejoined mid-hand were not dealt cards and do not owe or play
    if ((p.isEliminated && !p._inCurrentHand) || p._inCurrentHand === false) {
      return {
        name: p.name,
        status: p.isEliminated ? 'ELIMINATED' : 'SITTING_OUT',
        points: 0,
        net: p.isEliminated
          ? `Eliminated earlier (${sc.points} pts > ${rConfig.scoreLimit} limit — spectating)`
          : 'Rejoined mid-hand — joining next hand (0 pts)'
      };
    }

    const alreadySettled = Boolean(p._settledInRound);
    if (!alreadySettled) {
      sc.handsPlayed += 1;
      p._settledInRound = true;
    }

    if (p.id === winner.id) {
      if (!alreadySettled) {
        sc.handsWon += 1;
        const netMaal = payingLosersCount * winnerMaal.total;
        sc.maal += netMaal;
        sc.honors = sc.maal;
        sc.totalScore += netMaal;
      }
      const netMaalDisplay = payingLosersCount * winnerMaal.total;
      return {
        name: p.name,
        status: 'WINNER',
        points: 0,
        maalCollected: netMaalDisplay,
        honorsCollected: netMaalDisplay,
        net: payingLosersCount > 0
          ? `Won + collects ${winnerMaal.total} Honors from each paying loser (+${netMaalDisplay} pts)`
          : `Won (all opponents Free Scooted, 0 Honors collected)`
      };
    }
    if (p.hasDropped) {
      if (p.isFreeScoot || p.dropType === 'FREE_SCOOT') {
        if (!alreadySettled) {
          sc.honors = sc.maal;
        }
        return {
          name: p.name,
          status: 'DROPPED',
          points: 0,
          dropPenalty: 0,
          maalOwed: 0,
          honorsOwed: 0,
          net: 'Free Scoot / Free Game (0 pts & 0 Honors owed)'
        };
      }
      const defaultDropPts = p.dropType === 'MIDDLE_DROP' ? (rConfig.middleDrop ?? 70) : (rConfig.firstDrop ?? 30);
      const drop = p.dropPenalty || (p.hasForfeited ? (rConfig.forfeitPenalty ?? 100) : defaultDropPts);
      const totalPay = drop + winnerMaal.total;
      if (!alreadySettled) {
        sc.points += drop;
        sc.maal -= winnerMaal.total;
        sc.honors = sc.maal;
        sc.totalScore -= totalPay;
      }
      return {
        name: p.name,
        status: p.hasForfeited ? 'FORFEITED' : 'DROPPED',
        points: totalPay,
        dropPenalty: drop,
        maalOwed: winnerMaal.total,
        honorsOwed: winnerMaal.total,
        net: `Pays ${totalPay} pts (${drop} ${p.hasForfeited ? 'forfeit' : 'drop'} + ${winnerMaal.total} winner Honors)`
      };
    }

    // Only auto-arrange on timeout if the player never submitted groups during GROUPING
    if (!p.isGrouped && !p.hasDropped && (!Array.isArray(p.declaredGroups) || p.declaredGroups.length === 0)) {
      p.declaredGroups = autoArrangeHandToGroups(p.hand, userRoom.cutCard, rConfig);
    }

    const deadwood = calculateGroupedDeadwood(p.declaredGroups, p.hand, userRoom.cutCard, rConfig);
    const totalPay = deadwood + winnerMaal.total;
    if (!alreadySettled) {
      sc.points += deadwood;
      sc.maal -= winnerMaal.total;
      sc.honors = sc.maal;
      sc.totalScore -= totalPay;
    }
    return {
      name: p.name,
      status: 'LOST',
      deadwood,
      maalOwed: winnerMaal.total,
      honorsOwed: winnerMaal.total,
      net: `Pays ${totalPay} pts (${deadwood} deadwood + ${winnerMaal.total} winner Honors)`
    };
  });

  // Tournament Elimination Check: cumulative penalty points (excluding Honors) strictly exceeding scoreLimit
  const newlyEliminated = [];
  if (rConfig.eliminationEnabled) {
    userRoom.players.forEach(p => {
      if (p.hasLeft || p.isEliminated) return;
      const scoreKey = (p.name || '').trim().toLowerCase();
      const sc = userRoom.sessionScores[scoreKey];
      if (sc && sc.points > rConfig.scoreLimit) {
        p.isEliminated = true;
        sc.isEliminated = true;
        sc.eliminatedInHand = userRoom.handNumber || 1;
        newlyEliminated.push({ id: p.id, name: p.name, points: sc.points });
      }
    });

    const surviving = userRoom.players.filter(p => !p.hasLeft && !p.isEliminated);
    if (userRoom.players.length >= 2 && surviving.length === 1) {
      const champion = surviving[0];
      userRoom.tournamentFinished = true;
      userRoom.tournamentWinnerId = champion.id;
      userRoom.tournamentWinnerName = champion.name;
      userRoom.lastAction = `🏆 ${champion.name} wins the Tournament as the last player standing!`;
    } else if (newlyEliminated.length > 0) {
      userRoom.lastAction = `💀 Eliminated (> ${rConfig.scoreLimit} pts): ${newlyEliminated.map(e => `${e.name} (${e.points})`).join(', ')}`;
    }
  } else {
    userRoom.tournamentFinished = false;
    userRoom.tournamentWinnerId = null;
    userRoom.tournamentWinnerName = null;
  }

  const revealedHands = handParticipants.map(pl => {
    const handCards = (Array.isArray(pl.hand) && pl.hand.length > 0)
      ? pl.hand
      : (Array.isArray(pl._finalHandSnapshot) ? pl._finalHandSnapshot : []);
    return {
      name: pl.name,
      id: pl.id,
      hasDropped: Boolean(pl.hasDropped),
      hasForfeited: Boolean(pl.hasForfeited),
      isEliminated: Boolean(pl.isEliminated),
      dropType: pl.dropType || null,
      dropPenalty: pl.dropPenalty || 0,
      isFreeScoot: Boolean(pl.isFreeScoot || pl.dropType === 'FREE_SCOOT'),
      isGrouped: Boolean(pl.isGrouped),
      isWinner: pl.id === winner.id,
      hand: handCards,
      finalDiscard: pl.finalDiscard || null,
      groups: pl.declaredGroups || [],
      maal: calculateMaal(getHonorEligibleHand(pl), userRoom.cutCard, rConfig),
      deadwood: (pl.isFreeScoot || pl.dropType === 'FREE_SCOOT') ? 0 : pl.hasDropped ? (pl.dropPenalty || (pl.dropType === 'MIDDLE_DROP' ? rConfig.middleDrop : rConfig.firstDrop)) : (pl.id === winner.id ? 0 : calculateGroupedDeadwood(pl.declaredGroups, handCards, userRoom.cutCard, rConfig)),
      deadwoodCardIds: (pl.isFreeScoot || pl.dropType === 'FREE_SCOOT' || pl.hasDropped || pl.id === winner.id) ? [] : getDeadwoodCards(pl.declaredGroups, handCards, userRoom.cutCard, rConfig).map(c => c.id)
    };
  });

  const resultPayload = {
    type: 'SHOW_RESULT',
    winnerId: winner.id,
    winnerName: winner.name,
    winnerMaal,
    results,
    revealedHands,
    cutCard: userRoom.cutCard,
    rules: rConfig,
    roles: userRoom.cutCard ? resolveJokerRoles(userRoom.cutCard) : null,
    newlyEliminated,
    tournamentFinished: Boolean(userRoom.tournamentFinished),
    tournamentWinnerId: userRoom.tournamentWinnerId || null,
    tournamentWinnerName: userRoom.tournamentWinnerName || null,
    sessionScores: Object.values(userRoom.sessionScores || {}).filter(sc => {
      if (!sc || !sc.name) return false;
      const isSeated = (userRoom.players || []).some(pl => (pl.name || '').trim().toLowerCase() === sc.name.trim().toLowerCase());
      return sc.handsPlayed > 0 || isSeated;
    }).map(sc => ({ ...sc, playerId: sc.id })),
    handNumber: userRoom.handNumber || 1,
    readyPlayers: []
  };
  userRoom.lastRoundResult = resultPayload;

  userRoom.players.forEach(p => {
    if (p.ws && p.ws.readyState === WebSocket.OPEN) {
      p.ws.send(JSON.stringify(resultPayload));
    }
  });

  broadcastRoom(userRoom);
}

function advanceTurn(room) {
  const activePlayers = room.players.filter(p => !p.hasDropped && !p.isEliminated);
  if (activePlayers.length <= 1 && room.players.length > 1) {
    const soleWinner = activePlayers[0] || room.players.find(p => !p.isEliminated) || room.players[0];
    room.winnerId = soleWinner.id;
    room.winnerName = soleWinner.name;
    finalizeRound(room);
    return;
  }

  let attempts = 0;
  do {
    room.turnIndex = (room.turnIndex + 1) % room.players.length;
    attempts++;
  } while ((room.players[room.turnIndex].hasDropped || room.players[room.turnIndex].isEliminated) && attempts < room.players.length);

  room.turnStage = 'DRAW';
}

function reassignCreatorIfNeeded(room) {
  if (!room || !Array.isArray(room.players)) return;
  const activeCreator = room.players.find(p => p.id === room.creatorId && !p.hasLeft);
  if (activeCreator) return;
  const nextCreator = room.players.find(p => !p.hasLeft) || room.players[0] || null;
  room.creatorId = nextCreator ? nextCreator.id : null;
  room.creatorName = nextCreator ? nextCreator.name : null;
}

function dealNextHand(room) {
  if (!room.players.length) return;

  // Prune players who left the session or disconnected
  room.players = room.players.filter(p => !p.hasLeft && p.ws);
  reassignCreatorIfNeeded(room);
  const survivingPlayers = room.players.filter(p => !p.isEliminated);
  if (survivingPlayers.length < 2) {
    room.status = 'LOBBY';
    room.hasStarted = false;
    room.hasPickedUpInHand = false;
    room.turnStage = 'WAITING';
    room.lastAction = 'Waiting for at least 2 active players to start a hand.';
    broadcastRoom(room);
    return;
  }

  const deck = createDeck(room.rules || DEFAULT_RULES);
  statsStore.record({ handsDealt: 1 });
  room.winnerId = null;
  room.winnerName = null;
  room.lastRoundResult = null;
  room.lastMove = null;
  room.hasPickedUpInHand = false;
  room.groupingDeadline = null;
  if (room.groupingTimer) {
    clearTimeout(room.groupingTimer);
    room.groupingTimer = null;
  }

  // Rotate starting player clockwise around the table, skipping eliminated players
  let nextStarter = ((room.starterIndex ?? 0) + 1) % room.players.length;
  let guard = 0;
  while (room.players[nextStarter]?.isEliminated && guard < room.players.length) {
    nextStarter = (nextStarter + 1) % room.players.length;
    guard++;
  }
  room.starterIndex = nextStarter;
  room.turnIndex = nextStarter;

  let dealerIdx = (nextStarter - 1 + room.players.length) % room.players.length;
  let dGuard = 0;
  while (room.players[dealerIdx]?.isEliminated && dGuard < room.players.length) {
    dealerIdx = (dealerIdx - 1 + room.players.length) % room.players.length;
    dGuard++;
  }
  room.dealerId = room.players[dealerIdx]?.id;
  room.handNumber = (room.handNumber || 0) + 1;

  room.players.forEach(p => {
    if (p.isEliminated) {
      p.hand = [];
      p._inCurrentHand = false;
      p._finalHandSnapshot = null;
      p.finalDiscard = null;
      p.hasDropped = false;
      p.hasForfeited = false;
      p.isFreeScoot = false;
      p.dropType = null;
      p.dropPenalty = 0;
      p.turnsTaken = 0;
      p.isGrouped = true;
      p.declaredGroups = [];
      p.readyForNextHand = false;
      p._settledInRound = true;
    } else {
      const handTarget = (room.rules?.cardsPerPlayer) || 21;
      if (deck.length < handTarget) {
        deck.push(...createDeck(room.rules || DEFAULT_RULES));
      }
      p.hand = deck.splice(0, handTarget);
      p._inCurrentHand = true;
      p._finalHandSnapshot = null;
      p.finalDiscard = null;
      p.hasDropped = false;
      p.hasForfeited = false;
      p.isFreeScoot = false;
      p.dropType = null;
      p.dropPenalty = 0;
      p.turnsTaken = 0;
      p.isGrouped = false;
      p.declaredGroups = [];
      p.readyForNextHand = false;
      p._settledInRound = false;
    }
  });

  if (deck.length < 2) {
    deck.push(...createDeck(room.rules || DEFAULT_RULES));
  }
  room.cutCard = deck.pop();
  const initialOpen = deck.pop();
  initialOpen.isInitialOpenCard = true;
  room.discardPile = [initialOpen];
  room.deck = deck;
  room.status = 'PLAYING';
  room.hasStarted = true;
  room.hasPickedUpInHand = false;
  room.turnStage = 'DRAW';
  const nowDeal = Date.now();
  if (!room.startedAt) room.startedAt = nowDeal;
  room.handStartedAt = nowDeal;
  const starter = room.players[room.starterIndex];
  room.lastAction = `Hand #${room.handNumber} dealt. ${starter ? starter.name : 'First player'} starts drawing.`;
}

function normalizePlayerName(name) {
  return String(name || '').trim().toLowerCase();
}

function suggestAvailablePlayerName(rawName, players) {
  const clean = String(rawName || '').trim().slice(0, 32) || 'Player';
  const taken = new Set((players || []).map(p => normalizePlayerName(p.name)).filter(Boolean));
  if (!taken.has(normalizePlayerName(clean))) {
    return clean;
  }
  const trailingNumMatch = clean.match(/^(.*?)\s+(\d+)$/);
  let base = clean;
  let nextNum = 2;
  if (trailingNumMatch && trailingNumMatch[1].trim()) {
    base = trailingNumMatch[1].trim();
    const parsed = parseInt(trailingNumMatch[2], 10);
    nextNum = Number.isFinite(parsed) && parsed >= 1 ? parsed + 1 : 2;
  }
  for (let i = 0; i < 200; i++) {
    const suffix = ` ${nextNum + i}`;
    const candidate = `${base.slice(0, Math.max(1, 32 - suffix.length))}${suffix}`;
    if (!taken.has(normalizePlayerName(candidate))) {
      return candidate;
    }
  }
  return `${base.slice(0, 24)} ${Math.floor(100 + Math.random() * 900)}`;
}

wss.on('connection', (ws) => {
  let userRoom = null;
  let playerId = null;

  // Heartbeat ping to keep remote connections alive every 15s
  const pingInterval = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.ping();
      } catch (e) {}
    }
  }, 15000);

  ws.on('message', (raw) => {
    try {
      const data = JSON.parse(raw);

      // Keepalive ping from client to prevent proxy/cloud timeouts
      if (data.type === 'PING') {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'PONG', timestamp: Date.now() }));
        }
        return;
      }

      if (data.type === 'JOIN') {
        const roomId = (data.roomId || 'FAMILY').trim().toUpperCase() || 'FAMILY';
        const rawPlayerName = typeof data.playerName === 'string' ? data.playerName.trim() : '';
        if (!rawPlayerName) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'NAME_REQUIRED',
              message: 'Please enter your name before joining a table.'
            }));
          }
          return;
        }
        const playerName = rawPlayerName.slice(0, 32);
        const normalizedName = normalizePlayerName(playerName);
        const fromSessionStorage = Boolean(data.fromSessionStorage);

        if (!rooms.has(roomId)) {
          const createdNow = Date.now();
          rooms.set(roomId, {
            id: roomId,
            status: 'LOBBY',
            hasStarted: false,
            creatorId: null,
            creatorName: null,
            createdAt: createdNow,
            startedAt: null,
            handStartedAt: null,
            lastActivityAt: createdNow,
            rules: sanitizeRules(data.rules),
            players: [],
            deck: [],
            discardPile: [],
            cutCard: null,
            turnIndex: 0,
            turnStage: 'WAITING',
            handNumber: 1,
            starterIndex: 0,
            sessionScores: {}
          });
          statsStore.record({ tablesOpened: 1, concurrentTables: rooms.size });
        }

        userRoom = rooms.get(roomId);
        userRoom.sessionScores = userRoom.sessionScores || {};

        // 1. Reconnection Check: Require matching playerId + name for active tabs (or disconnected seat recovery)
        const sameIdPlayer = data.playerId
          ? userRoom.players.find(p => p.id === data.playerId && normalizePlayerName(p.name) === normalizedName)
          : null;
        const sameNamePlayer = userRoom.players.find(p => normalizePlayerName(p.name) === normalizedName);
        const returningSessionScore = userRoom.sessionScores[normalizedName] || null;

        let existingPlayer = null;
        if (sameIdPlayer) {
          const hasLiveOtherSocket = Boolean(sameIdPlayer.ws && sameIdPlayer.ws !== ws && sameIdPlayer.ws.readyState === WebSocket.OPEN);
          if (fromSessionStorage || !hasLiveOtherSocket) {
            existingPlayer = sameIdPlayer;
          }
        } else if (sameNamePlayer && (!sameNamePlayer.ws || sameNamePlayer.ws.readyState !== WebSocket.OPEN)) {
          // Allow disconnected or accidentally-left player to reclaim their seat
          existingPlayer = sameNamePlayer;
        }

        if (existingPlayer) {
          if (existingPlayer.ws && existingPlayer.ws !== ws) {
            try { existingPlayer.ws.close(); } catch (_) {}
          }
          existingPlayer.ws = ws;
          existingPlayer.hasLeft = false;
          playerId = existingPlayer.id;
          if (!userRoom.creatorId) {
            userRoom.creatorId = existingPlayer.id;
            userRoom.creatorName = existingPlayer.name;
          }
          if (userRoom.cleanupTimer) {
            clearTimeout(userRoom.cleanupTimer);
            userRoom.cleanupTimer = null;
          }
          touchRoomActivity(userRoom);
          // Only replenish cards if this player is an active participant in the current hand
          if (userRoom.status === 'PLAYING' && !existingPlayer.hasDropped && !existingPlayer.isEliminated && existingPlayer._inCurrentHand !== false) {
            ensurePlayerHand(existingPlayer, userRoom, userRoom.rules?.cardsPerPlayer || 21);
          }
          userRoom.lastAction = `${existingPlayer.name} rejoined the table.`;
          broadcastRoom(userRoom);
          if (userRoom.status === 'ROUND_OVER' && userRoom.lastRoundResult && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              ...userRoom.lastRoundResult,
              sessionScores: Object.values(userRoom.sessionScores || {}).filter(sc => {
                if (!sc || !sc.name) return false;
                const isSeated = (userRoom.players || []).some(pl => normalizePlayerName(pl.name) === normalizePlayerName(sc.name));
                return sc.handsPlayed > 0 || isSeated;
              }).map(sc => ({ ...sc, playerId: sc.id })),
              readyPlayers: userRoom.players.filter(p => p.readyForNextHand).map(p => p.id)
            }));
          }
          return;
        }

        if (sameNamePlayer) {
          const suggestedName = (!userRoom.hasStarted || userRoom.status === 'LOBBY')
            ? suggestAvailablePlayerName(playerName, userRoom.players)
            : null;
          const modeLabel = userRoom.rules?.eliminationEnabled ? 'tournament' : 'game';
          const message = (userRoom.hasStarted && userRoom.status !== 'LOBBY')
            ? `"${sameNamePlayer.name}" is already seated at table "${roomId}" and the ${modeLabel} has already started. Please join a different room or create a new table.`
            : `"${sameNamePlayer.name}" is already seated at table "${roomId}". Please enter a variation such as "${suggestedName}".`;
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'NAME_TAKEN',
              roomId,
              attemptedName: playerName,
              existingName: sameNamePlayer.name,
              suggestedName,
              gameInProgress: Boolean(userRoom.hasStarted && userRoom.status !== 'LOBBY'),
              message
            }));
          }
          userRoom = null;
          return;
        }

        const isActiveInProgress = Boolean(userRoom.hasStarted && userRoom.status !== 'LOBBY');
        const isReturningSeat = Boolean(returningSessionScore);

        if (isActiveInProgress && !isReturningSeat) {
          const modeLabel = userRoom.rules?.eliminationEnabled ? 'tournament' : 'game';
          const safeAttemptName = playerName || 'A player';
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'GAME_IN_PROGRESS',
              roomId,
              isTournament: Boolean(userRoom.rules?.eliminationEnabled),
              message: `A ${modeLabel} has already started at table "${roomId}", so new players cannot join.\n\nPlease create a new table with a different room code and invite others to join you there.`
            }));
          }
          const tableNoticeMsg = `${safeAttemptName} tried to join table "${roomId}" but was rejected because the ${modeLabel} has already started. Close the table and re-enter if you want ${safeAttemptName} to join.`;
          userRoom.players.forEach(p => {
            if (p.ws && p.ws.readyState === WebSocket.OPEN) {
              p.ws.send(JSON.stringify({
                type: 'TABLE_NOTICE',
                kind: 'join_rejected',
                playerName: safeAttemptName,
                roomId,
                message: tableNoticeMsg
              }));
            }
          });
          userRoom = null;
          return;
        }

        const seatedCount = userRoom.players.filter(p => !p.hasLeft).length;
        if (seatedCount >= MAX_PLAYERS) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'ROOM_FULL',
              maxPlayers: MAX_PLAYERS,
              message: `Room ${roomId} is full (maximum ${MAX_PLAYERS} players allowed).`
            }));
          }
          userRoom = null;
          return;
        }

        if (userRoom.cleanupTimer) {
          clearTimeout(userRoom.cleanupTimer);
          userRoom.cleanupTimer = null;
        }

        playerId = `p_${Math.random().toString(36).substring(2, 9)}`;

        const scoreKey = playerName.trim().toLowerCase();
        if (!userRoom.sessionScores[scoreKey]) {
          userRoom.sessionScores[scoreKey] = {
            id: playerId,
            name: playerName,
            handsPlayed: 0,
            handsWon: 0,
            points: 0,
            honors: 0,
            maal: 0,
            totalScore: 0,
            isEliminated: false,
            eliminatedInHand: null
          };
        } else {
          userRoom.sessionScores[scoreKey].id = playerId;
          userRoom.sessionScores[scoreKey].name = playerName;
        }

        const wasEliminated = Boolean(userRoom.rules?.eliminationEnabled && userRoom.sessionScores[scoreKey]?.isEliminated);
        const joiningMidActiveHand = Boolean(isReturningSeat && (userRoom.status === 'PLAYING' || userRoom.status === 'GROUPING'));
        const newPlayer = {
          id: playerId,
          name: playerName,
          hand: [],
          hasDropped: joiningMidActiveHand,
          isFreeScoot: joiningMidActiveHand,
          dropType: joiningMidActiveHand ? 'FREE_SCOOT' : null,
          dropPenalty: 0,
          isGrouped: joiningMidActiveHand,
          isEliminated: wasEliminated,
          hasLeft: false,
          _inCurrentHand: false,
          turnsTaken: 0,
          readyForNextHand: false,
          ws
        };

        userRoom.players.push(newPlayer);
        if (!userRoom.creatorId) {
          userRoom.creatorId = newPlayer.id;
          userRoom.creatorName = newPlayer.name;
        }
        if (isReturningSeat) {
          userRoom.lastAction = `${newPlayer.name} rejoined the table.`;
        }
        touchRoomActivity(userRoom);
        broadcastRoom(userRoom);
        if (isReturningSeat && userRoom.status === 'ROUND_OVER' && userRoom.lastRoundResult && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            ...userRoom.lastRoundResult,
            sessionScores: Object.values(userRoom.sessionScores || {}).filter(sc => {
              if (!sc || !sc.name) return false;
              const isSeated = (userRoom.players || []).some(pl => normalizePlayerName(pl.name) === normalizePlayerName(sc.name));
              return sc.handsPlayed > 0 || isSeated;
            }).map(sc => ({ ...sc, playerId: sc.id })),
            readyPlayers: userRoom.players.filter(p => p.readyForNextHand).map(p => p.id)
          }));
        }
        return;
      }

      if (!userRoom) return;
      touchRoomActivity(userRoom);

      if (data.type === 'UPDATE_RULES') {
        if (userRoom.hasStarted || userRoom.status !== 'LOBBY') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: 'Table rules can only be customized before the game starts.'
            }));
          }
          return;
        }
        if (userRoom.creatorId && userRoom.creatorId !== playerId) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: `Only ${userRoom.creatorName || 'the table creator'} (who created this table) can customize the table rules before Start.`
            }));
          }
          return;
        }
        userRoom.rules = sanitizeRules(data.rules);
        userRoom.tournamentFinished = false;
        userRoom.tournamentWinnerId = null;
        userRoom.tournamentWinnerName = null;
        userRoom.players.forEach(p => { p.isEliminated = false; });
        Object.values(userRoom.sessionScores || {}).forEach(sc => {
          if (sc) {
            sc.isEliminated = false;
            sc.eliminatedInHand = null;
          }
        });
        const updater = userRoom.players.find(p => p.id === playerId);
        userRoom.lastAction = `${updater ? updater.name : 'Host'} updated the table rules.`;
        broadcastRoom(userRoom);
        return;
      }

      if ((data.type === 'NEXT_HAND' || data.type === 'CONTINUE_NEXT_HAND') && userRoom && userRoom.status === 'ROUND_OVER') {
        const p = userRoom.players.find(x => x.id === playerId);
        if (p) p.readyForNextHand = true;

        if (userRoom.tournamentFinished) {
          const connectedPool = userRoom.players.filter(x => x.ws && !x.hasLeft);
          const pool = connectedPool.length > 0 ? connectedPool : userRoom.players;
          const allReady = pool.length > 0 && pool.every(x => x.readyForNextHand);
          if (allReady) {
            Object.values(userRoom.sessionScores || {}).forEach(sc => {
              if (!sc) return;
              sc.handsPlayed = 0;
              sc.handsWon = 0;
              sc.points = 0;
              sc.honors = 0;
              sc.maal = 0;
              sc.totalScore = 0;
              sc.isEliminated = false;
              sc.eliminatedInHand = null;
            });
            userRoom.players.forEach(pl => { pl.isEliminated = false; });
            userRoom.handNumber = 0;
            userRoom.starterIndex = -1;
            userRoom.tournamentFinished = false;
            userRoom.tournamentWinnerId = null;
            userRoom.tournamentWinnerName = null;
            dealNextHand(userRoom);
          }
        } else {
          const survivingReadyPool = userRoom.players.filter(x => !x.isEliminated && !x.hasLeft);
          const pool = survivingReadyPool.length > 0 ? survivingReadyPool : userRoom.players;
          const allReady = pool.length > 0 && pool.every(x => x.readyForNextHand);
          if (allReady) {
            dealNextHand(userRoom);
          }
        }
        broadcastRoom(userRoom);
        return;
      }

      if (data.type === 'START_GAME' && userRoom.status === 'LOBBY') {
        if (userRoom.players.length < 2) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: 'At least 2 players are required to start the game. Share the room code so another player can join!'
            }));
          }
          return;
        }
        if (userRoom.players.length > MAX_PLAYERS) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: `Maximum ${MAX_PLAYERS} players are allowed at a table.`
            }));
          }
          return;
        }

        const rConfig = userRoom.rules || DEFAULT_RULES;
        const handTarget = rConfig.cardsPerPlayer || 21;
        const deck = createDeck(rConfig);
        const minCardsNeeded = userRoom.players.length * handTarget + MIN_NON_HAND_CARDS;
        if (deck.length < minCardsNeeded) {
          const cardsPerPack = 52 + (rConfig.poochiesPerDeck ?? 1);
          const neededPacks = Math.min(6, Math.ceil(minCardsNeeded / cardsPerPack));
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: `${userRoom.players.length} players at ${handTarget} cards require at least ${neededPacks} pack(s) (currently ${rConfig.decks} pack(s) = ${deck.length} cards). Increase Packs (up to 6) in Rules → Customize!`
            }));
          }
          return;
        }

        const priorMaxHands = Object.values(userRoom.sessionScores || {}).reduce((m, sc) => Math.max(m, sc?.handsPlayed || 0), 0);
        if (priorMaxHands > 0) {
          userRoom.handNumber = Math.max(userRoom.handNumber || 1, priorMaxHands + 1);
        }
        userRoom.winnerId = null;
        userRoom.winnerName = null;
        userRoom.tournamentFinished = false;
        userRoom.tournamentWinnerId = null;
        userRoom.tournamentWinnerName = null;
        userRoom.lastRoundResult = null;
        userRoom.players.forEach(p => {
          p.hand = deck.splice(0, handTarget);
          p._inCurrentHand = true;
          p._finalHandSnapshot = null;
          p.finalDiscard = null;
          p.hasDropped = false;
          p.hasForfeited = false;
          p.isEliminated = false;
          p.isFreeScoot = false;
          p.dropType = null;
          p.dropPenalty = 0;
          p.turnsTaken = 0;
          p.isGrouped = false;
          p.declaredGroups = [];
          p.readyForNextHand = false;
          p._settledInRound = false;
        });

        userRoom.cutCard = deck.pop(); // Open Cut Joker immediately
        const initialOpen = deck.pop();
        initialOpen.isInitialOpenCard = true; // First open card can be picked up even if a Joker
        userRoom.discardPile = [initialOpen];
        userRoom.deck = deck;
        userRoom.lastMove = null;
        userRoom.hasStarted = true;
        userRoom.hasPickedUpInHand = false;
        if (!userRoom._countedStarted) {
          userRoom._countedStarted = true;
          statsStore.record({ tablesStarted: 1, handsDealt: 1 });
        } else {
          statsStore.record({ handsDealt: 1 });
        }
        userRoom.status = 'PLAYING';
        const gameStartNow = Date.now();
        if (!userRoom.startedAt) userRoom.startedAt = gameStartNow;
        userRoom.handStartedAt = gameStartNow;
        userRoom.turnIndex = 0;
        userRoom.turnStage = 'DRAW';

        broadcastRoom(userRoom);
      }

      const activePlayer = userRoom.players[userRoom.turnIndex];
      const isTurn = activePlayer && activePlayer.id === playerId;
      const isPlaying = userRoom.status === 'PLAYING';
      const handTarget = userRoom.rules?.cardsPerPlayer || 21;
      const drawnTarget = handTarget + 1;

      if (data.type === 'DRAW_STOCK' && isPlaying && isTurn && userRoom.turnStage === 'DRAW') {
        // Enforce strict hand size invariant: handTarget before draw, drawnTarget after draw
        if (activePlayer.hand.length >= drawnTarget) return;
        if (activePlayer.hand.length < handTarget) {
          ensurePlayerHand(activePlayer, userRoom, handTarget);
        }
        let recycledCount = 0;
        if (userRoom.deck.length === 0) {
          // Reshuffle buried discards back into Stock if stock runs dry
          recycledCount = recycleDiscardIntoStock(userRoom);
        }
        if (userRoom.deck.length === 0) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: 'Stock deck is empty and no buried discards remain to reshuffle.'
            }));
          }
          return;
        }
        const drawnCard = userRoom.deck.pop();
        if (!drawnCard) return;
        activePlayer.hand.push(drawnCard);
        // Clamp invariant: exactly drawnTarget cards
        if (activePlayer.hand.length > drawnTarget) {
          activePlayer.hand = activePlayer.hand.slice(0, drawnTarget);
        }
        userRoom.turnStage = 'DISCARD';
        userRoom.hasPickedUpInHand = true;
        userRoom.moveSeq = (userRoom.moveSeq || 0) + 1;
        userRoom.lastMove = {
          seq: userRoom.moveSeq,
          type: 'DRAW_STOCK',
          playerId: activePlayer.id,
          playerName: activePlayer.name,
          at: Date.now()
        };
        userRoom.lastAction = recycledCount > 0
          ? `♻️ Discard pile reshuffled into Stock (${recycledCount} cards)`
          : 'DRAW_STOCK';
        broadcastRoom(userRoom);
      }

      if (data.type === 'DRAW_DISCARD' && isPlaying && isTurn && userRoom.turnStage === 'DRAW') {
        // Enforce strict hand size invariant: handTarget before draw, drawnTarget after draw
        if (activePlayer.hand.length >= drawnTarget) return;
        if (userRoom.discardPile.length > 0) {
          const topCard = userRoom.discardPile[userRoom.discardPile.length - 1];
          const isJoker = isWildCard(topCard, userRoom.cutCard);

          // Requirement 4: Do not allow a discarded joker to be picked up from discard pile (unless disabled by table rules).
          // However if the first open card is a joker, that CAN be picked up!
          const blockJokerPickup = userRoom.rules?.blockDiscardedJokerPickup !== false;
          if (blockJokerPickup && isJoker && !topCard.isInitialOpenCard) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                type: 'INVALID_MOVE',
                message: 'A discarded Joker cannot be picked up from the discard pile. (Only the initial open card can be picked up if it is a Joker). You must draw from the Stock deck.'
              }));
            }
            return;
          }

          if (activePlayer.hand.length < handTarget) {
            ensurePlayerHand(activePlayer, userRoom, handTarget);
          }
          const pickedCard = userRoom.discardPile.pop();
          activePlayer.hand.push(pickedCard);
          // Clamp invariant: exactly drawnTarget cards
          if (activePlayer.hand.length > drawnTarget) {
            activePlayer.hand = activePlayer.hand.slice(0, drawnTarget);
          }
          userRoom.turnStage = 'DISCARD';
          userRoom.hasPickedUpInHand = true;
          userRoom.moveSeq = (userRoom.moveSeq || 0) + 1;
          userRoom.lastMove = {
            seq: userRoom.moveSeq,
            type: 'DRAW_DISCARD',
            playerId: activePlayer.id,
            playerName: activePlayer.name,
            card: pickedCard,
            at: Date.now()
          };
          userRoom.lastAction = 'DRAW_DISCARD';
          broadcastRoom(userRoom);
        }
      }

      if (data.type === 'DISCARD' && isPlaying && isTurn && userRoom.turnStage === 'DISCARD') {
        if (activePlayer.hand.length < drawnTarget) {
          const ordSuffix = (drawnTarget >= 11 && drawnTarget <= 13) ? 'th' : (drawnTarget % 10 === 1 ? 'st' : drawnTarget % 10 === 2 ? 'nd' : drawnTarget % 10 === 3 ? 'rd' : 'th');
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: `You have already discarded or have not drawn your ${drawnTarget}${ordSuffix} card yet.`
            }));
          }
          return;
        }
        const idx = activePlayer.hand.findIndex(c => c.id === data.cardId);
        if (idx !== -1) {
          const [discarded] = activePlayer.hand.splice(idx, 1);
          discarded.discardedBy = activePlayer.name;
          discarded.discardedAt = Date.now();
          discarded.isInitialOpenCard = false; // Discarded by a player!
          userRoom.discardPile.push(discarded);
          activePlayer.turnsTaken++;
          userRoom.moveSeq = (userRoom.moveSeq || 0) + 1;
          userRoom.lastMove = {
            seq: userRoom.moveSeq,
            type: 'DISCARD',
            playerId: activePlayer.id,
            playerName: activePlayer.name,
            card: discarded,
            at: Date.now()
          };
          userRoom.lastAction = `${activePlayer.name} discarded ${discarded.rank}${discarded.suit}`;

          // Invariant: after discard, hand must have strictly handTarget cards
          if (activePlayer.hand.length > handTarget) {
            activePlayer.hand = activePlayer.hand.slice(0, handTarget);
          }

          advanceTurn(userRoom);
          broadcastRoom(userRoom);
        } else {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: 'Selected card to discard not found in hand.'
            }));
          }
          broadcastRoom(userRoom);
        }
      }

      if (data.type === 'DROP' && isPlaying && isTurn) {
        const rConfig = userRoom.rules || DEFAULT_RULES;
        const dInfo = countDoubles(activePlayer.hand);
        const isDealt = activePlayer.turnsTaken === 0 && userRoom.turnStage === 'DRAW';
        const hasDrawn = activePlayer.turnsTaken > 0 || userRoom.turnStage === 'DISCARD';

        // Check Free Scoot / Free Game conditions
        const isFreeScootDealt = isDealt && rConfig.allowDoublesShow && dInfo.count >= rConfig.freeScootDealtDoubles;
        const isFreeGameDrawn = hasDrawn && rConfig.allowDoublesShow && dInfo.count >= rConfig.freeGameDrawnDoubles;

        if (isFreeScootDealt || isFreeGameDrawn) {
          activePlayer.hasDropped = true;
          activePlayer.isFreeScoot = true;
          activePlayer.dropType = 'FREE_SCOOT';
          activePlayer.dropPenalty = 0;
          const label = isFreeScootDealt
            ? `Free Scoot (${rConfig.freeScootDealtDoubles}+ Doubles dealt)`
            : `Free Game (${rConfig.freeGameDrawnDoubles}+ Doubles)`;
          userRoom.lastAction = `${activePlayer.name} scooted (${label}: 0 pts & 0 Honors)`;
          advanceTurn(userRoom);
          broadcastRoom(userRoom);
        } else if (userRoom.turnStage === 'DRAW') {
          // Normal first drop or middle drop
          activePlayer.hasDropped = true;
          activePlayer.isFreeScoot = false;
          const isFirst = activePlayer.turnsTaken === 0;
          const penalty = isFirst ? rConfig.firstDrop : rConfig.middleDrop;
          const dropKind = isFirst ? 'First Drop' : 'Middle Drop';
          activePlayer.dropType = isFirst ? 'FIRST_DROP' : 'MIDDLE_DROP';
          activePlayer.dropPenalty = penalty;
          userRoom.lastAction = `${activePlayer.name} scooted (${dropKind}: ${penalty} pts)`;

          advanceTurn(userRoom);
          broadcastRoom(userRoom);
        }
      }

      if (data.type === 'FORFEIT_DECLARATION' && isPlaying && isTurn && userRoom.turnStage === 'DISCARD') {
        const forfeitPts = userRoom.rules?.forfeitPenalty ?? 100;
        activePlayer.hasDropped = true;
        activePlayer.hasForfeited = true;
        activePlayer.dropType = 'FORFEIT';
        activePlayer.dropPenalty = forfeitPts;
        userRoom.lastAction = `${activePlayer.name} forfeited declaration (${forfeitPts} pts)`;
        advanceTurn(userRoom);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'DECLARATION_FORFEITED', penalty: forfeitPts }));
        }
        broadcastRoom(userRoom);
      }

      if (data.type === 'DECLARE' && isPlaying && isTurn) {
        const rConfig = sanitizeRules(userRoom.rules || DEFAULT_RULES);
        const isDealtTurn = activePlayer.turnsTaken === 0 && userRoom.turnStage === 'DRAW';
        const isDrawnTurn = userRoom.turnStage === 'DISCARD';
        if (!isDealtTurn && !isDrawnTurn) return;

        let showHand = [];
        let finalDiscard = null;
        const dInfo = countDoubles(activePlayer.hand);
        const tInfo = countTunellas(activePlayer.hand);

        if (isDealtTurn) {
          // If dealt enough doubles or 3 Tunellas (when enabled), can declare without drawing a card
          const canDealtDoubles = rConfig.allowDoublesShow && dInfo.count >= rConfig.dealtDoublesForShow;
          const canDealt3Tunellas = rConfig.allow3TunellasShow && tInfo.count >= 3;
          if (!canDealtDoubles && !canDealt3Tunellas) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                type: 'SHOW_INVALID',
                reason: rConfig.allowDoublesShow
                  ? `Declaring without drawing requires holding at least ${rConfig.dealtDoublesForShow} doubles dealt${rConfig.allow3TunellasShow ? ' or 3 Tunellas' : ''}.`
                  : (rConfig.allow3TunellasShow ? 'Declaring without drawing requires holding 3 Tunellas.' : 'Dealt instant show is disabled under current table rules.'),
                penalty: 0
              }));
            }
            return;
          }
          showHand = [...activePlayer.hand];
        } else {
          // Normal declaration after drawing: requires final discard
          const finalIdx = activePlayer.hand.findIndex(c => c.id === data.cardId);
          if (finalIdx === -1) return;
          showHand = activePlayer.hand.filter(c => c.id !== data.cardId);
          finalDiscard = activePlayer.hand[finalIdx];
        }

        const validation = validateShow(data.groups, showHand, userRoom.cutCard, isDealtTurn, rConfig);
        if (!validation.valid) {
          const forfeitPts = rConfig.forfeitPenalty ?? 100;
          activePlayer.hasDropped = true;
          activePlayer.hasForfeited = true;
          activePlayer.dropType = 'FORFEIT';
          activePlayer.dropPenalty = forfeitPts;
          userRoom.lastAction = `${activePlayer.name} made invalid show (${forfeitPts} pts penalty)`;
          advanceTurn(userRoom);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'SHOW_INVALID', reason: validation.reason, penalty: forfeitPts }));
          }
          broadcastRoom(userRoom);
          return;
        }

        if (finalDiscard) {
          const finalIdx = activePlayer.hand.findIndex(c => c.id === finalDiscard.id);
          if (finalIdx !== -1) {
            activePlayer.hand.splice(finalIdx, 1);
            userRoom.discardPile.push(finalDiscard);
            activePlayer.finalDiscard = finalDiscard;
          }
        }
        userRoom.hasPickedUpInHand = true;
        activePlayer.declaredGroups = data.groups || [];
        activePlayer.isGrouped = true;
        userRoom.winnerId = activePlayer.id;
        userRoom.winnerName = activePlayer.name;

        const activeNonDropped = userRoom.players.filter(p => !p.hasDropped && !p.isEliminated);
        const othersToGroup = activeNonDropped.filter(p => p.id !== activePlayer.id);

        if (othersToGroup.length === 0) {
          finalizeRound(userRoom);
        } else {
          const groupingSec = rConfig.groupingTimeSec || 300;
          const groupingMs = groupingSec * 1000;
          const minsLabel = groupingSec >= 60 ? `${Math.round(groupingSec / 60)}m` : `${groupingSec}s`;
          userRoom.status = 'GROUPING';
          userRoom.turnStage = 'GROUPING';
          userRoom.groupingDeadline = Date.now() + groupingMs;
          const declareTypeNotice = validation.isThreeTunellas
            ? '3 Tunellas direct show'
            : (isDealtTurn
              ? `${rConfig.dealtDoublesForShow} Doubles direct show`
              : (validation.isDoubles ? `${rConfig.drawnDoublesForShow} Doubles show` : `${handTarget}-card show`));
          userRoom.lastAction = `${activePlayer.name} declared (${declareTypeNotice})! Players grouping their cards (${minsLabel})...`;

          if (userRoom.groupingTimer) clearTimeout(userRoom.groupingTimer);
          userRoom.groupingTimer = setTimeout(() => {
            if (userRoom && userRoom.status === 'GROUPING') {
              finalizeRound(userRoom);
            }
          }, groupingMs);

          broadcastRoom(userRoom);
        }
      }

      if (data.type === 'SUBMIT_GROUPS' && userRoom.status === 'GROUPING') {
        const player = userRoom.players.find(p => p.id === playerId);
        if (player && !player.hasDropped && !player.isEliminated && !player.isGrouped) {
          player.declaredGroups = Array.isArray(data.groups) ? data.groups : [];
          player.isGrouped = true;
          userRoom.lastAction = `${player.name} finished grouping their cards.`;

          const activeNonDropped = userRoom.players.filter(p => !p.hasDropped && !p.isEliminated);
          const allDone = activeNonDropped.every(p => p.isGrouped);
          if (allDone) {
            finalizeRound(userRoom);
          } else {
            broadcastRoom(userRoom);
          }
        }
      }

      if (data.type === 'CLOSE_ROOM') {
        if (userRoom.creatorId && userRoom.creatorId !== playerId) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: `Only ${userRoom.creatorName || 'the table creator'} (who created this table) can close the room.`
            }));
          }
          return;
        }
        const closingPlayer = userRoom.players.find(p => p.id === playerId);
        const closingName = closingPlayer ? closingPlayer.name : 'A player';
        userRoom.players.forEach(p => {
          if (p.ws && p.ws.readyState === WebSocket.OPEN) {
            p.ws.send(JSON.stringify({
              type: 'ROOM_CLOSED',
              message: `${closingName} closed the room.`
            }));
          }
        });
        clearRoomTimers(userRoom);
        rooms.delete(userRoom.id);
        return;
      }

      if (data.type === 'LEAVE_SESSION') {
        const leavingPlayer = userRoom.players.find(p => p.id === playerId);
        if (!leavingPlayer) return;

        const wasPlaying = userRoom.status === 'PLAYING' || userRoom.status === 'GROUPING';

        if (wasPlaying && leavingPlayer.isEliminated && !leavingPlayer._inCurrentHand) {
          leavingPlayer.hasLeft = true;
          leavingPlayer.ws = null;
          reassignCreatorIfNeeded(userRoom);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'SESSION_LEFT',
              message: 'You left the tournament table.'
            }));
          }
          userRoom.lastAction = `${leavingPlayer.name} (eliminated) left the table.`;
          broadcastRoom(userRoom);
        } else if (wasPlaying) {
          const rConfig = userRoom.rules || DEFAULT_RULES;
          const forfeitPts = rConfig.forfeitPenalty ?? 100;
          const midPts = rConfig.middleDrop ?? 70;
          const isBeforeAnyPickup = Boolean(userRoom.status === 'PLAYING' && !userRoom.hasPickedUpInHand);
          const isGroupingWinner = userRoom.status === 'GROUPING' && userRoom.winnerId === leavingPlayer.id;
          const isAlreadyGroupedOpp = userRoom.status === 'GROUPING' && leavingPlayer.isGrouped && !leavingPlayer.hasDropped;
          const alreadyLockedDrop = Boolean(leavingPlayer.hasDropped);

          let sessionLeftMessage = `You left the game as a Mid-Scoot (${midPts} pts penalty).`;
          let actionSuffix = `Mid-scoot: ${midPts} pts`;

          if (isGroupingWinner) {
            // Winner already declared validly; preserve win and let remaining opponents finish grouping
            leavingPlayer.hasLeft = true;
            sessionLeftMessage = 'You left the table. Your winning declaration remains locked for this hand.';
            actionSuffix = 'declared winner left while opponents group';
          } else if (isAlreadyGroupedOpp) {
            // Opponent already submitted groups; preserve submitted groups & hand snapshot for scoring
            leavingPlayer.hasLeft = true;
            sessionLeftMessage = 'You left the table. Your submitted groups will be scored for this hand.';
            actionSuffix = 'left after submitting groups';
          } else if (isBeforeAnyPickup && !data.forfeit && !leavingPlayer.hasForfeited) {
            // Hand just started and nobody has drawn/picked up any card yet: leave with 0 scoot points
            leavingPlayer.hasDropped = true;
            leavingPlayer.hasForfeited = false;
            leavingPlayer.isFreeScoot = true;
            leavingPlayer.dropType = 'FREE_SCOOT';
            leavingPlayer.dropPenalty = 0;
            leavingPlayer.hasLeft = true;
            leavingPlayer._inCurrentHand = false;
            sessionLeftMessage = 'Hand had not started (no card picked up yet) — left with 0 scoot points.';
            actionSuffix = 'left before first pickup: 0 pts';
          } else if (alreadyLockedDrop) {
            // Preserve already-locked drop type/penalty (e.g., First Drop 30, Free Scoot 0, or Forfeit 100)
            leavingPlayer.hasLeft = true;
            const lockedPts = leavingPlayer.isFreeScoot ? 0 : (leavingPlayer.dropPenalty || 0);
            sessionLeftMessage = leavingPlayer.isFreeScoot
              ? 'You left the table (Free Scoot: 0 pts & 0 Honors).'
              : `You left the table (locked penalty: ${lockedPts} pts).`;
            actionSuffix = leavingPlayer.isFreeScoot ? 'Free Scoot: 0 pts' : `already dropped: ${lockedPts} pts`;
          } else {
            // Active un-dropped player leaving mid-hand: apply forfeit or mid-scoot penalty
            const isForfeit = Boolean(leavingPlayer.hasForfeited || leavingPlayer.dropType === 'FORFEIT' || leavingPlayer.dropPenalty === forfeitPts || data.forfeit);
            const penalty = isForfeit ? forfeitPts : midPts;
            const dropType = isForfeit ? 'FORFEIT' : 'MIDDLE_DROP';
            actionSuffix = isForfeit ? `Wrong Declare / Forfeit: ${forfeitPts} pts` : `Mid-scoot: ${midPts} pts`;
            sessionLeftMessage = isForfeit
              ? `You left the game after a wrong declare / forfeit (${forfeitPts} pts penalty).`
              : `You left the game as a Mid-Scoot (${midPts} pts penalty).`;

            leavingPlayer.hasDropped = true;
            leavingPlayer.hasForfeited = isForfeit;
            leavingPlayer.dropType = dropType;
            leavingPlayer.dropPenalty = penalty;
            leavingPlayer.hasLeft = true;
          }

          // Ensure sessionScores entry exists; finalizeRound will settle cleanly once per hand
          const scoreKey = (leavingPlayer.name || '').trim().toLowerCase();
          if (!userRoom.sessionScores[scoreKey]) {
            userRoom.sessionScores[scoreKey] = {
              id: leavingPlayer.id,
              name: leavingPlayer.name,
              handsPlayed: 0,
              handsWon: 0,
              points: 0,
              honors: 0,
              maal: 0,
              totalScore: 0,
              isEliminated: false,
              eliminatedInHand: null
            };
          }

          reassignCreatorIfNeeded(userRoom);
          userRoom.lastAction = `${leavingPlayer.name} left the game (${actionSuffix})`;

          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'SESSION_LEFT',
              message: sessionLeftMessage
            }));
          }
          leavingPlayer.ws = null;
          if (!Array.isArray(leavingPlayer._finalHandSnapshot) || leavingPlayer._finalHandSnapshot.length === 0) {
            leavingPlayer._finalHandSnapshot = Array.isArray(leavingPlayer.hand) ? [...leavingPlayer.hand] : [];
          }
          if (!isGroupingWinner && !isAlreadyGroupedOpp) {
            leavingPlayer.hand = [];
          }

          if (userRoom.status === 'GROUPING') {
            // Finalize immediately if no ungrouped active opponents remain
            const ungroupedRemaining = userRoom.players.filter(
              p => p.id !== userRoom.winnerId && !p.hasDropped && !p.isEliminated && !p.hasLeft && !p.isGrouped
            );
            if (ungroupedRemaining.length === 0) {
              finalizeRound(userRoom);
            } else {
              broadcastRoom(userRoom);
            }
          } else {
            const activeIndex = userRoom.turnIndex;
            const isLeavingTurn = userRoom.players[activeIndex]?.id === playerId;

            const activeNonDropped = userRoom.players.filter(p => !p.hasDropped && !p.isEliminated && !p.hasLeft);
            if (activeNonDropped.length <= 1 && userRoom.players.length > 1) {
              if (isBeforeAnyPickup) {
                // Hand never saw a single card pickup: void cleanly with 0 scoot points for anybody
                userRoom.players = userRoom.players.filter(p => !p.hasLeft);
                userRoom.players.forEach(p => {
                  p.hand = [];
                  p._inCurrentHand = false;
                  p._finalHandSnapshot = null;
                  p.finalDiscard = null;
                  p.hasDropped = false;
                  p.hasForfeited = false;
                  p.isFreeScoot = false;
                  p.dropType = null;
                  p.dropPenalty = 0;
                  p.turnsTaken = 0;
                  p.isGrouped = false;
                  p.declaredGroups = [];
                  p.readyForNextHand = false;
                  p._settledInRound = false;
                });
                const anyPriorHandScored = Object.values(userRoom.sessionScores || {}).some(sc => (sc?.handsPlayed || 0) > 0);
                if (!anyPriorHandScored) {
                  userRoom.hasStarted = false;
                } else if ((userRoom.handNumber || 1) > 1) {
                  userRoom.handNumber -= 1;
                }
                userRoom.status = 'LOBBY';
                userRoom.turnStage = 'WAITING';
                userRoom.cutCard = null;
                userRoom.discardPile = [];
                userRoom.deck = [];
                userRoom.hasPickedUpInHand = false;
                userRoom.lastAction = `${leavingPlayer.name} left before any card was picked up — hand cancelled with 0 scoot points.`;
                if (userRoom.players.length === 0) {
                  clearRoomTimers(userRoom);
                  rooms.delete(userRoom.id);
                } else {
                  reassignCreatorIfNeeded(userRoom);
                  broadcastRoom(userRoom);
                }
              } else {
                const soleWinner = activeNonDropped[0] || userRoom.players.find(p => !p.hasLeft && !p.isEliminated);
                if (soleWinner) {
                  userRoom.winnerId = soleWinner.id;
                  userRoom.winnerName = soleWinner.name;
                  finalizeRound(userRoom);
                } else {
                  userRoom.status = 'LOBBY';
                  broadcastRoom(userRoom);
                }
              }
            } else {
              if (isLeavingTurn) {
                advanceTurn(userRoom);
              }
              broadcastRoom(userRoom);
            }
          }
        } else {
          // In LOBBY or ROUND_OVER
          userRoom.players = userRoom.players.filter(p => p.id !== playerId);
          reassignCreatorIfNeeded(userRoom);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'SESSION_LEFT',
              message: 'You left the table.'
            }));
          }
          userRoom.lastAction = `${leavingPlayer.name} left the table.`;
          if (userRoom.players.length === 0) {
            clearRoomTimers(userRoom);
            rooms.delete(userRoom.id);
          } else if (userRoom.status === 'ROUND_OVER') {
            if (userRoom.tournamentFinished) {
              const connectedPool = userRoom.players.filter(x => x.ws && !x.hasLeft);
              const pool = connectedPool.length > 0 ? connectedPool : userRoom.players;
              if (pool.length >= 2 && pool.every(x => x.readyForNextHand)) {
                Object.values(userRoom.sessionScores || {}).forEach(sc => {
                  if (!sc) return;
                  sc.handsPlayed = 0;
                  sc.handsWon = 0;
                  sc.points = 0;
                  sc.honors = 0;
                  sc.maal = 0;
                  sc.totalScore = 0;
                  sc.isEliminated = false;
                  sc.eliminatedInHand = null;
                });
                userRoom.players.forEach(pl => { pl.isEliminated = false; });
                userRoom.handNumber = 0;
                userRoom.starterIndex = -1;
                userRoom.tournamentFinished = false;
                userRoom.tournamentWinnerId = null;
                userRoom.tournamentWinnerName = null;
                dealNextHand(userRoom);
              }
            } else {
              const survivingPool = userRoom.players.filter(x => !x.isEliminated && !x.hasLeft);
              if (survivingPool.length >= 2 && survivingPool.every(x => x.readyForNextHand)) {
                dealNextHand(userRoom);
              }
            }
            broadcastRoom(userRoom);
          } else {
            broadcastRoom(userRoom);
          }
        }
        return;
      }
    } catch (e) {
      console.error('Socket error:', e);
    }
  });

  ws.on('close', () => {
    clearInterval(pingInterval);
    if (userRoom) {
      const p = userRoom.players.find(x => x.id === playerId);
      if (p && p.ws === ws) {
        p.ws = null;
        if (!userRoom.hasStarted) {
          userRoom.players = userRoom.players.filter(pl => pl.id !== playerId);
          if (userRoom.creatorId === playerId) {
            userRoom.creatorId = userRoom.players[0]?.id || null;
            userRoom.creatorName = userRoom.players[0]?.name || null;
          }
        }
      }
      const allDisconnected = userRoom.players.length === 0 || userRoom.players.every(p => !p.ws);
      if (allDisconnected) {
        // Keep room alive until the 1-hour inactivity timeout expires so players can reconnect
        if (!userRoom.inactivityTimer) {
          touchRoomActivity(userRoom);
        }
      } else {
        broadcastRoom(userRoom);
      }
    }
  });
});

function resolvePort() {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '--port' || args[i] === '-p') && args[i + 1]) {
      const p = parseInt(args[i + 1], 10);
      if (p > 0 && p < 65536) return p;
    }
  }
  if (process.env.DEFAULT_APP_PORT) {
    const p = parseInt(process.env.DEFAULT_APP_PORT, 10);
    if (p > 0 && p < 65536) return p;
  }
  // In AI Studio container environment, nginx occupies port 8080 and proxies to port 3000
  if (process.env.NGINX_PORT || process.env.PORT === '8080') {
    return 3000;
  }
  return parseInt(process.env.PORT, 10) || 3000;
}

const PORT = resolvePort();

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Exiting process so supervisor can restart cleanly.`);
    process.exit(1);
  }
  console.error('HTTP/WebSocket Server error:', err);
});

function shutdownServer() {
  server.close(async () => {
    try {
      await statsStore.close();
    } catch (_) {}
    process.exit(0);
  });
}

process.on('SIGTERM', shutdownServer);
process.on('SIGINT', shutdownServer);

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`21 Card Rummy live on port ${PORT}`);
  console.log(`  ➜  Local:   http://localhost:${PORT}/`);
  console.log(`  ➜  Network: http://0.0.0.0:${PORT}/`);
  console.log(`  ➜  Stats:   ${statsStore.isPersisted() ? 'PostgreSQL persisted' : 'in-memory (DATABASE_URL not set)'}`);
  if (statsStore.isPersisted()) {
    void statsStore.warmup();
  }
});
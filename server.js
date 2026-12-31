import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import { createServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { createDeck, resolveJokerRoles, calculateMaal, calculateDeadwood, calculateGroupedDeadwood, getDeadwoodCards, validateShow, countDoubles, countTunellas, isWildCard, autoArrangeHandToGroups, convertPointsToChips, CONFIG, DEFAULT_RULES, RULE_PRESETS, sanitizeRules, MAX_PLAYERS, AUTO_MAX_PLAYERS, MIN_NON_HAND_CARDS, shuffleCards, getMaxPlayersForRules, resolveDeckCount, isAutoDecks } from './rules.js';
import { createStatsStore, createAuthAndChipsStore, STARTING_CHIPS } from './db.js';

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
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (filePath.endsWith(`${path.sep}sw.js`)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    } else if (filePath.endsWith(`${path.sep}manifest.json`)) {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    }
  }
}));

// Render health check / quick deployment sanity check
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, service: 'rummy21-game', rooms: rooms.size });
});

// Lightweight public table lookup for Lobby "Join Table" preview (non-sensitive room metadata only)
app.get('/api/rooms/:roomId', async (req, res) => {
  const code = String(req.params.roomId || '').trim().toUpperCase();
  if (!code) {
    return res.status(200).json({ exists: false, roomId: code });
  }
  let room = rooms.get(code) || null;
  let pausedRec = null;
  if (!room) {
    try {
      pausedRec = await authStore.getPausedTournament(code);
      if (pausedRec) {
        const expMs = Date.parse(pausedRec.expiresAt || 0) || 0;
        if (expMs > 0 && expMs <= Date.now()) {
          void cleanupExpiredPausedTournaments().catch(() => {});
          pausedRec = null;
        }
      }
    } catch (_) {
      pausedRec = null;
    }
  }
  if (!room && !pausedRec) {
    return res.status(200).json({ exists: false, roomId: code });
  }
  const sourceState = room || pausedRec.state || {};
  const r = sanitizeRules(sourceState.rules || DEFAULT_RULES);
  const seatedPlayers = (sourceState.players || []).filter(p => p && !p.hasLeft);
  const activeCount = seatedPlayers.filter(p => !p.isEliminated).length;
  const isPaused = Boolean((room && room.status === 'PAUSED') || (!room && pausedRec));
  return res.status(200).json({
    exists: true,
    roomId: room ? room.id : pausedRec.roomId,
    status: isPaused ? 'PAUSED' : (room.status || 'LOBBY'),
    hasStarted: isPaused ? true : Boolean(room.hasStarted && room.status !== 'LOBBY'),
    playerCount: seatedPlayers.length,
    activeCount,
    playerNames: seatedPlayers.length > 0
      ? seatedPlayers.map(p => String(p.name || '').trim()).filter(Boolean)
      : (Array.isArray(pausedRec?.playerNames) ? pausedRec.playerNames.map(n => String(n || '').trim()).filter(Boolean) : []),
    maxPlayers: getMaxPlayersForRules(r),
    creatorName: sourceState.creatorName || seatedPlayers[0]?.name || pausedRec?.hostName || null,
    handNumber: Number(sourceState.handNumber ?? pausedRec?.handNumber) || 1,
    tournamentPot: Number(sourceState.tournamentPot ?? pausedRec?.tournamentPot) || 0,
    canLateJoin: Boolean(
      !sourceState.tournamentFinished &&
      (isPaused || (room && room.hasStarted && room.status === 'ROUND_OVER')) &&
      seatedPlayers.length < getMaxPlayersForRules(r)
    ),
    highestActiveScore: r.eliminationEnabled ? (() => {
      let hi = 0;
      const scMap = sourceState.sessionScores || {};
      for (const p of seatedPlayers) {
        if (p.isEliminated) continue;
        const sc = scMap[normalizePlayerName(p.name)];
        const pts = Math.max(0, Number(sc?.points) || 0);
        if (pts > hi) hi = pts;
      }
      return hi;
    })() : 0,
    buyInChips: (r.isChipsTable && r.eliminationEnabled) ? getTournamentBuyInChips(r) : 0,
    pausedAt: isPaused ? (room?.pausedAt || pausedRec?.pausedAt || null) : null,
    expiresAt: isPaused ? (room?.expiresAt || pausedRec?.expiresAt || null) : null,
    rules: {
      presetName: r.presetName,
      decks: r.decks,
      cardsPerPlayer: r.cardsPerPlayer,
      honorsEnabled: r.honorsEnabled,
      maxDeadwood: r.maxDeadwood,
      groupingTimeSec: r.groupingTimeSec,
      isChipsTable: r.isChipsTable,
      pointsPerChip: r.pointsPerChip,
      honorsPerChip: r.honorsPerChip,
      chipRounding: r.chipRounding,
      allowCancelDeclaration: r.allowCancelDeclaration,
      eliminationEnabled: r.eliminationEnabled,
      scoreLimit: r.scoreLimit
    }
  });
});

const rooms = new Map();
const SERVER_STARTED_AT = Date.now();
const statsStore = createStatsStore();
const authStore = createAuthAndChipsStore();
const ROOM_INACTIVITY_TIMEOUT_MS = Math.max(
  1000,
  parseInt(process.env.ROOM_INACTIVITY_TIMEOUT_MS || String(60 * 60 * 1000), 10) || (60 * 60 * 1000)
);
const PAUSED_TOURNAMENT_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

// --- Player Auth (Google via Firebase ID Token + Email/Password) & Chips API ---
const USER_SESSION_COOKIE = 'rummy_session';
const USER_SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60;
const AUTH_RATE_WINDOW_MS = 10 * 60 * 1000;
const AUTH_RATE_MAX_ATTEMPTS = 25;
const authRateAttempts = new Map();
const GOOGLE_CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let googleCertsCache = { certs: null, expiresAt: 0 };

function getFirebaseClientConfig() {
  let fileCfg = {};
  const cfgPath = path.join(__dirname, 'firebase-applet-config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) || {};
    } catch (_) {
      fileCfg = {};
    }
  }
  const apiKey = process.env.FIREBASE_API_KEY || fileCfg.apiKey || '';
  const authDomain = process.env.FIREBASE_AUTH_DOMAIN || fileCfg.authDomain || '';
  const projectId = process.env.FIREBASE_PROJECT_ID || fileCfg.projectId || '';
  const appId = process.env.FIREBASE_APP_ID || fileCfg.appId || '';
  return {
    googleEnabled: Boolean(apiKey && authDomain && projectId && appId),
    apiKey,
    authDomain,
    projectId,
    appId
  };
}

function parseCookies(req) {
  const raw = req?.headers?.cookie;
  const out = {};
  if (typeof raw !== 'string' || !raw.trim()) return out;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch (_) {
      out[k] = v;
    }
  }
  return out;
}

function isRequestHttps(req) {
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return Boolean(req?.secure || proto === 'https');
}

function buildSessionCookieString(req, value, maxAgeSec) {
  const https = isRequestHttps(req);
  const parts = [
    `${USER_SESSION_COOKIE}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly'
  ];
  if (https) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

function setUserSessionCookie(req, res, token) {
  res.setHeader('Set-Cookie', buildSessionCookieString(req, token, USER_SESSION_MAX_AGE_SEC));
}

function clearUserSessionCookie(req, res) {
  res.setHeader('Set-Cookie', buildSessionCookieString(req, '', 0));
}

function extractUserSessionToken(req) {
  const bearer = extractBearerToken(req);
  if (bearer) return bearer;
  const cookies = parseCookies(req);
  const cookieTok = cookies[USER_SESSION_COOKIE];
  return typeof cookieTok === 'string' && /^[a-f0-9]{64}$/i.test(cookieTok) ? cookieTok : null;
}

function verifyMutationCsrf(req) {
  if (extractBearerToken(req)) return true;
  if (String(req.headers['x-requested-with'] || '').toLowerCase() === 'rummy21') return true;
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (typeof origin === 'string' && typeof host === 'string') {
    try {
      return new URL(origin).host === host;
    } catch (_) {
      return false;
    }
  }
  return false;
}

function checkAuthRateLimit(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const now = Date.now();
  if (authRateAttempts.size > 500) {
    for (const [k, v] of authRateAttempts.entries()) {
      if (!v || v.resetAt <= now) authRateAttempts.delete(k);
    }
  }
  const rec = authRateAttempts.get(ip);
  if (!rec || rec.resetAt <= now) {
    authRateAttempts.set(ip, { count: 1, resetAt: now + AUTH_RATE_WINDOW_MS });
    return { allowed: true };
  }
  if (rec.count >= AUTH_RATE_MAX_ATTEMPTS) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) };
  }
  rec.count += 1;
  return { allowed: true };
}

async function fetchGoogleCerts(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && googleCertsCache.certs && googleCertsCache.expiresAt > now) {
    return googleCertsCache.certs;
  }
  const resp = await fetch(GOOGLE_CERTS_URL);
  if (!resp.ok) {
    throw new Error(`Failed to fetch Google signing certificates (${resp.status})`);
  }
  const certs = await resp.json();
  const cc = resp.headers.get('cache-control') || '';
  const match = cc.match(/max-age=(\d+)/i);
  const ttlSec = match ? Math.max(60, Math.min(86400, parseInt(match[1], 10) || 300)) : 300;
  googleCertsCache = { certs, expiresAt: now + ttlSec * 1000 };
  return certs;
}

function decodeJwtSegmentJson(seg) {
  const padded = seg.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
}

async function verifyFirebaseIdToken(idToken, expectedProjectId, options = {}) {
  const requireVerifiedEmail = options.requireVerifiedEmail !== false;
  if (typeof idToken !== 'string' || !expectedProjectId) {
    throw new Error('Missing Firebase ID token or project configuration.');
  }
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid ID token format.');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeJwtSegmentJson(headerB64);
  const payload = decodeJwtSegmentJson(payloadB64);
  if (header?.alg !== 'RS256' || !header?.kid) {
    throw new Error('Unsupported token signing algorithm.');
  }

  let certs = await fetchGoogleCerts(false);
  let certPem = certs[header.kid];
  if (!certPem) {
    certs = await fetchGoogleCerts(true);
    certPem = certs[header.kid];
  }
  if (!certPem) {
    throw new Error('Token signing certificate not recognized.');
  }

  const signature = Buffer.from(sigB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  if (!verifier.verify(certPem, signature)) {
    throw new Error('Invalid token signature.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.aud !== expectedProjectId) {
    throw new Error('Token audience mismatch.');
  }
  if (payload.iss !== `https://securetoken.google.com/${expectedProjectId}`) {
    throw new Error('Token issuer mismatch.');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('Sign-in token has expired. Please try again.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Invalid token issue timestamp.');
  }
  if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 128) {
    throw new Error('Invalid account subject in token.');
  }
  if (!payload.email || typeof payload.email !== 'string') {
    throw new Error('An email address is required.');
  }
  const emailVerified = payload.email_verified === true;
  if (requireVerifiedEmail && !emailVerified) {
    throw new Error('A verified Google email address is required.');
  }

  return {
    googleSub: payload.sub.trim(),
    email: payload.email,
    emailVerified,
    displayName: payload.name || payload.email
  };
}

app.get('/api/auth/config', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(getFirebaseClientConfig());
});

app.get('/api/auth/me', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = extractUserSessionToken(req);
  if (!token) {
    return res.json({ user: null, token: null, startingChips: STARTING_CHIPS });
  }
  try {
    const user = await authStore.getUserBySessionToken(token);
    if (!user) {
      clearUserSessionCookie(req, res);
      return res.json({ user: null, token: null, startingChips: STARTING_CHIPS });
    }
    return res.json({ user, token, startingChips: STARTING_CHIPS });
  } catch (err) {
    console.error('[auth] /api/auth/me failed:', err?.message || 'Unknown error');
    return res.status(500).json({ error: 'Failed to load account session.' });
  }
});

app.post('/api/auth/register', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!verifyMutationCsrf(req)) {
    return res.status(403).json({ error: 'Invalid request origin.' });
  }
  const rl = checkAuthRateLimit(req);
  if (!rl.allowed) {
    return res.status(429).json({ error: `Too many sign-in attempts. Try again in ${rl.retryAfterSec}s.` });
  }
  try {
    const user = await authStore.registerEmailUser({
      email: req.body?.email,
      password: req.body?.password,
      displayName: req.body?.displayName
    });
    const session = await authStore.createSession(user.id);
    setUserSessionCookie(req, res, session.token);
    return res.status(201).json({ user, token: session.token });
  } catch (err) {
    const status = err?.code === 'EMAIL_EXISTS' ? 409
      : (err?.code === 'INVALID_EMAIL' || err?.code === 'INVALID_PASSWORD') ? 400
      : 500;
    return res.status(status).json({ error: err?.message || 'Unable to create account.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!verifyMutationCsrf(req)) {
    return res.status(403).json({ error: 'Invalid request origin.' });
  }
  const rl = checkAuthRateLimit(req);
  if (!rl.allowed) {
    return res.status(429).json({ error: `Too many login attempts. Try again in ${rl.retryAfterSec}s.` });
  }
  try {
    const user = await authStore.loginEmailUser({
      email: req.body?.email,
      password: req.body?.password
    });
    const session = await authStore.createSession(user.id);
    setUserSessionCookie(req, res, session.token);
    return res.json({ user, token: session.token });
  } catch (err) {
    const status = (err?.code === 'INVALID_CREDENTIALS' || err?.code === 'GOOGLE_ONLY_ACCOUNT') ? 401 : 500;
    return res.status(status).json({ error: err?.message || 'Unable to sign in.' });
  }
});

app.post('/api/auth/google', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!verifyMutationCsrf(req)) {
    return res.status(403).json({ error: 'Invalid request origin.' });
  }
  const rl = checkAuthRateLimit(req);
  if (!rl.allowed) {
    return res.status(429).json({ error: `Too many sign-in attempts. Try again in ${rl.retryAfterSec}s.` });
  }
  const fbCfg = getFirebaseClientConfig();
  if (!fbCfg.googleEnabled || !fbCfg.projectId) {
    return res.status(503).json({ error: 'Google Sign-In is not configured on this server yet.' });
  }
  try {
    const profile = await verifyFirebaseIdToken(req.body?.idToken, fbCfg.projectId);
    const user = await authStore.upsertGoogleUser(profile);
    const session = await authStore.createSession(user.id);
    setUserSessionCookie(req, res, session.token);
    return res.json({ user, token: session.token });
  } catch (err) {
    return res.status(401).json({ error: err?.message || 'Google Sign-In verification failed.' });
  }
});

app.post('/api/auth/firebase-email', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!verifyMutationCsrf(req)) {
    return res.status(403).json({ error: 'Invalid request origin.' });
  }
  const rl = checkAuthRateLimit(req);
  if (!rl.allowed) {
    return res.status(429).json({ error: `Too many sign-in attempts. Try again in ${rl.retryAfterSec}s.` });
  }
  const fbCfg = getFirebaseClientConfig();
  if (!fbCfg.googleEnabled || !fbCfg.projectId) {
    return res.status(503).json({ error: 'Firebase Authentication is not configured on this server yet.' });
  }
  try {
    const profile = await verifyFirebaseIdToken(req.body?.idToken, fbCfg.projectId, { requireVerifiedEmail: false });
    const overrideName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim().slice(0, 32) : '';
    const user = await authStore.upsertFirebaseEmailUser({
      firebaseUid: profile.googleSub,
      email: profile.email,
      emailVerified: profile.emailVerified,
      displayName: overrideName || profile.displayName
    });
    const session = await authStore.createSession(user.id);
    setUserSessionCookie(req, res, session.token);
    return res.json({ user, token: session.token });
  } catch (err) {
    const status = err?.code === 'EMAIL_NOT_VERIFIED' ? 403 : 401;
    return res.status(status).json({ error: err?.message || 'Email sign-in verification failed.', code: err?.code || undefined });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!verifyMutationCsrf(req)) {
    return res.status(403).json({ error: 'Invalid request origin.' });
  }
  const token = extractUserSessionToken(req);
  if (token) {
    await authStore.deleteSession(token).catch(() => {});
  }
  clearUserSessionCookie(req, res);
  return res.json({ ok: true });
});

const soloStatsRateBuckets = new Map();
const SOLO_STATS_WINDOW_MS = 60 * 1000;
const SOLO_STATS_MAX_PER_WINDOW = 60;

function allowSoloStatsRequest(ip) {
  const now = Date.now();
  const key = String(ip || 'unknown').slice(0, 64);
  if (soloStatsRateBuckets.size > 5000) soloStatsRateBuckets.clear();
  const cur = soloStatsRateBuckets.get(key);
  if (!cur || now > cur.resetAt) {
    soloStatsRateBuckets.set(key, { count: 1, resetAt: now + SOLO_STATS_WINDOW_MS });
    return true;
  }
  if (cur.count >= SOLO_STATS_MAX_PER_WINDOW) return false;
  cur.count += 1;
  return true;
}

app.post('/api/stats/solo', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const ip = req.headers['x-forwarded-for']?.toString().split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
  if (!allowSoloStatsRequest(ip)) {
    return res.status(429).json({ error: 'Too many requests.' });
  }
  const eventType = req.body?.eventType === 'hand_end'
    ? 'hand_end'
    : (req.body?.eventType === 'session_start' ? 'session_start' : null);
  if (!eventType) {
    return res.status(400).json({ error: 'Invalid eventType.' });
  }
  const token = extractUserSessionToken(req);
  const authUser = token ? await authStore.getUserBySessionToken(token).catch(() => null) : null;
  const rawName = authUser?.displayName || req.body?.playerName || '';
  const cleanName = String(rawName).replace(/\s+/g, ' ').trim().slice(0, 48) || null;
  const playerWon = eventType === 'hand_end' ? Boolean(req.body?.playerWon) : null;

  statsStore.recordSoloEvent({
    eventType,
    playerName: cleanName,
    playerWon,
    isRegistered: Boolean(authUser)
  });
  return res.status(202).json({ ok: true });
});

function renameSeatedAccountInRoom(room, userId, nextDisplayName, { broadcast = true } = {}) {
  if (!room || !userId || !nextDisplayName) return false;
  const player = (room.players || []).find(p => p.userId === userId);
  if (!player) return false;

  const cleanNext = String(nextDisplayName).replace(/\s+/g, ' ').trim().slice(0, 32);
  if (!cleanNext) return false;

  const oldName = player.name;
  const oldKey = normalizePlayerName(oldName);
  const newKey = normalizePlayerName(cleanNext);
  const conflict = (room.players || []).some(p =>
    p.id !== player.id && !p.hasLeft && normalizePlayerName(p.name) === newKey
  );
  if (conflict) return false;

  if (oldName === cleanNext) return false;

  player.name = cleanNext;
  if (room.creatorId === player.id) room.creatorName = cleanNext;
  if (room.winnerId === player.id) room.winnerName = cleanNext;
  if (room.tournamentWinnerId === player.id) room.tournamentWinnerName = cleanNext;

  if (room.sessionScores && room.sessionScores[oldKey]) {
    const entry = room.sessionScores[oldKey];
    entry.name = cleanNext;
    if (oldKey !== newKey && !room.sessionScores[newKey]) {
      room.sessionScores[newKey] = entry;
      delete room.sessionScores[oldKey];
    }
  }

  if (room.lastRoundResult) {
    if (room.lastRoundResult.winnerId === player.id) {
      room.lastRoundResult.winnerName = cleanNext;
    }
    if (Array.isArray(room.lastRoundResult.results)) {
      room.lastRoundResult.results.forEach(r => {
        if (r && (r.id === player.id || r.userId === userId)) {
          r.name = cleanNext;
          r.scoreKey = newKey;
        }
      });
    }
    if (Array.isArray(room.lastRoundResult.revealedHands)) {
      room.lastRoundResult.revealedHands.forEach(h => {
        if (h && h.id === player.id) h.name = cleanNext;
      });
    }
  }

  if (broadcast) {
    room.lastAction = `${oldName} updated display name to ${cleanNext}.`;
    broadcastRoom(room);
  }
  return true;
}

app.patch('/api/auth/profile', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!verifyMutationCsrf(req)) {
    return res.status(403).json({ error: 'Invalid request origin.' });
  }
  const token = extractUserSessionToken(req);
  const current = token ? await authStore.getUserBySessionToken(token).catch(() => null) : null;
  if (!current) {
    return res.status(401).json({ error: 'Sign in required.' });
  }
  const rawName = typeof req.body?.displayName === 'string' ? req.body.displayName.replace(/\s+/g, ' ').trim() : '';
  if (!rawName || rawName.length > 32) {
    return res.status(400).json({ error: 'Display name must be between 1 and 32 characters.' });
  }
  const targetNorm = normalizePlayerName(rawName);
  for (const room of rooms.values()) {
    const seated = (room.players || []).find(p => p.userId === current.id && !p.hasLeft);
    if (!seated) continue;
    const conflict = (room.players || []).some(p =>
      p.id !== seated.id && !p.hasLeft && normalizePlayerName(p.name) === targetNorm
    );
    if (conflict) {
      return res.status(409).json({
        error: `"${rawName}" is already taken at table "${room.id}". Please choose another display name.`
      });
    }
  }

  const updated = await authStore.updateDisplayName(current.id, rawName);
  for (const room of rooms.values()) {
    renameSeatedAccountInRoom(room, current.id, updated.displayName, { broadcast: true });
  }
  return res.json({ user: updated });
});

app.get('/api/auth/chips-history', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = extractUserSessionToken(req);
  const current = token ? await authStore.getUserBySessionToken(token).catch(() => null) : null;
  if (!current) {
    return res.status(401).json({ error: 'Sign in required.' });
  }
  const history = await authStore.getChipHistory(current.id, 30);
  return res.json({ user: current, history });
});

function hasValidSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (req.headers['x-requested-with']) return true;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (!host) return false;
  try {
    return new URL(String(origin)).host.toLowerCase() === host;
  } catch (_) {
    return false;
  }
}

app.get('/api/tournaments/paused', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = extractUserSessionToken(req);
  const current = token ? await authStore.getUserBySessionToken(token).catch(() => null) : null;
  if (!current) {
    return res.status(401).json({ error: 'Sign in required.' });
  }
  await cleanupExpiredPausedTournaments().catch(() => {});
  const tournaments = await authStore.listPausedTournamentsForUser(current.id);
  return res.json({ tournaments });
});

app.post('/api/tournaments/paused/:roomId/end', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!hasValidSameOrigin(req)) {
    return res.status(403).json({ error: 'Cross-origin request rejected.' });
  }
  const token = extractUserSessionToken(req);
  const current = token ? await authStore.getUserBySessionToken(token).catch(() => null) : null;
  if (!current) {
    return res.status(401).json({ error: 'Sign in required.' });
  }
  const roomId = String(req.params.roomId || '').trim().toUpperCase().slice(0, 64);
  if (!roomId) {
    return res.status(400).json({ error: 'Room code is required.' });
  }
  const existing = await authStore.getPausedTournament(roomId);
  if (!existing) {
    return res.status(404).json({ error: 'Saved table not found or already resumed.' });
  }
  if (!existing.hostUserId || existing.hostUserId !== current.id) {
    return res.status(403).json({ error: 'Only the host can end and delete this saved table.' });
  }
  // Atomically delete first so concurrent calls can never double-refund the pot
  const removed = await authStore.deletePausedTournament(roomId);
  if (!removed) {
    return res.status(404).json({ error: 'Saved table was already ended or resumed.' });
  }
  const state = removed.state || {};
  const isTourney = Boolean(state.rules?.eliminationEnabled);
  const modeLabel = isTourney ? 'tournament' : 'table';
  let refundedPotAmt = 0;
  if (state.tournamentPotActive && !state.tournamentPotAwarded && Number(state.tournamentPot) > 0 && Array.isArray(state.tournamentPotContributors) && state.tournamentPotContributors.length > 0) {
    const r = await authStore.refundTournamentPot({
      roomId,
      contributions: state.tournamentPotContributors,
      reason: `Saved ${modeLabel} ${roomId} ended by ${current.displayName} — Tournament Pot refund`
    });
    refundedPotAmt = r.refundedTotal || 0;
  }
  const liveRoom = rooms.get(roomId);
  if (liveRoom && liveRoom.status === 'PAUSED') {
    const closeMsg = refundedPotAmt > 0
      ? `${current.displayName} ended the saved ${modeLabel}. Tournament Pot (${refundedPotAmt} Chips) was refunded to players.`
      : `${current.displayName} ended the saved ${modeLabel}.`;
    (liveRoom.players || []).forEach(p => {
      if (p.ws && p.ws.readyState === WebSocket.OPEN) {
        try { p.ws.send(JSON.stringify({ type: 'ROOM_CLOSED', message: closeMsg })); } catch (_) {}
      }
    });
    clearRoomTimers(liveRoom);
    rooms.delete(roomId);
  }
  const freshUser = await authStore.getUserById(current.id).catch(() => current);
  return res.json({ ok: true, roomId, refundedPotAmt, user: freshUser });
});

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
  const modeStr = r.eliminationEnabled ? `${preset} · Tournament (${r.scoreLimit} cap)` : preset;
  const extras = [];
  if (!r.honorsEnabled) extras.push('No Honors');
  if (r.allowDoublesShow) extras.push(`Doubles ${r.dealtDoublesForShow}/${r.drawnDoublesForShow}`);
  if (r.allow3TunellasShow) extras.push('3-Tunellas');
  if (r.count3CardPureAsDeadwood) extras.push('3-Pure Penalty');
  if (!r.allowCancelDeclaration) extras.push('No Cancel Declare');
  const extrasText = extras.length > 0 ? ` • ${extras.join(', ')}` : '';
  const maxDwLabel = r.maxDeadwood ? `${r.maxDeadwood}` : 'No Cap';
  const decksLabel = isAutoDecks(r.decks)
    ? `Auto packs (max ${AUTO_MAX_PLAYERS}p, ${r.poochiesPerDeck} Poochie/deck)`
    : `${r.decks} decks (${r.poochiesPerDeck} Poochie/deck)`;
  return `${modeStr} • ${r.cardsPerPlayer} cards • ${decksLabel} • ${r.minPureSequences} Pure min • Max Penalty ${maxDwLabel} • Drops ${r.firstDrop}/${r.middleDrop}/${r.forfeitPenalty}${extrasText}`;
}

function getLiveGuestCounts() {
  let seatedNow = 0;
  let onlineNow = 0;
  for (const room of rooms.values()) {
    for (const p of room.players || []) {
      if (!p || p.hasLeft) continue;
      if (p.isGuest || !p.userId) {
        seatedNow += 1;
        if (p.ws && p.ws.readyState === WebSocket.OPEN) {
          onlineNow += 1;
        }
      }
    }
  }
  return { seatedNow, onlineNow };
}

function getLiveGuestPresenceByName() {
  const map = new Map();
  for (const room of rooms.values()) {
    for (const p of room.players || []) {
      if (!p || p.hasLeft) continue;
      if (!p.isGuest && p.userId) continue;
      const key = normalizePlayerName(p.name);
      if (!key) continue;
      const connected = Boolean(p.ws && p.ws.readyState === WebSocket.OPEN);
      const prev = map.get(key);
      if (!prev) {
        map.set(key, {
          name: String(p.name || '').trim() || 'Guest',
          roomId: room.id,
          status: room.status,
          connected,
          seatedCount: 1
        });
      } else {
        prev.seatedCount += 1;
        if (connected && !prev.connected) {
          prev.connected = true;
          prev.roomId = room.id;
          prev.status = room.status;
          prev.name = String(p.name || '').trim() || prev.name;
        }
      }
    }
  }
  return map;
}

async function buildDevRoomsSnapshot() {
  const now = Date.now();
  const persistedStats = await statsStore.getSnapshot();
  const liveGuests = getLiveGuestCounts();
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
        allowCancelDeclaration: r.allowCancelDeclaration,
        count3CardPureAsDeadwood: r.count3CardPureAsDeadwood,
        blockDiscardedJokerPickup: r.blockDiscardedJokerPickup,
        honorsEnabled: r.honorsEnabled,
        honors: {
          marriagePts: r.marriagePts,
          chourangiPts: r.chourangiPts,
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
      peakConcurrentTables: persistedStats.peakConcurrentTables,
      guests: {
        today: persistedStats.guests?.today || 0,
        lastWeek: persistedStats.guests?.lastWeek || 0,
        lastMonth: persistedStats.guests?.lastMonth || 0,
        total: persistedStats.guests?.total || 0,
        seatedNow: liveGuests.seatedNow,
        onlineNow: liveGuests.onlineNow
      },
      solo: {
        sessionsToday: persistedStats.solo?.sessionsToday || 0,
        sessionsWeek: persistedStats.solo?.sessionsWeek || 0,
        sessionsMonth: persistedStats.solo?.sessionsMonth || 0,
        sessionsTotal: persistedStats.solo?.sessionsTotal || 0,
        handsTotal: persistedStats.solo?.handsTotal || 0,
        winsTotal: persistedStats.solo?.winsTotal || 0
      }
    },
    rooms: list
  };
}

async function buildDevUsersSnapshot() {
  const now = Date.now();
  const [dbUsers, statsSnapshot] = await Promise.all([
    authStore.listAllUsersForDev(),
    statsStore.getSnapshot()
  ]);
  const liveGuests = getLiveGuestCounts();
  const livePresenceByUserId = new Map();

  for (const room of rooms.values()) {
    const r = sanitizeRules(room.rules || DEFAULT_RULES);
    for (const p of room.players || []) {
      if (!p?.userId || p.hasLeft) continue;
      const connected = Boolean(p.ws && p.ws.readyState === WebSocket.OPEN);
      const prev = livePresenceByUserId.get(p.userId);
      if (!prev || (connected && !prev.connected)) {
        livePresenceByUserId.set(p.userId, {
          roomId: room.id,
          status: room.status,
          connected,
          isChipsTable: Boolean(r.isChipsTable),
          isTournament: Boolean(r.eliminationEnabled)
        });
      }
    }
  }

  let totalChips = 0;
  let totalSessionsPlayed = 0;
  let totalGamesPlayed = 0;
  let totalGamesWon = 0;
  let onlineUsers = 0;

  const users = dbUsers.map((u) => {
    const liveRoom = livePresenceByUserId.get(u.id) || null;
    if (liveRoom?.connected) onlineUsers += 1;
    totalChips += u.chips || 0;
    totalSessionsPlayed += u.sessionsPlayed || 0;
    totalGamesPlayed += u.handsPlayed || 0;
    totalGamesWon += u.handsWon || 0;
    return {
      ...u,
      liveRoom
    };
  });

  const liveGuestByName = getLiveGuestPresenceByName();
  const seenGuestKeys = new Set();
  const guestsByName = (statsSnapshot.guests?.byName || []).map((entry) => {
    const key = entry.isUnnamed ? '' : normalizePlayerName(entry.name);
    if (key) seenGuestKeys.add(key);
    const live = key ? liveGuestByName.get(key) : null;
    return {
      ...entry,
      liveRoom: live
        ? {
            roomId: live.roomId,
            status: live.status,
            connected: live.connected,
            seatedCount: live.seatedCount
          }
        : null
    };
  });
  for (const [key, live] of liveGuestByName.entries()) {
    if (seenGuestKeys.has(key)) continue;
    guestsByName.push({
      name: live.name,
      isUnnamed: false,
      joins: live.seatedCount,
      roomsCount: 1,
      lastRoom: live.roomId,
      lastSeen: new Date(now).toISOString(),
      liveRoom: {
        roomId: live.roomId,
        status: live.status,
        connected: live.connected,
        seatedCount: live.seatedCount
      }
    });
  }
  guestsByName.sort((a, b) => {
    const aLive = a.liveRoom ? (a.liveRoom.connected ? 2 : 1) : 0;
    const bLive = b.liveRoom ? (b.liveRoom.connected ? 2 : 1) : 0;
    if (b.joins !== a.joins) return b.joins - a.joins;
    if (bLive !== aLive) return bLive - aLive;
    const ta = a.lastSeen ? Date.parse(a.lastSeen) || 0 : 0;
    const tb = b.lastSeen ? Date.parse(b.lastSeen) || 0 : 0;
    return tb - ta;
  });

  return {
    serverTime: now,
    persisted: authStore.isPersisted(),
    totals: {
      totalUsers: users.length,
      onlineUsers,
      totalChips,
      totalSessionsPlayed,
      totalGamesPlayed,
      totalGamesWon
    },
    guests: {
      today: statsSnapshot.guests?.today || 0,
      lastWeek: statsSnapshot.guests?.lastWeek || 0,
      lastMonth: statsSnapshot.guests?.lastMonth || 0,
      total: statsSnapshot.guests?.total || 0,
      seatedNow: liveGuests.seatedNow,
      onlineNow: liveGuests.onlineNow,
      byName: guestsByName
    },
    solo: {
      sessionsToday: statsSnapshot.solo?.sessionsToday || 0,
      sessionsWeek: statsSnapshot.solo?.sessionsWeek || 0,
      sessionsMonth: statsSnapshot.solo?.sessionsMonth || 0,
      sessionsTotal: statsSnapshot.solo?.sessionsTotal || 0,
      handsTotal: statsSnapshot.solo?.handsTotal || 0,
      winsTotal: statsSnapshot.solo?.winsTotal || 0,
      byName: Array.isArray(statsSnapshot.solo?.byName) ? statsSnapshot.solo.byName : []
    },
    users
  };
}

function recordRoomSessionParticipants(room) {
  if (!room) return;
  if (!(room._countedSessionUserIds instanceof Set)) {
    room._countedSessionUserIds = new Set();
  }
  const activeUserIds = (room.players || [])
    .filter(p => p && !p.hasLeft && !p.isGuest && p.userId && !p.isEliminated && p._inCurrentHand !== false)
    .map(p => p.userId);
  if (activeUserIds.length === 0) return;

  const newSessionIds = [];
  for (const uid of activeUserIds) {
    if (!room._countedSessionUserIds.has(uid)) {
      room._countedSessionUserIds.add(uid);
      newSessionIds.push(uid);
    }
  }
  void authStore.recordUsersActivity({
    incrementSessionForUserIds: newSessionIds,
    touchLastPlayedUserIds: activeUserIds
  }).catch((err) => {
    console.error('[auth-db] Failed to record room session activity:', err?.message || 'Unknown error');
  });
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

app.get('/api/dev/users', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!isDevRequestAuthenticated(req)) {
    return res.status(401).json({ error: 'Unauthorized. Sign in with your developer passcode.' });
  }
  try {
    return res.json(await buildDevUsersSnapshot());
  } catch (err) {
    console.error('Failed to build dev users snapshot:', err?.message || 'Unknown error');
    return res.status(500).json({ error: 'Failed to load users snapshot.' });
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
    // Paused/saved tables are persisted in DB until 14-day expiry: drop only the idle in-memory copy without refunding
    if (room.status === 'PAUSED') {
      clearRoomTimers(room);
      rooms.delete(room.id);
      return;
    }
    // Auto-save idle ROUND_OVER tables (unfinished) so groups never lose their scoreboard or seats
    if (room.status === 'ROUND_OVER' && !room.tournamentFinished && !room._savingPaused) {
      void pauseAndSaveRoom(room, { pausedByName: 'Auto-saved (idle 1 hr)', autoSaved: true })
        .catch(err => {
          console.error('[saved-table] Auto-save failed on inactivity timeout:', room.id, err?.message || err);
          if (!rooms.has(room.id) || rooms.get(room.id) !== room) return;
          if (room.tournamentPotActive && !room.tournamentPotAwarded && room.tournamentPot > 0 && Array.isArray(room.tournamentPotContributors) && room.tournamentPotContributors.length > 0) {
            void refundRoomTournamentPot(room, `Table "${room.id}" inactivity timeout — Tournament Pot refund`).catch(() => {});
          }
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
        });
      return;
    }
    if (room.tournamentPotActive && !room.tournamentPotAwarded && room.tournamentPot > 0 && Array.isArray(room.tournamentPotContributors) && room.tournamentPotContributors.length > 0) {
      void refundRoomTournamentPot(room, `Table "${room.id}" inactivity timeout — Tournament Pot refund`).catch(() => {});
    }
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

function isRoomHost(room, playerId, authUser = null) {
  if (!room) return false;
  if (room.creatorId && playerId && room.creatorId === playerId) return true;
  if (room.creatorUserId && authUser?.id && room.creatorUserId === authUser.id) return true;
  return !room.creatorId && !room.creatorUserId;
}

function getLateJoinStartingPoints(room) {
  if (!room || !room.rules?.eliminationEnabled) return 0;
  let highest = 0;
  const activePlayers = (room.players || []).filter(p => p && !p.isEliminated && !p.hasLeft);
  for (const p of activePlayers) {
    const sc = room.sessionScores?.[normalizePlayerName(p.name)];
    const pts = Math.max(0, Number(sc?.points) || 0);
    if (pts > highest) highest = pts;
  }
  return highest;
}

function isLateJoinWindow(room) {
  if (!room || !room.hasStarted) return false;
  if (room.rules?.eliminationEnabled) {
    return Boolean(!room.tournamentFinished && (room.status === 'ROUND_OVER' || room.status === 'PAUSED'));
  }
  return room.status === 'ROUND_OVER';
}

function getPublicPendingJoinRequests(room) {
  if (!room || !(room.pendingJoinRequests instanceof Map) || room.pendingJoinRequests.size === 0) {
    return [];
  }
  const startingPoints = getLateJoinStartingPoints(room);
  return Array.from(room.pendingJoinRequests.values()).map(req => ({
    id: req.id,
    name: req.playerName,
    isGuest: req.isGuest !== false,
    startingPoints,
    buyInChips: Number(req.buyInChips) || 0,
    isTournament: Boolean(room.rules?.eliminationEnabled),
    requestedAt: req.requestedAt || Date.now()
  }));
}

function clearPendingJoinRequests(room, message) {
  if (!room || !(room.pendingJoinRequests instanceof Map) || room.pendingJoinRequests.size === 0) {
    return;
  }
  const list = Array.from(room.pendingJoinRequests.values());
  room.pendingJoinRequests.clear();
  for (const req of list) {
    if (typeof req.onCleared === 'function') req.onCleared();
    if (req.ws && req.ws.readyState === WebSocket.OPEN) {
      try {
        req.ws.send(JSON.stringify({
          type: 'LATE_JOIN_DECLINED',
          roomId: room.id,
          message: message || 'Your join request is no longer active.'
        }));
      } catch (_) {}
    }
  }
}

function summarizeServerHonorsDetails(details) {
  if (!details || typeof details !== 'object') return '';
  const bits = [];
  if (details.chourangis > 0) bits.push(`${details.chourangis} Chourangi`);
  if (details.marriages > 0) bits.push(`${details.marriages} Marriage${details.marriages > 1 ? 's' : ''}`);
  if (details.tiplus > 0) bits.push(`${details.tiplus} Pukka Joker${details.tiplus > 1 ? 's' : ''}`);
  if (details.poochies > 0) bits.push(`${details.poochies} Poochie${details.poochies > 1 ? 's' : ''}`);
  if (details.paplus > 0) bits.push(`${details.paplus} Paplu${details.paplus > 1 ? 's' : ''}`);
  if (details.tuplus > 0) bits.push(`${details.tuplus} Taplu${details.tuplus > 1 ? 's' : ''}`);
  return bits.slice(0, 2).join(', ');
}

function updateRoomSessionHighlights(room, resultPayload) {
  if (!room || !resultPayload) return;
  if (!room.sessionHighlights || typeof room.sessionHighlights !== 'object') {
    room.sessionHighlights = {
      handsRecorded: 0,
      topHonorsHand: null,
      biggestWin: null,
      lastWinner: null,
      lastSeenHandKey: null
    };
  }
  const hl = room.sessionHighlights;
  const handNum = Number(resultPayload.handNumber || room.handNumber || 1) || 1;
  const winnerName = String(resultPayload.winnerName || '').trim();
  const honorsTotal = Number(resultPayload.winnerMaal?.total || 0);
  const key = `${room.id}_${handNum}_${resultPayload.winnerId || winnerName}_${honorsTotal}`;
  if (hl.lastSeenHandKey === key) return;
  hl.lastSeenHandKey = key;
  hl.handsRecorded = Math.max(Number(hl.handsRecorded || 0) + 1, handNum);

  const summary = summarizeServerHonorsDetails(resultPayload.winnerMaal?.details);
  if (winnerName && honorsTotal > 0 && (!hl.topHonorsHand || honorsTotal > hl.topHonorsHand.pts)) {
    hl.topHonorsHand = {
      playerName: winnerName,
      pts: honorsTotal,
      handNumber: handNum,
      summary: summary || 'Honors haul'
    };
  }
  const winnerResult = Array.isArray(resultPayload.results)
    ? resultPayload.results.find(r => r && (r.playerId === resultPayload.winnerId || r.name === winnerName))
    : null;
  const winChips = Number(winnerResult?.chipsDelta || 0);
  const opponentsHaul = Array.isArray(resultPayload.results)
    ? resultPayload.results.reduce((acc, r) => {
      if (!r || r.name === winnerName || (resultPayload.winnerId && r.playerId === resultPayload.winnerId)) return acc;
      return acc + Math.max(0, Number(r.maalOwed ?? r.honorsOwed ?? 0)) + Math.max(0, Number(r.deadwood ?? r.drop ?? 0));
    }, 0)
    : 0;
  if (winnerName && opponentsHaul > 0 && (!hl.biggestWin || opponentsHaul > hl.biggestWin.pts)) {
    hl.biggestWin = {
      playerName: winnerName,
      pts: opponentsHaul,
      chipsDelta: winChips,
      handNumber: handNum
    };
  }
  if (winnerName) {
    hl.lastWinner = { name: winnerName, handNumber: handNum, honorsPts: honorsTotal };
  }
}

function serializePausedTournament(room, meta = {}) {
  const rConfig = sanitizeRules(room.rules || DEFAULT_RULES);
  const creatorPlayer = (room.players || []).find(p => p && p.id === room.creatorId) || null;
  const hostUserId = room.creatorUserId || creatorPlayer?.userId || null;
  const hostName = room.creatorName || creatorPlayer?.name || null;
  const seatedPlayers = (room.players || []).filter(p => p && !p.hasLeft);
  const playerUserIds = Array.from(new Set(seatedPlayers.map(p => p.userId).filter(Boolean)));
  const cleanSessionScores = {};
  Object.entries(room.sessionScores || {}).forEach(([k, sc]) => {
    if (sc && typeof sc === 'object') cleanSessionScores[k] = { ...sc };
  });
  const pausedByName = meta.pausedByName || room.pausedByName || null;
  return {
    hostUserId,
    hostName,
    playerUserIds,
    state: {
      id: room.id,
      creatorId: room.creatorId || null,
      creatorName: hostName,
      creatorUserId: hostUserId,
      createdAt: room.createdAt || Date.now(),
      startedAt: room.startedAt || Date.now(),
      pausedByName,
      rules: rConfig,
      handNumber: Number(room.handNumber) || 1,
      starterIndex: Number(room.starterIndex) || 0,
      dealerId: room.dealerId || null,
      winnerId: room.winnerId || null,
      winnerName: room.winnerName || null,
      tournamentBuyIn: Number(room.tournamentBuyIn) || 0,
      tournamentPot: Number(room.tournamentPot) || 0,
      tournamentPotActive: Boolean(room.tournamentPotActive),
      tournamentPotAwarded: Boolean(room.tournamentPotAwarded),
      tournamentPotContributors: Array.isArray(room.tournamentPotContributors)
        ? room.tournamentPotContributors.map(c => ({ userId: c.userId, name: c.name, amount: Math.max(0, Math.floor(Number(c.amount) || 0)) }))
        : [],
      sessionScores: cleanSessionScores,
      sessionHighlights: room.sessionHighlights ? JSON.parse(JSON.stringify(room.sessionHighlights)) : null,
      lastRoundResult: room.lastRoundResult ? JSON.parse(JSON.stringify(room.lastRoundResult)) : null,
      players: seatedPlayers.map(p => ({
        id: p.id,
        name: p.name,
        userId: p.userId || null,
        isGuest: p.isGuest !== false,
        chips: p.userId && Number.isFinite(Number(p.chips)) ? Number(p.chips) : null,
        isEliminated: Boolean(p.isEliminated),
        hasLeft: false
      }))
    }
  };
}

function hydratePausedTournament(rec) {
  const st = rec?.state || {};
  const rConfig = sanitizeRules(st.rules || DEFAULT_RULES);
  const isTourney = Boolean(rConfig.eliminationEnabled);
  const players = (Array.isArray(st.players) ? st.players : []).map(p => ({
    id: p.id,
    name: p.name,
    userId: p.userId || null,
    isGuest: p.isGuest !== false,
    chips: p.userId && Number.isFinite(Number(p.chips)) ? Number(p.chips) : null,
    hand: [],
    hasDropped: false,
    hasForfeited: false,
    isFreeScoot: false,
    dropType: null,
    dropPenalty: 0,
    isGrouped: false,
    isEliminated: Boolean(p.isEliminated),
    hasLeft: false,
    _inCurrentHand: false,
    turnsTaken: 0,
    readyForNextHand: false,
    ws: null
  }));
  return {
    id: rec.roomId,
    status: 'PAUSED',
    hasStarted: true,
    hasPickedUpInHand: false,
    creatorId: st.creatorId || players[0]?.id || null,
    creatorName: st.creatorName || rec.hostName || players[0]?.name || null,
    creatorUserId: st.creatorUserId || rec.hostUserId || null,
    createdAt: st.createdAt || Date.now(),
    startedAt: st.startedAt || Date.now(),
    handStartedAt: null,
    lastActivityAt: Date.now(),
    pausedAt: rec.pausedAt || new Date().toISOString(),
    pausedByName: st.pausedByName || null,
    expiresAt: rec.expiresAt || new Date(Date.now() + PAUSED_TOURNAMENT_TTL_MS).toISOString(),
    rules: rConfig,
    players,
    deck: [],
    discardPile: [],
    cutCard: null,
    turnIndex: 0,
    turnStage: 'WAITING',
    handNumber: Number(st.handNumber ?? rec.handNumber) || 1,
    starterIndex: Number(st.starterIndex) || 0,
    dealerId: st.dealerId || null,
    winnerId: st.winnerId || null,
    winnerName: st.winnerName || null,
    tournamentFinished: false,
    tournamentWinnerId: null,
    tournamentWinnerName: null,
    tournamentBuyIn: Number(st.tournamentBuyIn) || 0,
    tournamentPot: Number(st.tournamentPot ?? rec.tournamentPot) || 0,
    tournamentPotActive: Boolean(st.tournamentPotActive),
    tournamentPotAwarded: Boolean(st.tournamentPotAwarded),
    tournamentPotContributors: Array.isArray(st.tournamentPotContributors) ? [...st.tournamentPotContributors] : [],
    sessionScores: (st.sessionScores && typeof st.sessionScores === 'object') ? { ...st.sessionScores } : {},
    sessionHighlights: (st.sessionHighlights && typeof st.sessionHighlights === 'object') ? JSON.parse(JSON.stringify(st.sessionHighlights)) : null,
    lastRoundResult: st.lastRoundResult || null,
    lastAction: `${isTourney ? 'Tournament' : 'Table'} paused after Hand #${Number(st.handNumber ?? rec.handNumber) || 1}. Waiting for players to resume.`,
    _countedSessionUserIds: new Set(players.map(p => p.userId).filter(Boolean)),
    _countedGuestNames: new Set(players.filter(p => !p.userId).map(p => normalizePlayerName(p.name)))
  };
}

async function pauseAndSaveRoom(room, { pausedByName = null, autoSaved = false } = {}) {
  if (!room || room._savingPaused) return null;
  room._savingPaused = true;
  try {
    const isTourney = Boolean(room.rules?.eliminationEnabled);
    const modeTitle = isTourney ? 'Tournament' : 'Table';
    const expiresAtDate = new Date(Date.now() + PAUSED_TOURNAMENT_TTL_MS);
    const snapshot = serializePausedTournament(room, { pausedByName });
    await authStore.savePausedTournament({
      roomId: room.id,
      hostUserId: snapshot.hostUserId,
      hostName: snapshot.hostName,
      isChipsTable: Boolean(room.rules?.isChipsTable),
      tournamentPot: Number(room.tournamentPot) || 0,
      handNumber: Number(room.handNumber) || 1,
      playerUserIds: snapshot.playerUserIds,
      state: snapshot.state,
      expiresAt: expiresAtDate
    });
    const potMsg = room.tournamentPotActive && !room.tournamentPotAwarded && Number(room.tournamentPot) > 0
      ? ` Buy-In pot (${Number(room.tournamentPot).toLocaleString()} Chips) stays safely frozen.`
      : '';
    const whoBit = autoSaved
      ? ' after 1 hour idle'
      : (pausedByName ? ` by ${pausedByName}` : '');
    const pausedMsg = `⏸️ ${modeTitle} "${room.id}" saved${whoBit} after Hand #${room.handNumber || 1}.${potMsg} Rejoin anytime within 14 days using code "${room.id}".`;
    (room.players || []).forEach(p => {
      if (p.ws && p.ws.readyState === WebSocket.OPEN) {
        try {
          p.ws.send(JSON.stringify({
            type: 'TOURNAMENT_PAUSED',
            roomId: room.id,
            handNumber: Number(room.handNumber) || 1,
            potAmount: Number(room.tournamentPot) || 0,
            isTournament: isTourney,
            autoSaved: Boolean(autoSaved),
            pausedByName: pausedByName || null,
            expiresAt: expiresAtDate.toISOString(),
            message: pausedMsg
          }));
        } catch (_) {}
      }
    });
    clearPendingJoinRequests(room, `${modeTitle} "${room.id}" was paused & saved. Rejoin with code "${room.id}" to request a seat while paused.`);
    clearRoomTimers(room);
    rooms.delete(room.id);
    return { expiresAtDate, pausedMsg };
  } finally {
    room._savingPaused = false;
  }
}

let _cleanupPausedInFlight = null;
async function cleanupExpiredPausedTournaments() {
  if (_cleanupPausedInFlight) return _cleanupPausedInFlight;
  _cleanupPausedInFlight = (async () => {
    const expiredList = await authStore.popExpiredPausedTournaments();
    for (const rec of expiredList) {
      const st = rec?.state || {};
      const isTourney = Boolean(st.rules?.eliminationEnabled);
      const modeLabel = isTourney ? 'tournament' : 'table';
      const liveRoom = rooms.get(rec.roomId);
      if (liveRoom && liveRoom.status === 'PAUSED') {
        (liveRoom.players || []).forEach(p => {
          if (p.ws && p.ws.readyState === WebSocket.OPEN) {
            try {
              p.ws.send(JSON.stringify({
                type: 'ROOM_CLOSED',
                reason: 'paused_expired',
                message: `Saved ${modeLabel} "${rec.roomId}" expired after 14 days.${st.tournamentPotActive && !st.tournamentPotAwarded && Number(st.tournamentPot) > 0 ? ' Buy-In Pot was refunded.' : ''}`
              }));
            } catch (_) {}
          }
        });
        clearRoomTimers(liveRoom);
        rooms.delete(rec.roomId);
      }
      if (st.tournamentPotActive && !st.tournamentPotAwarded && Number(st.tournamentPot) > 0 && Array.isArray(st.tournamentPotContributors) && st.tournamentPotContributors.length > 0) {
        await authStore.refundTournamentPot({
          roomId: rec.roomId,
          contributions: st.tournamentPotContributors,
          reason: `Saved ${modeLabel} ${rec.roomId} expired after 14 days — Buy-In Pot refund`
        }).catch(err => {
          console.error('[paused-tournament] Failed to refund expired pot:', rec.roomId, err?.message || 'Unknown error');
        });
      }
    }
  })().finally(() => {
    _cleanupPausedInFlight = null;
  });
  return _cleanupPausedInFlight;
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
  const activePlayerCount = Math.max(2, (room.players || []).filter(p => p && !p.isEliminated && !p.hasLeft).length);
  if (!room.deck || !Array.isArray(room.deck)) room.deck = createDeck(rConfig, activePlayerCount);
  while (player.hand.length < handTarget) {
    if (room.deck.length === 0) {
      recycleDiscardIntoStock(room);
      if (room.deck.length === 0) {
        room.deck = createDeck(rConfig, activePlayerCount);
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
    creatorUserId: room.creatorUserId || null,
    pausedAt: room.pausedAt || null,
    pausedByName: room.pausedByName || null,
    expiresAt: room.expiresAt || null,
    sessionHighlights: room.sessionHighlights || null,
    maxPlayers: getMaxPlayersForRules(rConfig),
    resolvedDecks: resolveDeckCount(rConfig, Math.max(2, (room.players || []).filter(p => p && !p.isEliminated && !p.hasLeft).length)),
    rules: rConfig,
    winnerId: room.winnerId || null,
    winnerName: room.winnerName || null,
    tournamentFinished: Boolean(room.tournamentFinished),
    tournamentWinnerId: room.tournamentWinnerId || null,
    tournamentWinnerName: room.tournamentWinnerName || null,
    tournamentBuyIn: (rConfig.isChipsTable && rConfig.eliminationEnabled) ? getTournamentBuyInChips(rConfig) : 0,
    tournamentPot: Number(room.tournamentPot) || 0,
    tournamentPotActive: Boolean(room.tournamentPotActive),
    tournamentPotAwarded: Boolean(room.tournamentPotAwarded),
    canLateJoin: Boolean(
      isLateJoinWindow(room) &&
      (room.players || []).filter(p => p && !p.hasLeft).length < getMaxPlayersForRules(rConfig)
    ),
    highestActiveScore: rConfig.eliminationEnabled ? getLateJoinStartingPoints(room) : 0,
    pendingJoinRequests: getPublicPendingJoinRequests(room),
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
      isGuest: p.isGuest !== false,
      userId: p.userId || null,
      chips: p.userId && Number.isFinite(Number(p.chips)) ? Number(p.chips) : null,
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
        yourMaal: room.cutCard ? calculateMaal(getHonorEligibleHand(p), room.cutCard, room.rules || DEFAULT_RULES) : null,
        yourUser: p.userId ? {
          id: p.userId,
          displayName: p.name,
          chips: Number.isFinite(Number(p.chips)) ? Number(p.chips) : null
        } : null
      }));
    }
  });
}

function getTournamentBuyInChips(rules) {
  const rCfg = sanitizeRules(rules || DEFAULT_RULES);
  return Math.max(1, convertPointsToChips(rCfg.scoreLimit, rCfg.pointsPerChip, rCfg.chipRounding));
}

function honorsToChips(honorPoints, rules) {
  const rCfg = sanitizeRules(rules || DEFAULT_RULES);
  return convertPointsToChips(honorPoints, rCfg.honorsPerChip, rCfg.chipRounding);
}

function penaltyPointsToChips(penaltyPoints, rules) {
  const rCfg = sanitizeRules(rules || DEFAULT_RULES);
  return convertPointsToChips(penaltyPoints, rCfg.pointsPerChip, rCfg.chipRounding);
}

function pointsAndHonorsToChips(penaltyPoints, honorPoints, rules) {
  return Math.max(0, penaltyPointsToChips(penaltyPoints, rules) + honorsToChips(honorPoints, rules));
}

async function collectRoomTournamentPot(room, poolPlayers) {
  const rConfig = sanitizeRules(room?.rules || DEFAULT_RULES);
  if (!room || !rConfig.isChipsTable || !rConfig.eliminationEnabled) {
    return { ok: true, potAmount: 0, buyInChips: 0 };
  }
  const pool = Array.isArray(poolPlayers) ? poolPlayers : [];
  const buyInChips = getTournamentBuyInChips(rConfig);

  for (const pl of pool) {
    if (pl.userId) {
      const freshUser = await authStore.getUserById(pl.userId).catch(() => null);
      if (freshUser) pl.chips = freshUser.chips;
    }
  }

  const guests = pool.filter(pl => pl.isGuest || !pl.userId);
  if (guests.length > 0) {
    return {
      ok: false,
      message: `Chips Tournament requires all players to be signed in (${guests.map(g => g.name).join(', ')}).`
    };
  }

  const shortPlayers = pool.filter(pl => (Number(pl.chips) || 0) < buyInChips);
  if (shortPlayers.length > 0) {
    return {
      ok: false,
      message: `Tournament buy-in is ${buyInChips} Chips (${rConfig.scoreLimit} limit ÷ ${rConfig.pointsPerChip} pts/Chip). Insufficient Chips for: ${shortPlayers.map(p => `${p.name} (${p.chips ?? 0})`).join(', ')}.`
    };
  }

  const potRes = await authStore.collectTournamentPot({
    roomId: room.id,
    buyInChips,
    userIds: pool.map(p => p.userId)
  });

  room.sessionScores = room.sessionScores || {};
  pool.forEach(p => {
    if (p.userId && potRes.balancesByUserId[p.userId] !== undefined) {
      p.chips = potRes.balancesByUserId[p.userId];
    }
    const scoreKey = normalizePlayerName(p.name);
    if (!room.sessionScores[scoreKey]) {
      room.sessionScores[scoreKey] = {
        id: p.id,
        name: p.name,
        userId: p.userId || null,
        isGuest: false,
        handsPlayed: 0,
        handsWon: 0,
        points: 0,
        honors: 0,
        maal: 0,
        totalScore: 0,
        chipsNet: 0,
        chipsBalance: p.chips ?? null,
        isEliminated: false,
        eliminatedInHand: null
      };
    }
    const sc = room.sessionScores[scoreKey];
    sc.chipsNet = (sc.chipsNet || 0) - buyInChips;
    if (p.chips !== undefined && p.chips !== null) sc.chipsBalance = p.chips;
  });

  room.tournamentBuyIn = buyInChips;
  room.tournamentPot = potRes.potAmount;
  room.tournamentPotContributors = pool.map(p => ({ userId: p.userId, name: p.name, amount: buyInChips }));
  room.tournamentPotActive = true;
  room.tournamentPotAwarded = false;

  return { ok: true, potAmount: potRes.potAmount, buyInChips };
}

async function awardRoomTournamentPot(room, champion, handNumber = null) {
  const rConfig = sanitizeRules(room?.rules || DEFAULT_RULES);
  if (!room || !rConfig.isChipsTable || !rConfig.eliminationEnabled) return 0;
  if (!room.tournamentPotActive || room.tournamentPotAwarded || (Number(room.tournamentPot) || 0) <= 0) return 0;
  if (!champion || !champion.userId) return 0;

  const potAmt = Math.max(0, Math.floor(Number(room.tournamentPot) || 0));
  const awardRes = await authStore.awardTournamentPot({
    roomId: room.id,
    winnerUserId: champion.userId,
    potAmount: potAmt,
    handNumber
  });

  if (awardRes.awardedAmount > 0) {
    if (awardRes.balancesByUserId[champion.userId] !== undefined) {
      champion.chips = awardRes.balancesByUserId[champion.userId];
    }
    const champKey = normalizePlayerName(champion.name);
    const sc = room.sessionScores?.[champKey];
    if (sc) {
      sc.chipsNet = (sc.chipsNet || 0) + awardRes.awardedAmount;
      if (champion.chips !== undefined && champion.chips !== null) sc.chipsBalance = champion.chips;
    }
    room.tournamentPotAwarded = true;
  }
  return awardRes.awardedAmount || 0;
}

async function refundRoomTournamentPot(room, reason = null) {
  if (!room || !room.tournamentPotActive || room.tournamentPotAwarded) return 0;
  const potAmt = Math.max(0, Math.floor(Number(room.tournamentPot) || 0));
  const contribs = Array.isArray(room.tournamentPotContributors) ? [...room.tournamentPotContributors] : [];
  if (potAmt <= 0 || contribs.length === 0) return 0;

  room.tournamentPotActive = false;
  room.tournamentPot = 0;
  room.tournamentPotContributors = [];
  room.tournamentPotAwarded = false;

  const res = await authStore.refundTournamentPot({
    roomId: room.id,
    contributions: contribs,
    reason
  });

  contribs.forEach(c => {
    const pl = (room.players || []).find(p => p.userId === c.userId);
    if (pl && res.balancesByUserId[c.userId] !== undefined) {
      pl.chips = res.balancesByUserId[c.userId];
    }
    const sc = Object.values(room.sessionScores || {}).find(s => s && s.userId === c.userId);
    if (sc) {
      sc.chipsNet = (sc.chipsNet || 0) + c.amount;
      if (res.balancesByUserId[c.userId] !== undefined) sc.chipsBalance = res.balancesByUserId[c.userId];
    }
  });
  return res.refundedTotal || 0;
}

async function finalizeRound(userRoom) {
  if (!userRoom || userRoom.status === 'ROUND_OVER' || userRoom._finalizingRound) return;
  userRoom._finalizingRound = true;
  userRoom.status = 'ROUND_OVER';
  userRoom.turnStage = 'WAITING';
  if (userRoom.groupingTimer) {
    clearTimeout(userRoom.groupingTimer);
    userRoom.groupingTimer = null;
  }

  try {
    const rConfig = sanitizeRules(userRoom.rules || DEFAULT_RULES);
    const winner = userRoom.players.find(p => p.id === userRoom.winnerId) || userRoom.players[0];
    const winnerMaal = calculateMaal(getHonorEligibleHand(winner), userRoom.cutCard, rConfig);

    userRoom.sessionScores = userRoom.sessionScores || {};
    // Paying losers: only active participants in this hand (excluding spectators/rejoiners not dealt in, winner, and Free Scoots)
    const handParticipants = userRoom.players.filter(pl => pl._inCurrentHand === true || (!pl.isEliminated && pl._inCurrentHand !== false));
    const getSettleHand = (pl) => (Array.isArray(pl?.hand) && pl.hand.length > 0)
      ? pl.hand
      : (Array.isArray(pl?._finalHandSnapshot) ? pl._finalHandSnapshot : []);
    const isDoublesFreeGame = (pl) => Boolean(
      pl &&
      pl.id !== winner.id &&
      !pl.hasDropped &&
      !pl.hasForfeited &&
      rConfig.allowDoublesShow &&
      countDoubles(getSettleHand(pl)).count >= rConfig.freeGameDrawnDoubles
    );
    const payingLosersCount = handParticipants.filter(
      pl => pl.id !== winner.id && !pl.isFreeScoot && pl.dropType !== 'FREE_SCOOT' && !isDoublesFreeGame(pl)
    ).length;

    const isChipsTournament = Boolean(rConfig.isChipsTable && rConfig.eliminationEnabled);
    const honorsChipsEach = rConfig.isChipsTable ? honorsToChips(winnerMaal.total, rConfig) : 0;

    const chipDeductions = [];
    const results = userRoom.players.map(p => {
      // Ensure player session entry exists keyed by normalized player name
      const scoreKey = (p.name || '').trim().toLowerCase();
      if (!userRoom.sessionScores[scoreKey]) {
        userRoom.sessionScores[scoreKey] = {
          id: p.id,
          name: p.name,
          userId: p.userId || null,
          isGuest: p.isGuest !== false,
          handsPlayed: 0,
          handsWon: 0,
          points: 0,
          honors: 0,
          maal: 0,
          totalScore: 0,
          chipsNet: 0,
          chipsBalance: p.userId && Number.isFinite(Number(p.chips)) ? Number(p.chips) : null,
          isEliminated: Boolean(p.isEliminated),
          eliminatedInHand: null
        };
      }
      const sc = userRoom.sessionScores[scoreKey];
      sc.name = p.name;
      sc.id = p.id;
      if (p.userId) {
        sc.userId = p.userId;
        sc.isGuest = false;
      }
      p.readyForNextHand = false;

      // Players eliminated earlier or who rejoined mid-hand were not dealt cards and do not owe or play
      if ((p.isEliminated && !p._inCurrentHand) || p._inCurrentHand === false) {
        return {
          playerId: p.id,
          userId: p.userId || null,
          scoreKey,
          name: p.name,
          status: p.isEliminated ? 'ELIMINATED' : 'SITTING_OUT',
          points: 0,
          chipsDelta: 0,
          potWon: 0,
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
          playerId: p.id,
          userId: p.userId || null,
          scoreKey,
          name: p.name,
          status: 'WINNER',
          points: 0,
          maalCollected: netMaalDisplay,
          honorsCollected: netMaalDisplay,
          chipsDelta: 0,
          potWon: 0,
          net: !rConfig.honorsEnabled
            ? 'Won hand (0 penalty pts • Honors off)'
            : (payingLosersCount > 0
              ? `Won + collects ${winnerMaal.total} Honors from each paying loser (+${netMaalDisplay} pts)`
              : `Won (all opponents Free Scoot / Free Game, 0 Honors collected)`)
        };
      }
      if (p.hasDropped) {
        if (p.isFreeScoot || p.dropType === 'FREE_SCOOT') {
          if (!alreadySettled) {
            sc.honors = sc.maal;
          }
          return {
            playerId: p.id,
            userId: p.userId || null,
            scoreKey,
            name: p.name,
            status: 'DROPPED',
            points: 0,
            dropPenalty: 0,
            maalOwed: 0,
            honorsOwed: 0,
            chipsDelta: 0,
            potWon: 0,
            net: 'Free Scoot / Free Game (0 pts & 0 Honors owed)'
          };
        }
        const defaultDropPts = p.dropType === 'MIDDLE_DROP' ? (rConfig.middleDrop ?? 70) : (rConfig.firstDrop ?? 30);
        const drop = p.dropPenalty || (p.hasForfeited ? (rConfig.forfeitPenalty ?? 100) : defaultDropPts);
        const totalPay = drop + winnerMaal.total;
        const owedChips = rConfig.isChipsTable
          ? (isChipsTournament ? honorsChipsEach : pointsAndHonorsToChips(drop, winnerMaal.total, rConfig))
          : 0;
        if (!alreadySettled) {
          sc.points += drop;
          sc.maal -= winnerMaal.total;
          sc.honors = sc.maal;
          sc.totalScore -= totalPay;
          if (rConfig.isChipsTable && p.userId && owedChips > 0) {
            chipDeductions.push({
              playerId: p.id,
              userId: p.userId,
              owedChips,
              reason: isChipsTournament
                ? `Table ${userRoom.id} Hand #${userRoom.handNumber || 1} Honors (${winnerMaal.total} pts → ${owedChips} Chips)`
                : `Table ${userRoom.id} Hand #${userRoom.handNumber || 1} (${drop} ${p.hasForfeited ? 'forfeit' : 'drop'} + ${winnerMaal.total} Honors)`
            });
          }
        }
        return {
          playerId: p.id,
          userId: p.userId || null,
          scoreKey,
          name: p.name,
          status: p.hasForfeited ? 'FORFEITED' : 'DROPPED',
          points: totalPay,
          dropPenalty: drop,
          maalOwed: winnerMaal.total,
          honorsOwed: winnerMaal.total,
          chipsDelta: -owedChips,
          potWon: 0,
          net: !rConfig.honorsEnabled
            ? `Pays ${drop} ${p.hasForfeited ? 'forfeit' : 'drop'} pts`
            : (isChipsTournament
              ? `Pays ${drop} ${p.hasForfeited ? 'forfeit' : 'drop'} pts to limit + ${winnerMaal.total} Honors`
              : `Pays ${totalPay} pts (${drop} ${p.hasForfeited ? 'forfeit' : 'drop'} + ${winnerMaal.total} winner Honors)`)
        };
      }

      if (isDoublesFreeGame(p)) {
        const dCount = countDoubles(getSettleHand(p)).count;
        if (!alreadySettled) {
          sc.honors = sc.maal;
        }
        return {
          playerId: p.id,
          userId: p.userId || null,
          scoreKey,
          name: p.name,
          status: 'LOST',
          isFreeScoot: true,
          isFreeGame: true,
          deadwood: 0,
          points: 0,
          dropPenalty: 0,
          maalOwed: 0,
          honorsOwed: 0,
          chipsDelta: 0,
          potWon: 0,
          net: `Free Game (${dCount} Doubles • 0 pts & 0 Honors owed)`
        };
      }

      // Only auto-arrange on timeout if the player never submitted groups during GROUPING
      if (!p.isGrouped && !p.hasDropped && (!Array.isArray(p.declaredGroups) || p.declaredGroups.length === 0)) {
        p.declaredGroups = autoArrangeHandToGroups(p.hand, userRoom.cutCard, rConfig);
      }

      const deadwood = calculateGroupedDeadwood(p.declaredGroups, p.hand, userRoom.cutCard, rConfig);
      const totalPay = deadwood + winnerMaal.total;
      const owedChips = rConfig.isChipsTable
        ? (isChipsTournament ? honorsChipsEach : pointsAndHonorsToChips(deadwood, winnerMaal.total, rConfig))
        : 0;
      if (!alreadySettled) {
        sc.points += deadwood;
        sc.maal -= winnerMaal.total;
        sc.honors = sc.maal;
        sc.totalScore -= totalPay;
        if (rConfig.isChipsTable && p.userId && owedChips > 0) {
          chipDeductions.push({
            playerId: p.id,
            userId: p.userId,
            owedChips,
            reason: isChipsTournament
              ? `Table ${userRoom.id} Hand #${userRoom.handNumber || 1} Honors (${winnerMaal.total} pts → ${owedChips} Chips)`
              : `Table ${userRoom.id} Hand #${userRoom.handNumber || 1} (${deadwood} deadwood + ${winnerMaal.total} Honors)`
          });
        }
      }
      return {
        playerId: p.id,
        userId: p.userId || null,
        scoreKey,
        name: p.name,
        status: 'LOST',
        deadwood,
        maalOwed: winnerMaal.total,
        honorsOwed: winnerMaal.total,
        chipsDelta: -owedChips,
        potWon: 0,
        net: !rConfig.honorsEnabled
          ? `Pays ${deadwood} deadwood pts`
          : (isChipsTournament
            ? `Pays ${deadwood} deadwood pts to limit + ${winnerMaal.total} Honors`
            : `Pays ${totalPay} pts (${deadwood} deadwood + ${winnerMaal.total} winner Honors)`)
      };
    });

    // Atomic Chips Settlement for Chips Tables (In Tournament mode: Honors ONLY, 0-summed & rounded down)
    const participantUserIds = handParticipants.map(pl => pl.userId).filter(Boolean);
    if (rConfig.isChipsTable) {
      try {
        const settlement = await authStore.settleChipsHand({
          roomId: userRoom.id,
          handNumber: userRoom.handNumber || 1,
          winnerUserId: winner?.userId || null,
          deductions: chipDeductions,
          participantUserIds
        });
        userRoom.players.forEach(p => {
          if (p.userId && settlement.balancesByUserId[p.userId] !== undefined) {
            p.chips = settlement.balancesByUserId[p.userId];
          }
        });
        results.forEach(r => {
          if (!r.userId) return;
          const delta = settlement.deltasByUserId[r.userId] ?? 0;
          const balanceAfter = settlement.balancesByUserId[r.userId];
          r.chipsDelta = delta;
          if (balanceAfter !== undefined) r.chipsAfter = balanceAfter;
          const sc = userRoom.sessionScores[r.scoreKey];
          if (sc) {
            sc.chipsNet = (sc.chipsNet || 0) + delta;
            if (balanceAfter !== undefined) sc.chipsBalance = balanceAfter;
          }
          if (r.status === 'WINNER') {
            if (isChipsTournament) {
              r.net = delta > 0
                ? `Won +${delta} Honors Chips (${payingLosersCount} opponent${payingLosersCount === 1 ? '' : 's'}, ${winnerMaal.total} Honors → ${honorsChipsEach} Chips each)`
                : (winnerMaal.total > 0
                  ? `Won hand (+0 Honors Chips — ${winnerMaal.total} Honors)`
                  : `Won hand (+0 Honors Chips)`);
            } else {
              r.net = delta > 0
                ? (!rConfig.honorsEnabled
                  ? `Won +${delta} Chips (${payingLosersCount} opponent${payingLosersCount === 1 ? '' : 's'})`
                  : `Won +${delta} Chips (${payingLosersCount} opponent${payingLosersCount === 1 ? '' : 's'}, ${winnerMaal.total} Honors each)`)
                : `Won hand (+0 Chips collected)`;
            }
          } else if (r.status === 'LOST' || r.status === 'DROPPED' || r.status === 'FORFEITED') {
            const absLoss = Math.abs(delta);
            const chipTag = isChipsTournament ? 'Honors Chips' : 'Chips';
            r.net = `${r.net} • ${delta < 0 ? `-${absLoss}` : '0'} ${chipTag}`;
          }
        });
      } catch (err) {
        console.error('[chips] Atomic Chips settlement failed:', err?.message || 'Unknown error');
      }
    } else if (participantUserIds.length > 0) {
      try {
        await authStore.recordUsersActivity({
          participantUserIds,
          winnerUserId: winner?.userId || null
        });
      } catch (err) {
        console.error('[auth-db] Friendly hand activity update failed:', err?.message || 'Unknown error');
      }
    }

    // Tournament Elimination Check: cumulative penalty points (excluding Honors) strictly exceeding scoreLimit
    const newlyEliminated = [];
    let tournamentPotAwardedNow = 0;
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
        if (isChipsTournament && userRoom.tournamentPot > 0 && !userRoom.tournamentPotAwarded) {
          tournamentPotAwardedNow = await awardRoomTournamentPot(userRoom, champion, userRoom.handNumber || 1);
          const champRes = results.find(r => r.playerId === champion.id);
          if (champRes && tournamentPotAwardedNow > 0) {
            champRes.potWon = tournamentPotAwardedNow;
            champRes.chipsAfter = champion.chips;
          }
        }
        userRoom.lastAction = tournamentPotAwardedNow > 0
          ? `🏆 ${champion.name} wins the Tournament & collects the 🪙 ${tournamentPotAwardedNow.toLocaleString()} Chips Pot!`
          : `🏆 ${champion.name} wins the Tournament as the last player standing!`;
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
      const isFreeGame = isDoublesFreeGame(pl);
      const isFreeScootOrGame = Boolean(pl.isFreeScoot || pl.dropType === 'FREE_SCOOT' || isFreeGame);
      return {
        name: pl.name,
        id: pl.id,
        hasDropped: Boolean(pl.hasDropped),
        hasForfeited: Boolean(pl.hasForfeited),
        isEliminated: Boolean(pl.isEliminated),
        dropType: pl.dropType || null,
        dropPenalty: pl.dropPenalty || 0,
        isFreeScoot: isFreeScootOrGame,
        isFreeGame: Boolean(isFreeGame),
        isGrouped: Boolean(pl.isGrouped),
        isWinner: pl.id === winner.id,
        hand: handCards,
        finalDiscard: pl.finalDiscard || null,
        groups: pl.declaredGroups || [],
        maal: calculateMaal(getHonorEligibleHand(pl), userRoom.cutCard, rConfig),
        deadwood: isFreeScootOrGame ? 0 : pl.hasDropped ? (pl.dropPenalty || (pl.dropType === 'MIDDLE_DROP' ? rConfig.middleDrop : rConfig.firstDrop)) : (pl.id === winner.id ? 0 : calculateGroupedDeadwood(pl.declaredGroups, handCards, userRoom.cutCard, rConfig)),
        deadwoodCardIds: (isFreeScootOrGame || pl.hasDropped || pl.id === winner.id) ? [] : getDeadwoodCards(pl.declaredGroups, handCards, userRoom.cutCard, rConfig).map(c => c.id)
      };
    });

    const resultPayload = {
      type: 'SHOW_RESULT',
      winnerId: winner.id,
      winnerName: winner.name,
      winnerMaal,
      chipsSettled: Boolean(rConfig.isChipsTable),
      honorsOnlyChips: isChipsTournament,
      honorsChipsEach,
      tournamentBuyIn: Number(userRoom.tournamentBuyIn) || (isChipsTournament ? getTournamentBuyInChips(rConfig) : 0),
      tournamentPot: Number(userRoom.tournamentPot) || 0,
      tournamentPotAwarded: Boolean(userRoom.tournamentPotAwarded),
      tournamentPotAmount: Number(userRoom.tournamentPot) || 0,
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
    updateRoomSessionHighlights(userRoom, resultPayload);

    userRoom.players.forEach(p => {
      if (p.ws && p.ws.readyState === WebSocket.OPEN) {
        p.ws.send(JSON.stringify({
          ...resultPayload,
          yourUser: p.userId ? {
            id: p.userId,
            displayName: p.name,
            chips: Number.isFinite(Number(p.chips)) ? Number(p.chips) : null
          } : null
        }));
      }
    });

    broadcastRoom(userRoom);
  } finally {
    userRoom._finalizingRound = false;
  }
}

async function advanceTurn(room) {
  const activePlayers = room.players.filter(p => !p.hasDropped && !p.isEliminated);
  if (activePlayers.length <= 1 && room.players.length > 1) {
    const soleWinner = activePlayers[0] || room.players.find(p => !p.isEliminated) || room.players[0];
    room.winnerId = soleWinner.id;
    room.winnerName = soleWinner.name;
    await finalizeRound(room);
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
  room.creatorUserId = nextCreator ? (nextCreator.userId || null) : null;
}

function dealNextHand(room) {
  if (!room.players.length) return;
  clearPendingJoinRequests(room, `The next hand started at "${room.id}". Please try requesting to join again after this hand finishes.`);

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

  const deck = createDeck(room.rules || DEFAULT_RULES, survivingPlayers.length);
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
        deck.push(...createDeck(room.rules || DEFAULT_RULES, survivingPlayers.length));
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
    deck.push(...createDeck(room.rules || DEFAULT_RULES, survivingPlayers.length));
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
  recordRoomSessionParticipants(room);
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

wss.on('connection', (ws, req) => {
  let userRoom = null;
  let playerId = null;
  let socketAuthUser = null;
  let pendingLateJoinRoomId = null;
  let pendingLateJoinId = null;
  const upgradeCookies = parseCookies(req);
  const upgradeSessionToken = typeof upgradeCookies[USER_SESSION_COOKIE] === 'string' && /^[a-f0-9]{64}$/i.test(upgradeCookies[USER_SESSION_COOKIE])
    ? upgradeCookies[USER_SESSION_COOKIE]
    : null;

  // Heartbeat ping to keep remote connections alive every 15s
  const pingInterval = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.ping();
      } catch (e) {}
    }
  }, 15000);

  ws.on('message', async (raw) => {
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
        const authToken = (typeof data.authToken === 'string' && /^[a-f0-9]{64}$/i.test(data.authToken))
          ? data.authToken
          : upgradeSessionToken;
        const authUser = authToken ? await authStore.getUserBySessionToken(authToken).catch(() => null) : null;
        if (ws.readyState !== WebSocket.OPEN) return;
        socketAuthUser = authUser;

        const roomId = (data.roomId || 'ROOM-1').trim().toUpperCase() || 'ROOM-1';
        const rawPlayerName = typeof data.playerName === 'string'
          ? data.playerName.trim()
          : (authUser?.displayName || '');
        if (!rawPlayerName) {
          ws.send(JSON.stringify({
            type: 'NAME_REQUIRED',
            message: 'Please enter your name before joining a table.'
          }));
          return;
        }
        const playerName = rawPlayerName.slice(0, 32);
        const normalizedName = normalizePlayerName(playerName);
        const fromSessionStorage = Boolean(data.fromSessionStorage);
        const isRejoin = Boolean(data.isRejoin);
        const intent = (data.intent === 'create' || data.intent === 'join') ? data.intent : null;
        let existingRoom = rooms.get(roomId);
        if (!existingRoom) {
          const pausedRec = await authStore.getPausedTournament(roomId).catch(() => null);
          if (pausedRec) {
            const expMs = Date.parse(pausedRec.expiresAt || 0) || 0;
            if (expMs > 0 && expMs <= Date.now()) {
              await cleanupExpiredPausedTournaments().catch(() => {});
            } else if (!isRejoin && intent === 'create') {
              const modeLabel = pausedRec.state?.rules?.eliminationEnabled ? 'tournament' : 'table';
              ws.send(JSON.stringify({
                type: 'ROOM_EXISTS',
                roomId,
                creatorName: pausedRec.hostName || null,
                message: `A saved ${modeLabel} "${roomId}" is using this room code${pausedRec.hostName ? ` (hosted by ${pausedRec.hostName})` : ''}. Switch to Join Table to resume it, or choose a different room code.`
              }));
              return;
            } else {
              const hydrated = hydratePausedTournament(pausedRec);
              rooms.set(roomId, hydrated);
              existingRoom = hydrated;
            }
          }
        }

        if (!isRejoin && intent === 'create' && existingRoom) {
          ws.send(JSON.stringify({
            type: 'ROOM_EXISTS',
            roomId,
            creatorName: existingRoom.creatorName || null,
            message: `Table "${roomId}" is already open${existingRoom.creatorName ? ` (hosted by ${existingRoom.creatorName})` : ''}. Switch to Join Table to enter it, or choose a different room code.`
          }));
          return;
        }
        if (!isRejoin && intent === 'join' && !existingRoom) {
          ws.send(JSON.stringify({
            type: 'ROOM_NOT_FOUND',
            roomId,
            message: `No active table found for code "${roomId}". Check the code or switch to Create Table to host a new table.`
          }));
          return;
        }

        const targetRules = existingRoom ? sanitizeRules(existingRoom.rules) : sanitizeRules(data.rules);

        if (targetRules.isChipsTable) {
          if (!authUser) {
            ws.send(JSON.stringify({
              type: 'AUTH_REQUIRED_CHIPS',
              roomId,
              isNewRoom: !existingRoom,
              message: existingRoom
                ? `Table "${roomId}" is a Chips Table (${targetRules.pointsPerChip} pts = 1 Chip). Please sign in with Google or Email to join. Guests can play Friendly Tables!`
                : `Chips Tables require a signed-in account. Sign in with Google or Email (new accounts start with ${STARTING_CHIPS.toLocaleString()} Chips!), or switch to a Friendly Table to play as Guest.`
            }));
            return;
          }
          const alreadySeatedAccount = existingRoom
            ? (existingRoom.players || []).some(p => p && p.userId === authUser.id)
            : false;
          const requiredMinChips = targetRules.eliminationEnabled ? getTournamentBuyInChips(targetRules) : 1;
          if (!alreadySeatedAccount && (authUser.chips || 0) < requiredMinChips) {
            ws.send(JSON.stringify({
              type: 'INSUFFICIENT_CHIPS',
              roomId,
              chips: authUser.chips || 0,
              message: targetRules.eliminationEnabled
                ? `This Chips Tournament requires a ${requiredMinChips}-Chip buy-in (${targetRules.scoreLimit} limit ÷ ${targetRules.pointsPerChip} pts/Chip). You have ${authUser.chips || 0} Chips.`
                : `You have 0 Chips remaining. Switch to a Friendly Table to keep playing.`
            }));
            return;
          }
        }

        if (!rooms.has(roomId)) {
          const createdNow = Date.now();
          rooms.set(roomId, {
            id: roomId,
            status: 'LOBBY',
            hasStarted: false,
            creatorId: null,
            creatorName: null,
            creatorUserId: null,
            createdAt: createdNow,
            startedAt: null,
            handStartedAt: null,
            lastActivityAt: createdNow,
            rules: targetRules,
            players: [],
            deck: [],
            discardPile: [],
            cutCard: null,
            turnIndex: 0,
            turnStage: 'WAITING',
            handNumber: 1,
            starterIndex: 0,
            sessionScores: {},
            _countedSessionUserIds: new Set(),
            _countedGuestNames: new Set()
          });
          statsStore.record({ tablesOpened: 1, concurrentTables: rooms.size });
        }

        userRoom = rooms.get(roomId);
        userRoom.sessionScores = userRoom.sessionScores || {};

        // 1. Reconnection Check: Require matching userId (if signed in) or playerId + name for active tabs (or disconnected seat recovery)
        const sameIdPlayer = data.playerId
          ? userRoom.players.find(p => p.id === data.playerId && normalizePlayerName(p.name) === normalizedName)
          : null;
        const sameAccountPlayer = authUser
          ? userRoom.players.find(p => p.userId === authUser.id)
          : null;
        const sameNamePlayer = userRoom.players.find(p => normalizePlayerName(p.name) === normalizedName);
        const returningSessionScore = userRoom.sessionScores[normalizedName] || null;

        let existingPlayer = null;
        if (sameAccountPlayer) {
          const hasLiveOtherSocket = Boolean(sameAccountPlayer.ws && sameAccountPlayer.ws !== ws && sameAccountPlayer.ws.readyState === WebSocket.OPEN);
          if (fromSessionStorage || !hasLiveOtherSocket) {
            existingPlayer = sameAccountPlayer;
          } else if (userRoom.rules?.isChipsTable) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: `Your account (${authUser.displayName}) is already seated at Chips Table "${roomId}" in another tab.`
            }));
            userRoom = null;
            return;
          }
        } else if (sameIdPlayer) {
          const hasLiveOtherSocket = Boolean(sameIdPlayer.ws && sameIdPlayer.ws !== ws && sameIdPlayer.ws.readyState === WebSocket.OPEN);
          if (fromSessionStorage || !hasLiveOtherSocket) {
            existingPlayer = sameIdPlayer;
          }
        } else if (sameNamePlayer && (!sameNamePlayer.ws || sameNamePlayer.ws.readyState !== WebSocket.OPEN)) {
          // Allow disconnected or accidentally-left player to reclaim their seat
          if (!sameNamePlayer.userId || (authUser && sameNamePlayer.userId === authUser.id)) {
            existingPlayer = sameNamePlayer;
          }
        }

        if (existingPlayer) {
          if (existingPlayer.ws && existingPlayer.ws !== ws) {
            try { existingPlayer.ws.close(); } catch (_) {}
          }
          existingPlayer.ws = ws;
          existingPlayer.hasLeft = false;
          if (authUser) {
            existingPlayer.userId = authUser.id;
            existingPlayer.isGuest = false;
            existingPlayer.chips = authUser.chips;
            if (playerName && normalizePlayerName(playerName) !== normalizePlayerName(existingPlayer.name)) {
              renameSeatedAccountInRoom(userRoom, authUser.id, playerName, { broadcast: false });
            } else if (authUser.displayName && existingPlayer.name !== playerName && existingPlayer.name !== authUser.displayName) {
              renameSeatedAccountInRoom(userRoom, authUser.id, authUser.displayName, { broadcast: false });
            }
          }
          playerId = existingPlayer.id;
          if (!userRoom.creatorId) {
            userRoom.creatorId = existingPlayer.id;
            userRoom.creatorName = existingPlayer.name;
            userRoom.creatorUserId = existingPlayer.userId || null;
          } else if (userRoom.creatorUserId && authUser && userRoom.creatorUserId === authUser.id) {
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
              yourUser: authUser ? {
                id: authUser.id,
                displayName: existingPlayer.name,
                chips: existingPlayer.chips
              } : null,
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
          const seatedCountNow = userRoom.players.filter(p => !p.hasLeft).length;
          const roomMaxNow = getMaxPlayersForRules(userRoom.rules || DEFAULT_RULES);

          if (isLateJoinWindow(userRoom)) {
            const isTourney = Boolean(userRoom.rules?.eliminationEnabled);
            const roomLabel = isTourney ? 'Tournament' : 'Table';
            if (seatedCountNow >= roomMaxNow) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: 'ROOM_FULL',
                  maxPlayers: roomMaxNow,
                  message: `${roomLabel} ${roomId} is full (maximum ${roomMaxNow} players allowed).`
                }));
              }
              userRoom = null;
              return;
            }
            const startingPoints = getLateJoinStartingPoints(userRoom);
            const rCfg = sanitizeRules(userRoom.rules || DEFAULT_RULES);
            const buyInChips = (rCfg.isChipsTable && isTourney) ? getTournamentBuyInChips(rCfg) : 0;
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                type: 'LATE_JOIN_TERMS',
                roomId,
                playerName: safeAttemptName,
                handNumber: Number(userRoom.handNumber) || 1,
                status: userRoom.status,
                isTournament: isTourney,
                startingPoints,
                scoreLimit: rCfg.scoreLimit,
                isChipsTable: Boolean(rCfg.isChipsTable),
                buyInChips,
                tournamentPot: Number(userRoom.tournamentPot) || 0,
                creatorName: userRoom.creatorName || 'Host',
                userChips: authUser ? Number(authUser.chips) || 0 : null
              }));
            }
            userRoom = null;
            return;
          }

          const isMidHandWaitable = Boolean((!userRoom.tournamentFinished) && (userRoom.status === 'PLAYING' || userRoom.status === 'GROUPING'));
          const midHandHint = isMidHandWaitable
            ? `A ${modeLabel} hand is currently in progress at table "${roomId}". You can request to join between hands once this hand finishes.`
            : `A ${modeLabel} has already started at table "${roomId}", so new players cannot join.\n\nPlease create a new table with a different room code and invite others to join you there.`;
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'GAME_IN_PROGRESS',
              roomId,
              isTournament: Boolean(userRoom.rules?.eliminationEnabled),
              message: midHandHint
            }));
          }
          const tableNoticeMsg = isMidHandWaitable
            ? `${safeAttemptName} tried to join ${modeLabel} "${roomId}" mid-hand and was asked to wait until this hand ends.`
            : `${safeAttemptName} tried to join table "${roomId}" but was rejected because the ${modeLabel} has already started. Close the table and re-enter if you want ${safeAttemptName} to join.`;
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
        const roomMaxPlayers = getMaxPlayersForRules(userRoom.rules || DEFAULT_RULES);
        if (seatedCount >= roomMaxPlayers) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'ROOM_FULL',
              maxPlayers: roomMaxPlayers,
              message: `Room ${roomId} is full (maximum ${roomMaxPlayers} players allowed).`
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
            userId: authUser ? authUser.id : null,
            isGuest: !authUser,
            handsPlayed: 0,
            handsWon: 0,
            points: 0,
            honors: 0,
            maal: 0,
            totalScore: 0,
            chipsNet: 0,
            chipsBalance: authUser ? authUser.chips : null,
            isEliminated: false,
            eliminatedInHand: null
          };
        } else {
          userRoom.sessionScores[scoreKey].id = playerId;
          userRoom.sessionScores[scoreKey].name = playerName;
          if (authUser) {
            userRoom.sessionScores[scoreKey].userId = authUser.id;
            userRoom.sessionScores[scoreKey].isGuest = false;
            userRoom.sessionScores[scoreKey].chipsBalance = authUser.chips;
          }
        }

        const wasEliminated = Boolean(userRoom.rules?.eliminationEnabled && userRoom.sessionScores[scoreKey]?.isEliminated);
        const joiningMidActiveHand = Boolean(isReturningSeat && (userRoom.status === 'PLAYING' || userRoom.status === 'GROUPING'));
        const newPlayer = {
          id: playerId,
          name: playerName,
          userId: authUser ? authUser.id : null,
          isGuest: !authUser,
          chips: authUser ? authUser.chips : null,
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
          userRoom.creatorUserId = newPlayer.userId || null;
        }
        if (isReturningSeat) {
          userRoom.lastAction = `${newPlayer.name} rejoined the table.`;
        } else if (!authUser) {
          if (!(userRoom._countedGuestNames instanceof Set)) {
            userRoom._countedGuestNames = new Set();
          }
          if (!userRoom._countedGuestNames.has(scoreKey)) {
            userRoom._countedGuestNames.add(scoreKey);
            statsStore.recordGuestJoin({ roomId, guestName: newPlayer.name });
          }
        }
        touchRoomActivity(userRoom);
        broadcastRoom(userRoom);
        if (isReturningSeat && userRoom.status === 'ROUND_OVER' && userRoom.lastRoundResult && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            ...userRoom.lastRoundResult,
            yourUser: authUser ? {
              id: authUser.id,
              displayName: newPlayer.name,
              chips: newPlayer.chips
            } : null,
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

      if (data.type === 'REQUEST_LATE_JOIN') {
        const authToken = (typeof data.authToken === 'string' && /^[a-f0-9]{64}$/i.test(data.authToken))
          ? data.authToken
          : upgradeSessionToken;
        const authUser = authToken ? await authStore.getUserBySessionToken(authToken).catch(() => null) : null;
        if (ws.readyState !== WebSocket.OPEN) return;
        socketAuthUser = authUser;

        const targetRoomId = String(data.roomId || '').trim().toUpperCase();
        let targetRoom = rooms.get(targetRoomId);
        if (!targetRoom) {
          const pausedRec = await authStore.getPausedTournament(targetRoomId).catch(() => null);
          if (pausedRec) {
            const expMs = Date.parse(pausedRec.expiresAt || 0) || 0;
            if (expMs <= 0 || expMs > Date.now()) {
              targetRoom = hydratePausedTournament(pausedRec);
              rooms.set(targetRoomId, targetRoom);
            }
          }
        }
        if (!targetRoom || !isLateJoinWindow(targetRoom)) {
          ws.send(JSON.stringify({
            type: 'LATE_JOIN_DECLINED',
            roomId: targetRoomId,
            message: 'This table is not currently between hands. Try again when the current hand finishes.'
          }));
          return;
        }
        const rawPlayerName = typeof data.playerName === 'string'
          ? data.playerName.trim()
          : (authUser?.displayName || '');
        if (!rawPlayerName) {
          ws.send(JSON.stringify({
            type: 'NAME_REQUIRED',
            message: 'Please enter your name before requesting to join.'
          }));
          return;
        }
        const rCfg = sanitizeRules(targetRoom.rules || DEFAULT_RULES);
        const isTourney = Boolean(rCfg.eliminationEnabled);
        const modeWord = isTourney ? 'tournament' : 'table';
        const modeTitle = isTourney ? 'Tournament' : 'Table';
        const reqPlayerName = rawPlayerName.slice(0, 32);
        const reqNormName = normalizePlayerName(reqPlayerName);
        if ((targetRoom.players || []).some(p => !p.hasLeft && normalizePlayerName(p.name) === reqNormName)) {
          ws.send(JSON.stringify({
            type: 'NAME_TAKEN',
            roomId: targetRoomId,
            attemptedName: reqPlayerName,
            message: `"${reqPlayerName}" is already seated at ${modeWord} "${targetRoomId}". Please choose a different name.`
          }));
          return;
        }
        const seatedCountNow = (targetRoom.players || []).filter(p => !p.hasLeft).length;
        const roomMaxNow = getMaxPlayersForRules(targetRoom.rules || DEFAULT_RULES);
        if (seatedCountNow >= roomMaxNow) {
          ws.send(JSON.stringify({
            type: 'ROOM_FULL',
            maxPlayers: roomMaxNow,
            message: `${modeTitle} ${targetRoomId} is full (maximum ${roomMaxNow} players allowed).`
          }));
          return;
        }
        const buyInChips = (rCfg.isChipsTable && isTourney) ? getTournamentBuyInChips(rCfg) : 0;
        if (rCfg.isChipsTable) {
          if (!authUser) {
            ws.send(JSON.stringify({
              type: 'AUTH_REQUIRED_CHIPS',
              roomId: targetRoomId,
              message: isTourney
                ? `Please sign in to request a seat in this Chips Tournament (${buyInChips} Chips Buy-In).`
                : `Please sign in to request a seat at this Chips Table.`
            }));
            return;
          }
          const minNeeded = isTourney ? buyInChips : 1;
          if ((Number(authUser.chips) || 0) < minNeeded) {
            ws.send(JSON.stringify({
              type: 'INSUFFICIENT_CHIPS',
              roomId: targetRoomId,
              chips: Number(authUser.chips) || 0,
              message: isTourney
                ? `This Chips Tournament requires a ${buyInChips}-Chip buy-in. You have ${Number(authUser.chips) || 0} Chips.`
                : `You have 0 Chips remaining. Switch to a Friendly Table to keep playing.`
            }));
            return;
          }
          if (buyInChips > 0 && data.acceptBuyIn !== true) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: `Please accept the ${buyInChips}-Chip buy-in before requesting a seat.`
            }));
            return;
          }
        }

        // Remove any prior pending request from this socket or user/name
        if (pendingLateJoinRoomId && pendingLateJoinId) {
          const prevRoom = rooms.get(pendingLateJoinRoomId);
          if (prevRoom?.pendingJoinRequests instanceof Map) {
            prevRoom.pendingJoinRequests.delete(pendingLateJoinId);
            broadcastRoom(prevRoom);
          }
        }
        if (!(targetRoom.pendingJoinRequests instanceof Map)) {
          targetRoom.pendingJoinRequests = new Map();
        }
        for (const [k, existingReq] of targetRoom.pendingJoinRequests.entries()) {
          if (existingReq.normalizedName === reqNormName || (authUser && existingReq.userId === authUser.id)) {
            targetRoom.pendingJoinRequests.delete(k);
            if (typeof existingReq.onCleared === 'function') existingReq.onCleared();
          }
        }

        const reqId = `lj_${Math.random().toString(36).substring(2, 10)}`;
        const startingPoints = getLateJoinStartingPoints(targetRoom);
        pendingLateJoinRoomId = targetRoom.id;
        pendingLateJoinId = reqId;
        targetRoom.pendingJoinRequests.set(reqId, {
          id: reqId,
          ws,
          playerName: reqPlayerName,
          normalizedName: reqNormName,
          userId: authUser ? authUser.id : null,
          isGuest: !authUser,
          chips: authUser ? Number(authUser.chips) || 0 : null,
          buyInChips,
          acceptedBuyIn: Boolean(buyInChips > 0 && data.acceptBuyIn === true),
          startingPoints,
          requestedAt: Date.now(),
          onApproved: (approvedRoom, newPlayerId, approvedAuthUser) => {
            pendingLateJoinRoomId = null;
            pendingLateJoinId = null;
            userRoom = approvedRoom;
            playerId = newPlayerId;
            socketAuthUser = approvedAuthUser;
          },
          onCleared: () => {
            pendingLateJoinRoomId = null;
            pendingLateJoinId = null;
          }
        });

        ws.send(JSON.stringify({
          type: 'LATE_JOIN_PENDING',
          requestId: reqId,
          roomId: targetRoom.id,
          playerName: reqPlayerName,
          startingPoints,
          buyInChips,
          isTournament: isTourney,
          creatorName: targetRoom.creatorName || 'Host',
          message: isTourney
            ? `Request sent to host (${targetRoom.creatorName || 'Host'}). You will start at ${startingPoints} pts${buyInChips > 0 ? ` with a ${buyInChips}-Chip buy-in` : ''} if approved.`
            : `Request sent to host (${targetRoom.creatorName || 'Host'}). You will be dealt into the next hand if approved.`
        }));

        const hostPlayer = (targetRoom.players || []).find(p => p && (
          (targetRoom.creatorId && p.id === targetRoom.creatorId) ||
          (targetRoom.creatorUserId && p.userId === targetRoom.creatorUserId)
        ));
        if (hostPlayer?.ws && hostPlayer.ws.readyState === WebSocket.OPEN) {
          hostPlayer.ws.send(JSON.stringify({
            type: 'TABLE_NOTICE',
            kind: 'late_join_request',
            roomId: targetRoom.id,
            playerName: reqPlayerName,
            message: isTourney
              ? `${reqPlayerName} wants to join tournament "${targetRoom.id}" starting at ${startingPoints} pts${buyInChips > 0 ? ` (+${buyInChips} Chips to pot)` : ''}.`
              : `${reqPlayerName} wants to join table "${targetRoom.id}" for the next hand.`
          }));
        }
        broadcastRoom(targetRoom);
        return;
      }

      if (data.type === 'CANCEL_LATE_JOIN') {
        const targetRoomId = String(data.roomId || pendingLateJoinRoomId || '').trim().toUpperCase();
        const targetRoom = rooms.get(targetRoomId);
        if (targetRoom?.pendingJoinRequests instanceof Map && pendingLateJoinId) {
          const req = targetRoom.pendingJoinRequests.get(pendingLateJoinId);
          if (req && req.ws === ws) {
            targetRoom.pendingJoinRequests.delete(pendingLateJoinId);
            broadcastRoom(targetRoom);
          }
        }
        pendingLateJoinRoomId = null;
        pendingLateJoinId = null;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'LATE_JOIN_CANCELLED',
            roomId: targetRoomId,
            message: 'Join request cancelled.'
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
        const nextRules = sanitizeRules(data.rules);
        if (nextRules.isChipsTable) {
          const guestSeated = userRoom.players.filter(p => !p.hasLeft && (p.isGuest || !p.userId));
          if (guestSeated.length > 0) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                type: 'INVALID_MOVE',
                message: `Cannot switch to a Chips Table while guest player(s) are seated (${guestSeated.map(g => g.name).join(', ')}). All players must sign in first.`
              }));
            }
            return;
          }
          const minNeeded = nextRules.eliminationEnabled ? getTournamentBuyInChips(nextRules) : 1;
          const shortSeated = userRoom.players.filter(p => !p.hasLeft && (p.chips ?? 0) < minNeeded);
          if (shortSeated.length > 0) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                type: 'INVALID_MOVE',
                message: nextRules.eliminationEnabled
                  ? `Cannot enable Chips Tournament (${minNeeded}-Chip buy-in) because ${shortSeated.map(g => `${g.name} (${g.chips ?? 0})`).join(', ')} has insufficient Chips.`
                  : `Cannot enable Chips Table because ${shortSeated.map(g => g.name).join(', ')} has 0 Chips.`
              }));
            }
            return;
          }
        }
        userRoom.rules = nextRules;
        userRoom.tournamentFinished = false;
        userRoom.tournamentWinnerId = null;
        userRoom.tournamentWinnerName = null;
        userRoom.tournamentPot = 0;
        userRoom.tournamentBuyIn = (nextRules.isChipsTable && nextRules.eliminationEnabled) ? getTournamentBuyInChips(nextRules) : 0;
        userRoom.tournamentPotActive = false;
        userRoom.tournamentPotAwarded = false;
        userRoom.tournamentPotContributors = [];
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
            userRoom.tournamentPotActive = false;
            userRoom.tournamentPotAwarded = false;
            userRoom.tournamentPot = 0;
            userRoom.tournamentPotContributors = [];
            if (userRoom.rules?.isChipsTable && userRoom.rules?.eliminationEnabled && pool.length >= 2) {
              const potInit = await collectRoomTournamentPot(userRoom, pool);
              if (!potInit.ok) {
                pool.forEach(pl => { pl.readyForNextHand = false; });
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: potInit.message }));
                }
                broadcastRoom(userRoom);
                return;
              }
            }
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
              if (userRoom.rules?.isChipsTable && userRoom.rules?.eliminationEnabled) {
                sc.chipsNet = sc.userId ? -Math.max(0, Number(userRoom.tournamentBuyIn) || 0) : 0;
              } else {
                sc.chipsNet = 0;
              }
            });
            userRoom.players.forEach(pl => { pl.isEliminated = false; });
            userRoom.handNumber = 0;
            userRoom.starterIndex = -1;
            userRoom.tournamentFinished = false;
            userRoom.tournamentWinnerId = null;
            userRoom.tournamentWinnerName = null;
            userRoom._countedSessionUserIds = new Set();
            dealNextHand(userRoom);
            if (userRoom.rules?.isChipsTable && userRoom.rules?.eliminationEnabled && userRoom.tournamentPot > 0) {
              userRoom.lastAction = `🏆 New Tournament started! Built 🪙 ${userRoom.tournamentPot.toLocaleString()} Chips Pot (${userRoom.tournamentBuyIn} Chips × ${pool.length} players).`;
            }
          }
        } else {
          const survivingReadyPool = userRoom.players.filter(x => !x.isEliminated && !x.hasLeft);
          const pool = survivingReadyPool.length > 0 ? survivingReadyPool : userRoom.players;
          const allReady = pool.length > 0 && pool.every(x => x.readyForNextHand);
          if (allReady) {
            if (userRoom.rules?.isChipsTable) {
              for (const pl of pool) {
                if (pl.userId) {
                  const freshUser = await authStore.getUserById(pl.userId).catch(() => null);
                  if (freshUser) pl.chips = freshUser.chips;
                }
              }
              const inActiveTournament = Boolean(userRoom.rules?.eliminationEnabled && userRoom.tournamentPotActive);
              if (!inActiveTournament) {
                const broke = pool.filter(pl => !pl.userId || (pl.chips ?? 0) <= 0);
                if (broke.length > 0) {
                  if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({
                      type: 'INVALID_MOVE',
                      message: `Cannot deal next hand at a Chips Table: ${broke.map(b => b.name).join(', ')} has 0 Chips.`
                    }));
                  }
                  broadcastRoom(userRoom);
                  return;
                }
              }
            }
            dealNextHand(userRoom);
          }
        }
        broadcastRoom(userRoom);
        return;
      }

      if (data.type === 'START_GAME' && userRoom.status === 'LOBBY') {
        if (userRoom.creatorId && userRoom.creatorId !== playerId) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: `Only ${userRoom.creatorName || 'the table creator'} (who created this table) can start the game.`
            }));
          }
          return;
        }
        if (userRoom.players.length < 2) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: 'At least 2 players are required to start the game. Share the room code so another player can join!'
            }));
          }
          return;
        }
        const rConfig = userRoom.rules || DEFAULT_RULES;
        const roomMaxPlayers = getMaxPlayersForRules(rConfig);
        if (userRoom.players.length > roomMaxPlayers) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: `Maximum ${roomMaxPlayers} players are allowed at a table${isAutoDecks(rConfig.decks) ? ' with Auto packs' : ''}.`
            }));
          }
          return;
        }

        const handTarget = rConfig.cardsPerPlayer || 21;
        const deck = createDeck(rConfig, userRoom.players.length);
        const minCardsNeeded = userRoom.players.length * handTarget + MIN_NON_HAND_CARDS;
        if (deck.length < minCardsNeeded) {
          const cardsPerPack = 52 + (rConfig.poochiesPerDeck ?? 1);
          const rawNeededPacks = Math.ceil(minCardsNeeded / cardsPerPack);
          const fixHint = rawNeededPacks > 6
            ? 'Switch Packs to Auto (up to 12 players) in Rules → Customize!'
            : `Increase Packs to ${rawNeededPacks} or choose Auto in Rules → Customize!`;
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: `${userRoom.players.length} players at ${handTarget} cards require at least ${rawNeededPacks} pack(s) (currently ${rConfig.decks} pack(s) = ${deck.length} cards). ${fixHint}`
            }));
          }
          return;
        }

        if (rConfig.isChipsTable) {
          if (rConfig.eliminationEnabled && !userRoom.tournamentPotActive) {
            const potInit = await collectRoomTournamentPot(userRoom, userRoom.players);
            if (!potInit.ok) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: potInit.message }));
              }
              return;
            }
          } else {
            for (const pl of userRoom.players) {
              if (pl.userId) {
                const freshUser = await authStore.getUserById(pl.userId).catch(() => null);
                if (freshUser) pl.chips = freshUser.chips;
              }
            }
            const invalidChipsPlayers = userRoom.players.filter(pl => pl.isGuest || !pl.userId || (!userRoom.tournamentPotActive && (pl.chips ?? 0) <= 0));
            if (invalidChipsPlayers.length > 0) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: 'INVALID_MOVE',
                  message: `Chips Table requires signed-in players with Chips > 0 (${invalidChipsPlayers.map(p => p.name).join(', ')}).`
                }));
              }
              return;
            }
          }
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
        if (rConfig.isChipsTable && rConfig.eliminationEnabled && userRoom.tournamentPot > 0) {
          userRoom.lastAction = `🏆 Tournament started! Built 🪙 ${userRoom.tournamentPot.toLocaleString()} Chips Pot (${userRoom.tournamentBuyIn} Chips × ${userRoom.players.length} players).`;
        }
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
        recordRoomSessionParticipants(userRoom);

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

          await advanceTurn(userRoom);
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
          await advanceTurn(userRoom);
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

          await advanceTurn(userRoom);
          broadcastRoom(userRoom);
        }
      }

      if (data.type === 'FORFEIT_DECLARATION' && isPlaying && isTurn && (userRoom.turnStage === 'DISCARD' || (userRoom.turnStage === 'DRAW' && activePlayer.turnsTaken === 0))) {
        const forfeitPts = userRoom.rules?.forfeitPenalty ?? 100;
        activePlayer.hasDropped = true;
        activePlayer.hasForfeited = true;
        activePlayer.dropType = 'FORFEIT';
        activePlayer.dropPenalty = forfeitPts;
        userRoom.lastAction = `${activePlayer.name} forfeited declaration (${forfeitPts} pts)`;
        await advanceTurn(userRoom);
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
          await advanceTurn(userRoom);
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
          await finalizeRound(userRoom);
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
              void finalizeRound(userRoom);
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
            await finalizeRound(userRoom);
          } else {
            broadcastRoom(userRoom);
          }
        }
      }

      if (data.type === 'PAUSE_TOURNAMENT' && userRoom) {
        if (userRoom.tournamentFinished) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: 'This tournament has already finished.' }));
          }
          return;
        }
        if (userRoom.status !== 'ROUND_OVER') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: 'Finish the current hand first before pausing and saving the table.' }));
          }
          return;
        }
        const pauser = (userRoom.players || []).find(p => p && p.id === playerId && !p.hasLeft && !p.isEliminated);
        if (!pauser) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: 'Only active seated players can pause and save the table.' }));
          }
          return;
        }
        try {
          await pauseAndSaveRoom(userRoom, { pausedByName: pauser.name || 'Player', autoSaved: false });
        } catch (err) {
          console.error('[paused-tournament] Failed to save table:', err?.message || 'Unknown error');
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: 'Could not save table right now. Please try again.' }));
          }
        }
        return;
      }

      if (data.type === 'RESUME_TOURNAMENT' && userRoom && userRoom.status === 'PAUSED') {
        const isTourney = Boolean(userRoom.rules?.eliminationEnabled);
        const modeLabel = isTourney ? 'tournament' : 'table';
        const modeTitle = isTourney ? 'Tournament' : 'Table';
        if (!isRoomHost(userRoom, playerId, socketAuthUser)) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: `Only ${userRoom.creatorName || 'the host'} can resume the ${modeLabel}.` }));
          }
          return;
        }
        const surviving = (userRoom.players || []).filter(p => p && !p.isEliminated && !p.hasLeft);
        const onlineSurviving = surviving.filter(p => p.ws && p.ws.readyState === WebSocket.OPEN);
        const offlineSurviving = surviving.filter(p => !p.ws || p.ws.readyState !== WebSocket.OPEN);
        if (onlineSurviving.length < 2) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: `At least 2 active players must be online to resume the ${modeLabel}.` }));
          }
          return;
        }
        if (offlineSurviving.length > 0 && !data.force) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: `Waiting for ${offlineSurviving.map(p => p.name).join(', ')} to come online before resuming.`
            }));
          }
          return;
        }
        // Atomically claim the saved snapshot so concurrent resume/end calls cannot race or double-refund
        const claimedForResume = await authStore.deletePausedTournament(userRoom.id).catch(() => null);
        if (!claimedForResume) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: `This saved ${modeLabel} was already resumed or ended.` }));
          }
          return;
        }
        for (const pl of onlineSurviving) {
          if (pl.userId) {
            const freshUser = await authStore.getUserById(pl.userId).catch(() => null);
            if (freshUser) pl.chips = freshUser.chips;
          }
        }
        userRoom.pausedAt = null;
        userRoom.pausedByName = null;
        userRoom.expiresAt = null;
        userRoom.status = 'ROUND_OVER';
        userRoom.lastAction = `▶️ ${modeTitle} resumed by ${userRoom.creatorName || 'Host'}!`;
        dealNextHand(userRoom);
        broadcastRoom(userRoom);
        return;
      }

      if (data.type === 'RESOLVE_LATE_JOIN' && userRoom) {
        if (!isRoomHost(userRoom, playerId, socketAuthUser)) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: `Only ${userRoom.creatorName || 'the host'} can approve or decline join requests.` }));
          }
          return;
        }
        if (!(userRoom.pendingJoinRequests instanceof Map)) return;
        const reqId = String(data.requestId || '');
        const req = userRoom.pendingJoinRequests.get(reqId);
        if (!req) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: 'That join request is no longer active.' }));
          }
          broadcastRoom(userRoom);
          return;
        }
        const rCfg = sanitizeRules(userRoom.rules || DEFAULT_RULES);
        const isTourney = Boolean(rCfg.eliminationEnabled);
        const modeWord = isTourney ? 'tournament' : 'table';
        const modeTitle = isTourney ? 'Tournament' : 'Table';
        const approve = Boolean(data.approve);
        if (!approve) {
          userRoom.pendingJoinRequests.delete(reqId);
          if (typeof req.onCleared === 'function') req.onCleared();
          if (req.ws && req.ws.readyState === WebSocket.OPEN) {
            req.ws.send(JSON.stringify({
              type: 'LATE_JOIN_DECLINED',
              roomId: userRoom.id,
              message: `The host declined your request to join ${modeWord} "${userRoom.id}".`
            }));
          }
          broadcastRoom(userRoom);
          return;
        }

        if (!isLateJoinWindow(userRoom)) {
          clearPendingJoinRequests(userRoom, `This ${modeWord} is no longer between hands.`);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: 'Players can only be added between hands or while paused.' }));
          }
          return;
        }
        if (!req.ws || req.ws.readyState !== WebSocket.OPEN) {
          userRoom.pendingJoinRequests.delete(reqId);
          if (typeof req.onCleared === 'function') req.onCleared();
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: `${req.playerName} disconnected before approval.` }));
          }
          broadcastRoom(userRoom);
          return;
        }
        const seatedCountNow = (userRoom.players || []).filter(p => !p.hasLeft).length;
        const roomMaxNow = getMaxPlayersForRules(userRoom.rules || DEFAULT_RULES);
        if (seatedCountNow >= roomMaxNow) {
          userRoom.pendingJoinRequests.delete(reqId);
          if (typeof req.onCleared === 'function') req.onCleared();
          req.ws.send(JSON.stringify({
            type: 'ROOM_FULL',
            maxPlayers: roomMaxNow,
            message: `${modeTitle} ${userRoom.id} is full (maximum ${roomMaxNow} players allowed).`
          }));
          broadcastRoom(userRoom);
          return;
        }
        if ((userRoom.players || []).some(p => !p.hasLeft && normalizePlayerName(p.name) === req.normalizedName)) {
          userRoom.pendingJoinRequests.delete(reqId);
          if (typeof req.onCleared === 'function') req.onCleared();
          req.ws.send(JSON.stringify({
            type: 'NAME_TAKEN',
            roomId: userRoom.id,
            message: `"${req.playerName}" is already seated at ${modeWord} "${userRoom.id}".`
          }));
          broadcastRoom(userRoom);
          return;
        }

        const buyInChips = (rCfg.isChipsTable && isTourney) ? getTournamentBuyInChips(rCfg) : 0;
        let freshAuthUser = null;
        if (buyInChips > 0) {
          if (!req.userId || !req.acceptedBuyIn) {
            userRoom.pendingJoinRequests.delete(reqId);
            if (typeof req.onCleared === 'function') req.onCleared();
            req.ws.send(JSON.stringify({
              type: 'LATE_JOIN_DECLINED',
              roomId: userRoom.id,
              message: `Buy-in consent (${buyInChips} Chips) is required to join this Chips Tournament.`
            }));
            broadcastRoom(userRoom);
            return;
          }
          try {
            const potRes = await authStore.collectTournamentPot({
              roomId: userRoom.id,
              buyInChips,
              userIds: [req.userId]
            });
            const updatedBal = potRes.balancesByUserId[req.userId];
            freshAuthUser = await authStore.getUserById(req.userId).catch(() => null);
            if (freshAuthUser && updatedBal !== undefined) freshAuthUser.chips = updatedBal;
            userRoom.tournamentBuyIn = buyInChips;
            userRoom.tournamentPot = (Number(userRoom.tournamentPot) || 0) + (Number(potRes.potAmount) || 0);
            if (!Array.isArray(userRoom.tournamentPotContributors)) userRoom.tournamentPotContributors = [];
            userRoom.tournamentPotContributors.push({
              userId: req.userId,
              name: req.playerName,
              amount: buyInChips
            });
            userRoom.tournamentPotActive = true;
            userRoom.tournamentPotAwarded = false;
          } catch (err) {
            userRoom.pendingJoinRequests.delete(reqId);
            if (typeof req.onCleared === 'function') req.onCleared();
            const errMsg = err?.code === 'INSUFFICIENT_POT_BUYIN'
              ? `${req.playerName} no longer has enough Chips for the ${buyInChips}-Chip buy-in.`
              : 'Could not collect buy-in right now. Please try again.';
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: errMsg }));
            }
            if (req.ws && req.ws.readyState === WebSocket.OPEN) {
              req.ws.send(JSON.stringify({ type: 'INSUFFICIENT_CHIPS', roomId: userRoom.id, message: errMsg }));
            }
            broadcastRoom(userRoom);
            return;
          }
        } else if (rCfg.isChipsTable) {
          freshAuthUser = req.userId ? await authStore.getUserById(req.userId).catch(() => null) : null;
          if (!freshAuthUser || (Number(freshAuthUser.chips) || 0) < 1) {
            userRoom.pendingJoinRequests.delete(reqId);
            if (typeof req.onCleared === 'function') req.onCleared();
            const errMsg = `${req.playerName} no longer has Chips to join this Chips Table.`;
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: errMsg }));
            }
            if (req.ws && req.ws.readyState === WebSocket.OPEN) {
              req.ws.send(JSON.stringify({ type: 'INSUFFICIENT_CHIPS', roomId: userRoom.id, message: errMsg }));
            }
            broadcastRoom(userRoom);
            return;
          }
        } else if (req.userId) {
          freshAuthUser = await authStore.getUserById(req.userId).catch(() => null);
        }

        const startingPoints = getLateJoinStartingPoints(userRoom);
        const newPlayerId = `p_${Math.random().toString(36).substring(2, 9)}`;
        const scoreKey = req.normalizedName;
        userRoom.sessionScores = userRoom.sessionScores || {};
        userRoom.sessionScores[scoreKey] = {
          id: newPlayerId,
          name: req.playerName,
          userId: req.userId || null,
          isGuest: req.isGuest !== false,
          handsPlayed: 0,
          handsWon: 0,
          points: startingPoints,
          honors: 0,
          maal: 0,
          totalScore: 0,
          chipsNet: buyInChips > 0 ? -buyInChips : 0,
          chipsBalance: freshAuthUser ? Number(freshAuthUser.chips) : (req.chips ?? null),
          isEliminated: false,
          eliminatedInHand: null,
          joinedMidTournament: isTourney,
          joinedLate: true,
          joinedAfterHand: Number(userRoom.handNumber) || 1
        };

        const newPlayer = {
          id: newPlayerId,
          name: req.playerName,
          userId: req.userId || null,
          isGuest: req.isGuest !== false,
          chips: freshAuthUser ? Number(freshAuthUser.chips) : (req.chips ?? null),
          hand: [],
          hasDropped: false,
          isFreeScoot: false,
          dropType: null,
          dropPenalty: 0,
          isGrouped: false,
          isEliminated: false,
          hasLeft: false,
          _inCurrentHand: false,
          turnsTaken: 0,
          readyForNextHand: false,
          ws: req.ws
        };
        userRoom.players.push(newPlayer);
        if (!req.userId) {
          if (!(userRoom._countedGuestNames instanceof Set)) userRoom._countedGuestNames = new Set();
          if (!userRoom._countedGuestNames.has(scoreKey)) {
            userRoom._countedGuestNames.add(scoreKey);
            statsStore.recordGuestJoin({ roomId: userRoom.id, guestName: req.playerName });
          }
        }
        userRoom.pendingJoinRequests.delete(reqId);
        if (typeof req.onApproved === 'function') {
          req.onApproved(userRoom, newPlayerId, freshAuthUser || (req.userId ? { id: req.userId, displayName: req.playerName, chips: newPlayer.chips } : null));
        }

        const potNote = buyInChips > 0 ? ` (+${buyInChips} Chips added to pot)` : '';
        userRoom.lastAction = isTourney
          ? `➕ ${req.playerName} joined the tournament starting at ${startingPoints} pts${potNote}.`
          : `➕ ${req.playerName} joined the table for the next hand.`;

        if (userRoom.status === 'PAUSED') {
          const snapshot = serializePausedTournament(userRoom);
          const expiresAtDate = userRoom.expiresAt ? new Date(userRoom.expiresAt) : new Date(Date.now() + PAUSED_TOURNAMENT_TTL_MS);
          await authStore.savePausedTournament({
            roomId: userRoom.id,
            hostUserId: snapshot.hostUserId,
            hostName: snapshot.hostName,
            isChipsTable: Boolean(userRoom.rules?.isChipsTable),
            tournamentPot: Number(userRoom.tournamentPot) || 0,
            handNumber: Number(userRoom.handNumber) || 1,
            playerUserIds: snapshot.playerUserIds,
            state: snapshot.state,
            expiresAt: expiresAtDate
          }).catch(err => {
            console.error('[paused-tournament] Failed to persist late joiner:', err?.message || err);
          });
        }

        touchRoomActivity(userRoom);
        if (req.ws && req.ws.readyState === WebSocket.OPEN) {
          req.ws.send(JSON.stringify({
            type: 'LATE_JOIN_APPROVED',
            roomId: userRoom.id,
            startingPoints,
            buyInChips,
            isTournament: isTourney,
            message: isTourney
              ? `Approved! Welcome to tournament "${userRoom.id}". You start at ${startingPoints} pts${buyInChips > 0 ? ` (${buyInChips} Chips added to the pot)` : ''} and will be dealt into Hand #${(Number(userRoom.handNumber) || 1) + 1}.`
              : `Approved! Welcome to table "${userRoom.id}". You will be dealt into Hand #${(Number(userRoom.handNumber) || 1) + 1}.`
          }));
        }
        broadcastRoom(userRoom);
        if (userRoom.status === 'ROUND_OVER' && userRoom.lastRoundResult && req.ws && req.ws.readyState === WebSocket.OPEN) {
          req.ws.send(JSON.stringify({
            ...userRoom.lastRoundResult,
            tournamentPot: Number(userRoom.tournamentPot) || 0,
            yourUser: freshAuthUser ? {
              id: freshAuthUser.id,
              displayName: newPlayer.name,
              chips: newPlayer.chips
            } : null,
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

      if (data.type === 'CLOSE_ROOM') {
        if (!isRoomHost(userRoom, playerId, socketAuthUser)) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'INVALID_MOVE',
              message: `Only ${userRoom.creatorName || 'the table creator'} (who created this table) can close the room.`
            }));
          }
          return;
        }
        if (userRoom.status === 'PAUSED') {
          const claimedForClose = await authStore.deletePausedTournament(userRoom.id).catch(() => null);
          if (!claimedForClose) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'INVALID_MOVE', message: 'This paused tournament was already ended or resumed.' }));
            }
            return;
          }
        }
        const closingPlayer = userRoom.players.find(p => p.id === playerId);
        const closingName = closingPlayer ? closingPlayer.name : 'A player';
        let refundedPotAmt = 0;
        if (userRoom.tournamentPotActive && !userRoom.tournamentPotAwarded && userRoom.tournamentPot > 0) {
          refundedPotAmt = await refundRoomTournamentPot(userRoom, `Table ${userRoom.id} closed by ${closingName} — Tournament Pot refund`);
        }
        const closeMsg = refundedPotAmt > 0
          ? `${closingName} closed the room. Tournament Pot (${refundedPotAmt} Chips) was refunded to players.`
          : `${closingName} closed the room.`;
        userRoom.players.forEach(p => {
          if (p.ws && p.ws.readyState === WebSocket.OPEN) {
            p.ws.send(JSON.stringify({
              type: 'ROOM_CLOSED',
              message: closeMsg
            }));
          }
        });
        clearPendingJoinRequests(userRoom, closeMsg);
        clearRoomTimers(userRoom);
        rooms.delete(userRoom.id);
        return;
      }

      if (data.type === 'LEAVE_SESSION') {
        const leavingPlayer = userRoom.players.find(p => p.id === playerId);
        if (!leavingPlayer) return;

        if (userRoom.status === 'PAUSED') {
          leavingPlayer.ws = null;
          const modeLabel = userRoom.rules?.eliminationEnabled ? 'tournament' : 'table';
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'SESSION_LEFT',
              message: `Left saved ${modeLabel} "${userRoom.id}". Your seat and scores remain safely saved for 14 days.`
            }));
          }
          broadcastRoom(userRoom);
          return;
        }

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
              await finalizeRound(userRoom);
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
                  if (userRoom.tournamentPotActive && !userRoom.tournamentPotAwarded && userRoom.tournamentPot > 0) {
                    await refundRoomTournamentPot(userRoom, `Table ${userRoom.id} Hand #1 cancelled before pickup — Tournament Pot refund`);
                  }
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
                  await finalizeRound(userRoom);
                } else {
                  userRoom.status = 'LOBBY';
                  broadcastRoom(userRoom);
                }
              }
            } else {
              if (isLeavingTurn) {
                await advanceTurn(userRoom);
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
            if (userRoom.tournamentPotActive && !userRoom.tournamentPotAwarded && userRoom.tournamentPot > 0) {
              await refundRoomTournamentPot(userRoom, `All players left Table ${userRoom.id} — Tournament Pot refund`);
            }
            clearRoomTimers(userRoom);
            rooms.delete(userRoom.id);
          } else if (userRoom.status === 'ROUND_OVER') {
            if (!userRoom.tournamentFinished && userRoom.rules?.eliminationEnabled && userRoom.hasStarted) {
              const survivingPool = userRoom.players.filter(x => !x.isEliminated && !x.hasLeft);
              if (survivingPool.length === 1) {
                const champion = survivingPool[0];
                userRoom.tournamentFinished = true;
                userRoom.tournamentWinnerId = champion.id;
                userRoom.tournamentWinnerName = champion.name;
                let awardedAmt = 0;
                if (userRoom.rules?.isChipsTable && userRoom.tournamentPot > 0 && !userRoom.tournamentPotAwarded) {
                  awardedAmt = await awardRoomTournamentPot(userRoom, champion, userRoom.handNumber || 1);
                }
                userRoom.lastAction = awardedAmt > 0
                  ? `🏆 ${leavingPlayer.name} forfeited the table — ${champion.name} wins the Tournament & 🪙 ${awardedAmt.toLocaleString()} Chips Pot!`
                  : `🏆 ${leavingPlayer.name} left — ${champion.name} wins the Tournament as the last player standing!`;
                if (userRoom.lastRoundResult) {
                  userRoom.lastRoundResult.tournamentFinished = true;
                  userRoom.lastRoundResult.tournamentWinnerId = champion.id;
                  userRoom.lastRoundResult.tournamentWinnerName = champion.name;
                  userRoom.lastRoundResult.tournamentPotAwarded = Boolean(userRoom.tournamentPotAwarded);
                  userRoom.lastRoundResult.tournamentPotAmount = Number(userRoom.tournamentPot) || 0;
                  if (Array.isArray(userRoom.lastRoundResult.results) && awardedAmt > 0) {
                    const champRes = userRoom.lastRoundResult.results.find(r => r.playerId === champion.id);
                    if (champRes) {
                      champRes.potWon = awardedAmt;
                      champRes.chipsAfter = champion.chips;
                    }
                  }
                  userRoom.lastRoundResult.sessionScores = Object.values(userRoom.sessionScores || {}).filter(sc => {
                    if (!sc || !sc.name) return false;
                    const isSeated = (userRoom.players || []).some(pl => normalizePlayerName(pl.name) === normalizePlayerName(sc.name));
                    return sc.handsPlayed > 0 || isSeated;
                  }).map(sc => ({ ...sc, playerId: sc.id }));
                  userRoom.players.forEach(pl => {
                    if (pl.ws && pl.ws.readyState === WebSocket.OPEN) {
                      pl.ws.send(JSON.stringify({
                        ...userRoom.lastRoundResult,
                        yourUser: pl.userId ? {
                          id: pl.userId,
                          displayName: pl.name,
                          chips: Number.isFinite(Number(pl.chips)) ? Number(pl.chips) : null
                        } : null
                      }));
                    }
                  });
                }
              } else if (survivingPool.length >= 2 && survivingPool.every(x => x.readyForNextHand)) {
                dealNextHand(userRoom);
              }
            } else if (userRoom.tournamentFinished) {
              const connectedPool = userRoom.players.filter(x => x.ws && !x.hasLeft);
              const pool = connectedPool.length > 0 ? connectedPool : userRoom.players;
              if (pool.length >= 2 && pool.every(x => x.readyForNextHand)) {
                userRoom.tournamentPotActive = false;
                userRoom.tournamentPotAwarded = false;
                userRoom.tournamentPot = 0;
                userRoom.tournamentPotContributors = [];
                let potOk = true;
                if (userRoom.rules?.isChipsTable && userRoom.rules?.eliminationEnabled) {
                  const potInit = await collectRoomTournamentPot(userRoom, pool);
                  if (!potInit.ok) {
                    potOk = false;
                    pool.forEach(pl => { pl.readyForNextHand = false; });
                  }
                }
                if (potOk) {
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
                    if (userRoom.rules?.isChipsTable && userRoom.rules?.eliminationEnabled) {
                      sc.chipsNet = sc.userId ? -Math.max(0, Number(userRoom.tournamentBuyIn) || 0) : 0;
                    } else {
                      sc.chipsNet = 0;
                    }
                  });
                  userRoom.players.forEach(pl => { pl.isEliminated = false; });
                  userRoom.handNumber = 0;
                  userRoom.starterIndex = -1;
                  userRoom.tournamentFinished = false;
                  userRoom.tournamentWinnerId = null;
                  userRoom.tournamentWinnerName = null;
                  dealNextHand(userRoom);
                }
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
    if (pendingLateJoinRoomId && pendingLateJoinId) {
      const pendingRoom = rooms.get(pendingLateJoinRoomId);
      if (pendingRoom?.pendingJoinRequests instanceof Map) {
        const pr = pendingRoom.pendingJoinRequests.get(pendingLateJoinId);
        if (pr && pr.ws === ws) {
          pendingRoom.pendingJoinRequests.delete(pendingLateJoinId);
          broadcastRoom(pendingRoom);
        }
      }
      pendingLateJoinRoomId = null;
      pendingLateJoinId = null;
    }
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
      await Promise.allSettled([statsStore.close(), authStore.close()]);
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
  if (authStore.isPersisted()) {
    void authStore.warmup().then(() => cleanupExpiredPausedTournaments().catch(() => {}));
  } else {
    void cleanupExpiredPausedTournaments().catch(() => {});
  }
  const pausedSweepTimer = setInterval(() => {
    void cleanupExpiredPausedTournaments().catch(() => {});
  }, 15 * 60 * 1000);
  if (typeof pausedSweepTimer.unref === 'function') pausedSweepTimer.unref();
});
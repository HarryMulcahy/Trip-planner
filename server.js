// Wander server — Node built-ins only (no npm dependencies).
// Serves the static frontend from ./public and a JSON API persisted to a
// single JSON file. Run: `node server.js` (PORT, WANDER_DATA env vars).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ITEM_TYPES, ITEM_STATUSES, RSVP_STATUSES, CURRENCIES, parseMoney, computeBalances, settleUp,
  normalizeScoreConfig, DEFAULT_SCORE_CONFIG, formatMoney,
  parseRate, convertCents, allocate,
} from './public/lib/calc.js';
import { buildSuggestions } from './catalog.js';

const scrypt = promisify(crypto.scrypt);
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const SESSION_COOKIE = 'wander_sid';
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const MAX_BODY = 64 * 1024;
const MAX_MESSAGES_PER_TRIP = 5000;
const MAX_COMMENTS_PER_ITEM = 200;
const MAX_RECEIPTS_PER_ITEM = 5;
const MAX_RECEIPT_BYTES = 3 * 1024 * 1024;
// Set COOKIE_SECURE=1 when served over HTTPS (e.g. behind a reverse proxy).
const RATE_ONE = 1_000_000; // 1:1 in micro-units (see calc.js RATE_SCALE)
const COOKIE_FLAGS = `HttpOnly; SameSite=Lax; Path=/${process.env.COOKIE_SECURE === '1' ? '; Secure' : ''}`;
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

// ---------------------------------------------------------------------------
// Storage: whole dataset in memory, flushed atomically (tmp file + rename).
// ---------------------------------------------------------------------------
class Store {
  constructor(file) {
    this.file = file;
    this.data = { users: {}, sessions: {}, trips: {} };
    if (fs.existsSync(file)) this.data = { ...this.data, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
    for (const t of Object.values(this.data.trips)) migrateTrip(t);
    this.usernames = new Map(Object.values(this.data.users).map((u) => [u.username.toLowerCase(), u.id]));
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }
}

// Bring trips saved by older versions up to the current shape.
function migrateTrip(t) {
  t.polls ??= [];
  t.rsvp ??= {};
  t.budgets ??= {};
  t.reads ??= {};
  t.rates ??= {};
  for (const it of t.items) {
    it.currency ??= t.currency;
    it.originalAmount ??= it.amount || 0;
    if (it.split?.mode === 'custom') it.split.originalAmounts ??= { ...it.split.amounts };
    it.receipts ??= [];
    it.geo ??= null;
    it.status ??= 'tobook';
    it.bookingRef ??= '';
    it.link ??= '';
    it.votes ??= [];
    it.comments ??= [];
  }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mentionRe = (username) => new RegExp(`(^|[^\\w@])@${escapeRe(username)}(?![\\w-]|\\.\\w)`, 'i');

const newId = () => crypto.randomBytes(9).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const inviteCode = () => Array.from(crypto.randomBytes(8), (b) => INVITE_ALPHABET[b % INVITE_ALPHABET.length]).join('');

async function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = (await scrypt(password, salt, 64)).toString('hex');
  return { salt, hash };
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------
function str(v, field, { min = 0, max = 200, required = true } = {}) {
  if (v == null || v === '') {
    if (required && min > 0) fail(400, `${field} is required`);
    return '';
  }
  if (typeof v !== 'string') fail(400, `${field} must be text`);
  const s = v.trim();
  if (s.length < min) fail(400, `${field} must be at least ${min} characters`);
  if (s.length > max) fail(400, `${field} must be at most ${max} characters`);
  return s;
}
function dateStr(v, field) {
  if (v == null || v === '') return '';
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) fail(400, `${field} must be a date (YYYY-MM-DD)`);
  return v;
}
function timeStr(v) {
  if (v == null || v === '') return '';
  if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) fail(400, 'Time must be HH:MM');
  return v;
}
function urlStr(v) {
  if (v == null || v === '') return '';
  if (typeof v !== 'string' || v.length > 500) fail(400, 'Link is too long');
  let u;
  try { u = new URL(v.trim()); } catch { fail(400, 'Link must be a full web address (https://…)'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') fail(400, 'Link must start with http:// or https://');
  return u.href;
}
function money(v, field) {
  const c = parseMoney(v);
  if (c == null) fail(400, `${field} must be a valid amount`);
  return c;
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------
// Place search via OpenStreetMap Nominatim. Their usage policy: max 1 request
// per second and an identifying User-Agent, so requests are queued and spaced.
let nominatimNext = 0;
async function nominatimGeocode(q) {
  const wait = Math.max(0, nominatimNext - Date.now());
  nominatimNext = Date.now() + wait + 1100;
  if (wait) await new Promise((r) => setTimeout(r, wait));
  const url = 'https://nominatim.openstreetmap.org/search?' + new URLSearchParams({ q, format: 'jsonv2', limit: '1' });
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Wander/0.2 (self-hosted group trip planner)', 'Accept-Language': 'en' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
  const [hit] = await res.json();
  return hit ? { lat: Number(hit.lat), lon: Number(hit.lon), label: hit.display_name } : null;
}

export function createApp({ dataFile = path.join(ROOT, 'data', 'wander.json'), geocode = nominatimGeocode, trustProxy = process.env.TRUST_PROXY === '1' } = {}) {
  const store = new Store(dataFile);
  const db = store.data;
  const uploadDir = path.join(path.dirname(dataFile), 'uploads');
  const geoCache = new Map();
  let geoPending = 0;
  const receiptPath = (id) => path.join(uploadDir, `${id.replace(/[^\w-]/g, '')}.jpg`);
  const removeReceiptFiles = (items) => {
    for (const it of items) for (const r of it.receipts || []) fs.rm(receiptPath(r.id), { force: true }, () => {});
  };
  const loginFailures = new Map(); // ip -> { count, resetAt }

  // --- sessions -------------------------------------------------------------
  function parseCookies(req) {
    const out = {};
    for (const part of (req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
  }
  function currentUser(req) {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (!token) return null;
    const s = db.sessions[sha256(token)];
    if (!s) return null;
    if (s.expiresAt < Date.now()) { delete db.sessions[sha256(token)]; return null; }
    return db.users[s.userId] || null;
  }
  function startSession(res, user) {
    const token = crypto.randomBytes(32).toString('base64url');
    db.sessions[sha256(token)] = { userId: user.id, expiresAt: Date.now() + SESSION_TTL_MS };
    // prune expired sessions opportunistically
    for (const [k, s] of Object.entries(db.sessions)) if (s.expiresAt < Date.now()) delete db.sessions[k];
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; ${COOKIE_FLAGS}; Max-Age=${SESSION_TTL_MS / 1000}`);
  }
  const publicUser = (u) => ({ id: u.id, username: u.username, name: u.name });

  // --- trip helpers -----------------------------------------------------------
  function memberTrip(id, user) {
    const t = db.trips[id];
    // 404 (not 403) for non-members so trip existence isn't leaked
    if (!t || !t.memberIds.includes(user.id)) fail(404, 'Trip not found');
    return t;
  }
  function touch(trip) { trip.version += 1; trip.updatedAt = Date.now(); store.save(); }
  function systemMessage(trip, text) {
    trip.msgSeq += 1;
    trip.messages.push({ seq: trip.msgSeq, system: true, text, ts: Date.now() });
    if (trip.messages.length > MAX_MESSAGES_PER_TRIP) trip.messages.splice(0, trip.messages.length - MAX_MESSAGES_PER_TRIP);
  }
  const nameOf = (uid) => db.users[uid]?.name || 'Someone';

  function unreadFor(t, user) {
    const read = t.reads[user.id] || 0;
    const re = mentionRe(user.username);
    let unread = 0;
    let mentioned = false;
    for (let i = t.messages.length - 1; i >= 0 && t.messages[i].seq > read; i--) {
      const m = t.messages[i];
      if (m.system || m.userId === user.id) continue;
      unread += 1;
      if (re.test(m.text)) mentioned = true;
    }
    return { unread, mentioned };
  }
  function tripSummary(t, user) {
    const last = t.messages[t.messages.length - 1];
    return {
      ...unreadFor(t, user),
      id: t.id, name: t.name, destination: t.destination, startDate: t.startDate, endDate: t.endDate,
      memberCount: t.memberIds.length, version: t.version, updatedAt: t.updatedAt,
      lastMessage: last ? { text: last.text.slice(0, 80), system: !!last.system, ts: last.ts } : null,
    };
  }
  function ensureSuggestions(trip) {
    if (!trip.suggestions) trip.suggestions = buildSuggestions(trip.destination, trip.currency);
    if (!trip.swipes) trip.swipes = {};
    return trip.suggestions;
  }
  function mySwipes(trip, user) {
    if (!trip.swipes) trip.swipes = {};
    return trip.swipes[user.id] || {};
  }

  function tripView(t, viewer) {
    const ids = new Set(t.memberIds);
    for (const it of t.items) {
      if (it.payerId) ids.add(it.payerId);
      for (const u of it.votes) ids.add(u);
      for (const c of it.comments) ids.add(c.userId);
      for (const u of it.split.participants || []) ids.add(u);
      for (const u of Object.keys(it.split.amounts || {})) ids.add(u);
    }
    for (const p of t.payments) { ids.add(p.from); ids.add(p.to); }
    for (const m of t.messages) if (m.userId) ids.add(m.userId);
    for (const p of t.polls) { ids.add(p.createdBy); for (const o of p.options) for (const u of o.votes) ids.add(u); }
    const users = {};
    for (const id of ids) {
      const u = db.users[id];
      users[id] = { id, name: u?.name || 'Deleted user', username: u?.username || '', isMember: t.memberIds.includes(id) };
    }
    const balances = computeBalances(t.items, t.payments, t.memberIds);
    return {
      id: t.id, name: t.name, destination: t.destination, startDate: t.startDate, endDate: t.endDate,
      currency: t.currency, ownerId: t.ownerId, inviteCode: t.inviteCode, memberIds: t.memberIds,
      items: t.items, payments: t.payments, scoreConfig: t.scoreConfig, version: t.version,
      users, balances, settlements: settleUp(balances),
      rsvp: t.rsvp, polls: t.polls, rates: t.rates,
      myBudget: t.budgets[viewer.id] ?? null, // budgets are private to each person
    };
  }

  function validateItem(body, trip, existing) {
    // People who may appear on an item: current members, plus anyone already on
    // the item being edited (so old items with ex-members stay editable).
    const allowed = new Set(trip.memberIds);
    if (existing) {
      if (existing.payerId) allowed.add(existing.payerId);
      for (const u of existing.split.participants || []) allowed.add(u);
      for (const u of Object.keys(existing.split.amounts || {})) allowed.add(u);
    }
    const type = body.type;
    if (!(type in ITEM_TYPES)) fail(400, 'Unknown item type');
    // Prices are entered in the item's own currency and converted to the trip's
    // main currency (which all balances use) at the trip's exchange rate.
    const currency = body.currency || trip.currency;
    if (!CURRENCIES.includes(currency)) fail(400, 'Unsupported currency');
    let rate = RATE_ONE;
    let newRate = null;
    if (currency !== trip.currency) {
      if (body.rate != null && body.rate !== '') {
        newRate = parseRate(body.rate);
        if (!newRate) fail(400, 'Exchange rate must be a positive number');
        rate = newRate;
      } else if (trip.rates[currency]) rate = trip.rates[currency];
      else fail(400, `Set an exchange rate for ${currency} → ${trip.currency}`);
    }
    const originalAmount = money(body.price ?? '0', 'Price');
    const amount = convertCents(originalAmount, rate);
    let ease = null;
    if (body.ease != null && body.ease !== '') {
      ease = Number(body.ease);
      if (!Number.isInteger(ease) || ease < 1 || ease > 5) fail(400, 'Ease of access must be 1–5');
    }
    const status = body.status ?? 'tobook';
    if (!(status in ITEM_STATUSES)) fail(400, 'Unknown status');
    const item = {
      type,
      status,
      bookingRef: str(body.bookingRef, 'Booking reference', { max: 100, required: false }),
      link: urlStr(body.link),
      title: str(body.title, 'Title', { min: 1, max: 120 }),
      date: dateStr(body.date, 'Date'),
      time: timeStr(body.time),
      location: str(body.location, 'Location', { max: 200, required: false }),
      notes: str(body.notes, 'Notes', { max: 1000, required: false }),
      currency,
      originalAmount,
      amount,
      ease,
      payerId: null,
      split: { mode: 'equal', participants: [] },
    };
    if (originalAmount > 0) {
      if (!allowed.has(body.payerId)) fail(400, 'Choose who paid');
      item.payerId = body.payerId;
      const split = body.split || {};
      if (split.mode === 'custom') {
        const amounts = {};
        let sum = 0;
        for (const [uid, v] of Object.entries(split.amounts || {})) {
          if (!allowed.has(uid)) fail(400, 'Split includes someone not on this trip');
          const c = money(v, 'Split amount');
          if (c > 0) { amounts[uid] = c; sum += c; }
        }
        if (sum !== originalAmount) fail(400, `Custom split adds up to ${formatMoney(sum, currency)}, but the price is ${formatMoney(originalAmount, currency)}`);
        item.split = { mode: 'custom', originalAmounts: amounts, amounts: allocate(amount, amounts) };
      } else {
        const participants = [...new Set(Array.isArray(split.participants) ? split.participants : [])];
        if (!participants.length) fail(400, 'Pick at least one person to split with');
        for (const uid of participants) if (!allowed.has(uid)) fail(400, 'Split includes someone not on this trip');
        item.split = { mode: 'equal', participants };
      }
    }
    if (newRate && newRate !== trip.rates[currency]) item._newRate = newRate; // applied by the caller after validation
    return item;
  }

  // Re-convert every item priced in `currency` after its rate changed.
  function reprice(trip) {
    for (const it of trip.items) {
      if (it.currency === trip.currency) {
        it.amount = it.originalAmount;
        if (it.split.mode === 'custom') it.split.amounts = { ...it.split.originalAmounts };
        continue;
      }
      const rate = trip.rates[it.currency];
      if (!rate) continue;
      it.amount = convertCents(it.originalAmount, rate);
      if (it.split.mode === 'custom') it.split.amounts = allocate(it.amount, it.split.originalAmounts);
    }
  }
  function commitItemRate(trip, item) {
    if (item._newRate) {
      trip.rates[item.currency] = item._newRate;
      delete item._newRate;
      reprice(trip);
      return true;
    }
    delete item._newRate;
    return false;
  }

  function applyTripDetails(trip, body, creating) {
    if (creating || 'name' in body) trip.name = str(body.name, 'Trip name', { min: 1, max: 80 });
    if (creating || 'destination' in body) trip.destination = str(body.destination, 'Destination', { max: 120, required: false });
    if (creating || 'startDate' in body) trip.startDate = dateStr(body.startDate, 'Start date');
    if (creating || 'endDate' in body) trip.endDate = dateStr(body.endDate, 'End date');
    if (trip.startDate && trip.endDate && trip.endDate < trip.startDate) fail(400, 'End date is before the start date');
    if (creating || 'currency' in body) {
      const cur = body.currency || 'EUR';
      if (!CURRENCIES.includes(cur)) fail(400, 'Unsupported currency');
      const old = trip.currency;
      trip.currency = cur;
      if (!creating && old !== cur) {
        // Items in the old main currency are relabelled (amounts unchanged), as
        // before multi-currency existed. Other rates stay as entered — the UI
        // reminds people to check them, since they're relative to the main currency.
        for (const it of trip.items) if (it.currency === old) it.currency = cur;
        delete trip.rates[cur];
        reprice(trip);
      }
    }
    if ('rates' in body) {
      if (!body.rates || typeof body.rates !== 'object') fail(400, 'Rates must be an object');
      const next = {};
      for (const [cur, v] of Object.entries(body.rates)) {
        if (cur === trip.currency || v === '' || v == null) continue;
        if (!CURRENCIES.includes(cur)) fail(400, `Unsupported currency ${cur}`);
        const micro = parseRate(v);
        if (!micro) fail(400, `Rate for ${cur} must be a positive number`);
        next[cur] = micro;
      }
      const missing = [...new Set(trip.items.filter((it) => it.currency !== trip.currency && !next[it.currency]).map((it) => it.currency))];
      if (missing.length) fail(400, `Can’t remove the rate for ${missing.join(', ')} — items are priced in it`);
      trip.rates = next;
      reprice(trip);
    }
    if ('scoreConfig' in body) trip.scoreConfig = normalizeScoreConfig(body.scoreConfig);
  }

  // --- routes -----------------------------------------------------------------
  const routes = [];
  const route = (method, pattern, handler, { auth = true, raw = null } = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, auth, raw });
  };

  route('POST', '/api/register', async ({ body, res }) => {
    const username = str(body.username, 'Username', { min: 3, max: 24 });
    if (!/^[a-zA-Z0-9_.-]+$/.test(username)) fail(400, 'Username can only use letters, numbers, . _ -');
    const name = str(body.name, 'Display name', { min: 1, max: 40 });
    if (typeof body.password !== 'string' || body.password.length < 8 || body.password.length > 200) fail(400, 'Password must be 8–200 characters');
    if (store.usernames.has(username.toLowerCase())) fail(409, 'That username is taken');
    const { salt, hash } = await hashPassword(body.password);
    const user = { id: newId(), username, name, salt, hash, createdAt: Date.now() };
    db.users[user.id] = user;
    store.usernames.set(username.toLowerCase(), user.id);
    startSession(res, user);
    store.save();
    return { status: 201, json: { user: publicUser(user) } };
  }, { auth: false });

  route('POST', '/api/login', async ({ body, res, ip }) => {
    const now = Date.now();
    const f = loginFailures.get(ip);
    if (f && f.resetAt > now && f.count >= 20) fail(429, 'Too many attempts — try again in a few minutes');
    const uid = store.usernames.get(String(body.username || '').trim().toLowerCase());
    const user = uid && db.users[uid];
    const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
    // Always run scrypt so response time doesn't reveal whether the username exists.
    const { hash } = await hashPassword(password, user ? user.salt : 'x'.repeat(32));
    const ok = user && crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.hash, 'hex'));
    if (!ok) {
      const entry = f && f.resetAt > now ? f : { count: 0, resetAt: now + 15 * 60 * 1000 };
      entry.count += 1;
      loginFailures.set(ip, entry);
      fail(401, 'Wrong username or password');
    }
    loginFailures.delete(ip);
    startSession(res, user);
    store.save();
    return { json: { user: publicUser(user) } };
  }, { auth: false });

  route('POST', '/api/logout', ({ req, res }) => {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (token) { delete db.sessions[sha256(token)]; store.save(); }
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; ${COOKIE_FLAGS}; Max-Age=0`);
    return { json: { ok: true } };
  }, { auth: false });

  route('GET', '/api/me', ({ user }) => ({ json: { user: publicUser(user) } }));

  route('GET', '/api/trips', ({ user }) => {
    const trips = Object.values(db.trips)
      .filter((t) => t.memberIds.includes(user.id))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((t) => tripSummary(t, user));
    return { json: { trips } };
  });

  route('POST', '/api/trips', ({ user, body }) => {
    const trip = {
      id: newId(), ownerId: user.id, memberIds: [user.id], inviteCode: inviteCode(),
      items: [], payments: [], messages: [], msgSeq: 0, version: 1,
      polls: [], rsvp: { [user.id]: { status: 'going', arrive: '', depart: '' } }, budgets: {}, reads: {}, rates: {},
      suggestions: null, swipes: {},
      scoreConfig: normalizeScoreConfig(DEFAULT_SCORE_CONFIG), createdAt: Date.now(), updatedAt: Date.now(),
    };
    applyTripDetails(trip, body, true);
    systemMessage(trip, `${user.name} created the trip`);
    db.trips[trip.id] = trip;
    store.save();
    return { status: 201, json: { trip: tripView(trip, user) } };
  });

  route('POST', '/api/join', ({ user, body }) => {
    const code = String(body.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const trip = code && Object.values(db.trips).find((t) => t.inviteCode === code);
    if (!trip) fail(404, 'No trip found with that code');
    if (!trip.memberIds.includes(user.id)) {
      trip.memberIds.push(user.id);
      systemMessage(trip, `${user.name} joined the trip`);
      touch(trip);
    }
    return { json: { trip: tripView(trip, user) } };
  });

  route('GET', '/api/trips/:id', ({ user, params }) => ({ json: { trip: tripView(memberTrip(params.id, user), user) } }));

  route('PATCH', '/api/trips/:id', ({ user, params, body }) => {
    const trip = memberTrip(params.id, user);
    applyTripDetails(trip, body, false);
    touch(trip);
    return { json: { trip: tripView(trip, user) } };
  });

  route('POST', '/api/trips/:id/invite', ({ user, params }) => {
    const trip = memberTrip(params.id, user);
    if (trip.ownerId !== user.id) fail(403, 'Only the trip owner can reset the invite code');
    trip.inviteCode = inviteCode();
    touch(trip);
    return { json: { trip: tripView(trip, user) } };
  });

  route('POST', '/api/trips/:id/leave', ({ user, params }) => {
    const trip = memberTrip(params.id, user);
    trip.memberIds = trip.memberIds.filter((u) => u !== user.id);
    delete trip.budgets[user.id];
    delete trip.rsvp[user.id];
    delete trip.reads[user.id];
    if (!trip.memberIds.length) {
      removeReceiptFiles(trip.items);
      delete db.trips[trip.id];
      store.save();
      return { json: { ok: true, deleted: true } };
    }
    if (trip.ownerId === user.id) trip.ownerId = trip.memberIds[0];
    systemMessage(trip, `${user.name} left the trip`);
    touch(trip);
    return { json: { ok: true } };
  });

  // --- chat ---------------------------------------------------------------
  route('GET', '/api/trips/:id/poll', ({ user, params, query }) => {
    const trip = memberTrip(params.id, user);
    const after = Number(query.get('after')) || 0;
    const messages = trip.messages.filter((m) => m.seq > after).slice(-200);
    if (query.get('read') === '1' && (trip.reads[user.id] || 0) !== trip.msgSeq) {
      trip.reads[user.id] = trip.msgSeq;
      store.save();
    }
    return { json: { messages, version: trip.version } };
  });

  route('POST', '/api/trips/:id/messages', ({ user, params, body }) => {
    const trip = memberTrip(params.id, user);
    const text = str(body.text, 'Message', { min: 1, max: 2000 });
    trip.msgSeq += 1;
    const msg = { seq: trip.msgSeq, userId: user.id, text, ts: Date.now() };
    trip.messages.push(msg);
    if (trip.messages.length > MAX_MESSAGES_PER_TRIP) trip.messages.splice(0, trip.messages.length - MAX_MESSAGES_PER_TRIP);
    trip.updatedAt = Date.now();
    store.save(); // chat doesn't bump trip.version — the itinerary didn't change
    return { status: 201, json: { message: msg } };
  });

  // --- itinerary ------------------------------------------------------------
  route('POST', '/api/trips/:id/items', ({ user, params, body }) => {
    const trip = memberTrip(params.id, user);
    const item = { id: newId(), ...validateItem(body, trip, null), votes: [], comments: [], receipts: [], geo: null, createdBy: user.id, createdAt: Date.now() };
    trip.items.push(item);
    commitItemRate(trip, item);
    systemMessage(trip, `${user.name} added ${ITEM_TYPES[item.type].label.toLowerCase()} “${item.title}”`);
    touch(trip);
    return { status: 201, json: { trip: tripView(trip, user) } };
  });

  route('PUT', '/api/trips/:id/items/:itemId', ({ user, params, body }) => {
    const trip = memberTrip(params.id, user);
    const idx = trip.items.findIndex((i) => i.id === params.itemId);
    if (idx < 0) fail(404, 'Item not found');
    const old = trip.items[idx];
    const next = { ...old, ...validateItem(body, trip, old), updatedBy: user.id, updatedAt: Date.now() };
    if (next.location !== old.location) next.geo = null; // pin no longer matches the place
    trip.items[idx] = next;
    commitItemRate(trip, next);
    touch(trip);
    return { json: { trip: tripView(trip, user) } };
  });

  route('DELETE', '/api/trips/:id/items/:itemId', ({ user, params }) => {
    const trip = memberTrip(params.id, user);
    const item = trip.items.find((i) => i.id === params.itemId);
    if (!item) fail(404, 'Item not found');
    trip.items = trip.items.filter((i) => i !== item);
    removeReceiptFiles([item]);
    systemMessage(trip, `${user.name} removed “${item.title}”`);
    touch(trip);
    return { json: { trip: tripView(trip, user) } };
  });

  // --- votes & comments on items ------------------------------------------
  function findItem(trip, id) {
    const it = trip.items.find((i) => i.id === id);
    if (!it) fail(404, 'Item not found');
    return it;
  }

  route('POST', '/api/trips/:id/items/:itemId/vote', ({ user, params }) => {
    const trip = memberTrip(params.id, user);
    const it = findItem(trip, params.itemId);
    it.votes = it.votes.includes(user.id) ? it.votes.filter((u) => u !== user.id) : [...it.votes, user.id];
    touch(trip);
    return { json: { trip: tripView(trip, user) } };
  });

  route('POST', '/api/trips/:id/items/:itemId/comments', ({ user, params, body }) => {
    const trip = memberTrip(params.id, user);
    const it = findItem(trip, params.itemId);
    const text = str(body.text, 'Comment', { min: 1, max: 1000 });
    if (it.comments.length >= MAX_COMMENTS_PER_ITEM) fail(400, 'This item has too many comments');
    it.comments.push({ id: newId(), userId: user.id, text, ts: Date.now() });
    touch(trip);
    return { status: 201, json: { trip: tripView(trip, user) } };
  });

  route('DELETE', '/api/trips/:id/items/:itemId/comments/:cid', ({ user, params }) => {
    const trip = memberTrip(params.id, user);
    const it = findItem(trip, params.itemId);
    const c = it.comments.find((x) => x.id === params.cid);
    if (!c) fail(404, 'Comment not found');
    if (c.userId !== user.id) fail(403, 'You can only delete your own comments');
    it.comments = it.comments.filter((x) => x !== c);
    touch(trip);
    return { json: { trip: tripView(trip, user) } };
  });

  // --- RSVP & private budget -----------------------------------------------
  route('PUT', '/api/trips/:id/rsvp', ({ user, params, body }) => {
    const trip = memberTrip(params.id, user);
    if (!(body.status in RSVP_STATUSES)) fail(400, 'Pick going, maybe or can’t make it');
    const arrive = dateStr(body.arrive, 'Arrival date');
    const depart = dateStr(body.depart, 'Departure date');
    if (arrive && depart && depart < arrive) fail(400, 'Departure is before arrival');
    const prev = trip.rsvp[user.id]?.status;
    trip.rsvp[user.id] = { status: body.status, arrive, depart };
    if (prev !== body.status) {
      const verb = { going: 'is going', maybe: 'might come', out: 'can’t make it' }[body.status];
      systemMessage(trip, `${user.name} ${verb}`);
    }
    touch(trip);
    return { json: { trip: tripView(trip, user) } };
  });

  route('PUT', '/api/trips/:id/budget', ({ user, params, body }) => {
    const trip = memberTrip(params.id, user);
    if (body.amount == null || body.amount === '') delete trip.budgets[user.id];
    else {
      const c = money(body.amount, 'Budget');
      if (!c) fail(400, 'Budget must be more than zero');
      trip.budgets[user.id] = c;
    }
    store.save(); // private — no version bump, nobody else needs to refetch
    return { json: { trip: tripView(trip, user) } };
  });

  // --- polls ----------------------------------------------------------------
  function findPoll(trip, id) {
    const p = trip.polls.find((x) => x.id === id);
    if (!p) fail(404, 'Poll not found');
    return p;
  }

  route('POST', '/api/trips/:id/polls', ({ user, params, body }) => {
    const trip = memberTrip(params.id, user);
    const question = str(body.question, 'Question', { min: 1, max: 200 });
    const raw = Array.isArray(body.options) ? body.options : [];
    // de-duplicate case-insensitively, keeping the first spelling
    const seen = new Set();
    const options = raw.map((o) => (typeof o === 'string' ? o.trim().replace(/\s+/g, ' ') : ''))
      .filter((o) => o && !seen.has(o.toLowerCase()) && seen.add(o.toLowerCase()));
    if (options.length < 2) fail(400, 'Add at least two different options');
    if (options.length > 8) fail(400, 'At most 8 options');
    for (const o of options) if (o.length > 100) fail(400, 'Options must be at most 100 characters');
    const poll = {
      id: newId(), question, multi: !!body.multi, closed: false, createdBy: user.id, ts: Date.now(),
      options: options.map((text) => ({ id: newId(), text, votes: [] })),
    };
    trip.polls.push(poll);
    trip.msgSeq += 1;
    trip.messages.push({ seq: trip.msgSeq, userId: user.id, kind: 'poll', pollId: poll.id, text: `Poll: ${question}`, ts: Date.now() });
    touch(trip);
    return { status: 201, json: { trip: tripView(trip, user) } };
  });

  route('POST', '/api/trips/:id/polls/:pid/vote', ({ user, params, body }) => {
    const trip = memberTrip(params.id, user);
    const poll = findPoll(trip, params.pid);
    if (poll.closed) fail(400, 'This poll is closed');
    const opt = poll.options.find((o) => o.id === body.optionId);
    if (!opt) fail(400, 'Unknown option');
    const had = opt.votes.includes(user.id);
    if (!poll.multi) for (const o of poll.options) o.votes = o.votes.filter((u) => u !== user.id);
    opt.votes = had ? opt.votes.filter((u) => u !== user.id) : [...opt.votes.filter((u) => u !== user.id), user.id];
    touch(trip);
    return { json: { trip: tripView(trip, user) } };
  });

  route('POST', '/api/trips/:id/polls/:pid/close', ({ user, params }) => {
    const trip = memberTrip(params.id, user);
    const poll = findPoll(trip, params.pid);
    if (poll.createdBy !== user.id && trip.ownerId !== user.id) fail(403, 'Only whoever made the poll (or the organiser) can close it');
    if (!poll.closed) {
      poll.closed = true;
      const top = Math.max(...poll.options.map((o) => o.votes.length));
      const winners = top ? poll.options.filter((o) => o.votes.length === top).map((o) => `“${o.text}”`) : [];
      systemMessage(trip, `${user.name} closed the poll “${poll.question}” — ${winners.length ? `${winners.length > 1 ? 'tie: ' : 'winner: '}${winners.join(', ')}` : 'no votes'}`);
      touch(trip);
    }
    return { json: { trip: tripView(trip, user) } };
  });

  // --- home dashboard: everything across all my trips ------------------------
  route('GET', '/api/home', ({ user }) => {
    const mine = Object.values(db.trips).filter((t) => t.memberIds.includes(user.id)).sort((a, b) => a.createdAt - b.createdAt);
    const trips = mine.map((t, i) => {
      const balances = computeBalances(t.items, t.payments, t.memberIds);
      const settlements = settleUp(balances);
      const count = (st) => t.items.filter((it) => it.status === st).length;
      return {
        ...tripSummary(t, user),
        colorIndex: i, // stable by creation order, so a trip keeps its colour
        currency: t.currency,
        members: t.memberIds.map((id) => ({ id, name: nameOf(id) })),
        myBalance: balances[user.id] || 0,
        myRsvp: t.rsvp[user.id]?.status || null,
        counts: { idea: count('idea'), tobook: count('tobook'), booked: count('booked'), total: t.items.length },
        items: t.items.filter((it) => it.date).map(({ id, title, type, date, time, status }) => ({ id, title, type, date, time, status })),
        toBook: t.items.filter((it) => it.status === 'tobook').map(({ id, title, type, date }) => ({ id, title, type, date })),
        iOwe: settlements.filter((x) => x.from === user.id).map((x) => ({ name: nameOf(x.to), amount: x.amount })),
        owedToMe: settlements.filter((x) => x.to === user.id).map((x) => ({ name: nameOf(x.from), amount: x.amount })),
        openPolls: t.polls.filter((p) => !p.closed).map((p) => ({ id: p.id, question: p.question, voted: p.options.some((o) => o.votes.includes(user.id)) })),
      };
    });
    return { json: { trips } };
  });

  // --- receipts (JPEG photos; the browser downsizes before upload) ----------
  route('POST', '/api/trips/:id/items/:itemId/receipts', async ({ user, params, raw }) => {
    const trip = memberTrip(params.id, user);
    const it = findItem(trip, params.itemId);
    if (it.receipts.length >= MAX_RECEIPTS_PER_ITEM) fail(400, `At most ${MAX_RECEIPTS_PER_ITEM} receipts per item`);
    // Check the JPEG magic bytes rather than trusting the Content-Type header
    if (!raw || raw.length < 4 || raw[0] !== 0xff || raw[1] !== 0xd8 || raw[2] !== 0xff) fail(400, 'Receipt must be a JPEG image');
    const receipt = { id: newId(), userId: user.id, size: raw.length, ts: Date.now() };
    await fs.promises.mkdir(uploadDir, { recursive: true });
    await fs.promises.writeFile(receiptPath(receipt.id), raw);
    it.receipts.push(receipt);
    touch(trip);
    return { status: 201, json: { trip: tripView(trip, user) } };
  }, { raw: { type: 'image/jpeg', max: MAX_RECEIPT_BYTES } });

  route('GET', '/api/trips/:id/receipts/:rid', async ({ user, params }) => {
    const trip = memberTrip(params.id, user);
    const owns = trip.items.some((it) => it.receipts.some((r) => r.id === params.rid));
    if (!owns) fail(404, 'Receipt not found');
    let buf;
    try { buf = await fs.promises.readFile(receiptPath(params.rid)); } catch { fail(404, 'Receipt file missing'); }
    return { buffer: buf, type: 'image/jpeg' };
  });

  route('DELETE', '/api/trips/:id/items/:itemId/receipts/:rid', ({ user, params }) => {
    const trip = memberTrip(params.id, user);
    const it = findItem(trip, params.itemId);
    const r = it.receipts.find((x) => x.id === params.rid);
    if (!r) fail(404, 'Receipt not found');
    if (r.userId !== user.id && trip.ownerId !== user.id) fail(403, 'Only whoever added it (or the organiser) can delete a receipt');
    it.receipts = it.receipts.filter((x) => x !== r);
    fs.rm(receiptPath(r.id), { force: true }, () => {});
    touch(trip);
    return { json: { trip: tripView(trip, user) } };
  });

  // --- map: place search + pins -----------------------------------------------
  route('GET', '/api/geocode', async ({ query }) => {
    const q = str(query.get('q'), 'Search', { min: 2, max: 200 }).replace(/\s+/g, ' ');
    const key = q.toLowerCase();
    if (geoCache.has(key)) return { json: { result: geoCache.get(key) } };
    if (geoPending >= 20) fail(429, 'Too many map searches at once — try again shortly');
    geoPending += 1;
    let result;
    try {
      result = await geocode(q);
    } catch {
      fail(502, 'Map search is unavailable right now (offline, or nominatim.openstreetmap.org is blocked). You can still place pins by hand.');
    } finally {
      geoPending -= 1;
    }
    if (geoCache.size > 1000) geoCache.clear();
    geoCache.set(key, result);
    return { json: { result } };
  });

  route('PUT', '/api/trips/:id/items/:itemId/geo', ({ user, params, body }) => {
    const trip = memberTrip(params.id, user);
    const it = findItem(trip, params.itemId);
    if (body.lat == null && body.lon == null) it.geo = null;
    else {
      const lat = Number(body.lat);
      const lon = Number(body.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85.06 || Math.abs(lon) > 180) fail(400, 'Invalid coordinates');
      it.geo = { lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6 };
    }
    touch(trip);
    return { json: { trip: tripView(trip, user) } };
  });

  // --- activity discovery (swipe deck) ---------------------------------------
  route('GET', '/api/trips/:id/deck', ({ user, params }) => {
    const trip = memberTrip(params.id, user);
    const suggestions = ensureSuggestions(trip);
    const swipes = mySwipes(trip, user);
    const cards = suggestions.filter((s) => !swipes[s.id]);
    const shortlist = suggestions.filter((s) => swipes[s.id] === 'like');
    return { json: { cards, shortlist, remaining: cards.length } };
  });

  route('POST', '/api/trips/:id/swipe', ({ user, params, body }) => {
    const trip = memberTrip(params.id, user);
    const suggestions = ensureSuggestions(trip);
    const suggestion = suggestions.find((s) => s.id === String(body.suggestionId || ''));
    if (!suggestion) fail(404, 'Suggestion not found');
    const decision = body.decision === 'like' ? 'like' : 'skip';
    if (!trip.swipes[user.id]) trip.swipes[user.id] = {};
    trip.swipes[user.id][suggestion.id] = decision;
    touch(trip);
    return { json: { ok: true, decision } };
  });

  route('DELETE', '/api/trips/:id/shortlist/:sid', ({ user, params }) => {
    const trip = memberTrip(params.id, user);
    if (trip.swipes?.[user.id]) delete trip.swipes[user.id][params.sid];
    touch(trip);
    return { json: { ok: true } };
  });

  route('POST', '/api/trips/:id/shortlist/:sid/add', ({ user, params, body }) => {
    const trip = memberTrip(params.id, user);
    const suggestions = ensureSuggestions(trip);
    const suggestion = suggestions.find((s) => s.id === params.sid);
    if (!suggestion) fail(404, 'Suggestion not found');
    if (mySwipes(trip, user)[suggestion.id] !== 'like') fail(400, 'Shortlist this activity first');
    const item = {
      id: newId(),
      ...validateItem({
        type: 'activity',
        title: suggestion.title,
        price: String(suggestion.price),
        currency: suggestion.currency,
        date: body.date || '',
        time: body.time || '',
        notes: suggestion.description,
        status: 'tobook',
        payerId: user.id,
        split: { mode: 'equal', participants: [...trip.memberIds] },
      }, trip, null),
      votes: [], comments: [], receipts: [], geo: null, createdBy: user.id, createdAt: Date.now(),
    };
    trip.items.push(item);
    commitItemRate(trip, item);
    systemMessage(trip, `${user.name} shortlisted “${item.title}” into the itinerary`);
    touch(trip);
    return { status: 201, json: { trip: tripView(trip, user), item } };
  });

  // --- settle-up payments ---------------------------------------------------
  route('POST', '/api/trips/:id/payments', ({ user, params, body }) => {
    const trip = memberTrip(params.id, user);
    const { from, to } = body;
    const known = new Set(Object.keys(tripView(trip, user).users));
    if (!known.has(from) || !known.has(to) || from === to) fail(400, 'Pick two different people');
    const amount = money(body.amount, 'Amount');
    if (!amount) fail(400, 'Amount must be more than zero');
    const p = { id: newId(), from, to, amount, recordedBy: user.id, ts: Date.now() };
    trip.payments.push(p);
    systemMessage(trip, `${user.name} recorded: ${nameOf(from)} paid ${nameOf(to)} ${formatMoney(amount, trip.currency)}`);
    touch(trip);
    return { status: 201, json: { trip: tripView(trip, user) } };
  });

  route('DELETE', '/api/trips/:id/payments/:pid', ({ user, params }) => {
    const trip = memberTrip(params.id, user);
    const p = trip.payments.find((x) => x.id === params.pid);
    if (!p) fail(404, 'Payment not found');
    trip.payments = trip.payments.filter((x) => x !== p);
    systemMessage(trip, `${user.name} removed a payment: ${nameOf(p.from)} → ${nameOf(p.to)} ${formatMoney(p.amount, trip.currency)}`);
    touch(trip);
    return { json: { trip: tripView(trip, user) } };
  });

  // --- HTTP plumbing ----------------------------------------------------------
  function send(res, status, json) {
    const body = JSON.stringify(json);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  function readRaw(req, max) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > max) { reject(new HttpError(413, 'Request too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { reject(new HttpError(413, 'Request too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw) return resolve({});
        try {
          const v = JSON.parse(raw);
          resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
        } catch { reject(new HttpError(400, 'Invalid JSON')); }
      });
      req.on('error', reject);
    });
  }

  const MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
    '.webmanifest': 'application/manifest+json',
  };
  function serveStatic(pathname, res) {
    let rel;
    try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, { error: 'Bad path' }); }
    if (rel === '/') rel = '/index.html';
    const file = path.resolve(PUBLIC_DIR, '.' + rel);
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, { error: 'Not found' });
    fs.readFile(file, (err, buf) => {
      if (err) {
        // SPA fallback for unknown non-asset paths
        if (!path.extname(rel)) return serveStatic('/', res);
        return send(res, 404, { error: 'Not found' });
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  }

  async function handler(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob: https://tile.openstreetmap.org; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'");
    try {
      const url = new URL(req.url, 'http://localhost');
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed' });
        return serveStatic(url.pathname, res);
      }
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
      if (!r) fail(404, 'Not found');

      const user = currentUser(req);
      if (r.auth && !user) fail(401, 'Please log in'); // before reading (possibly large) bodies
      let body = {};
      let raw = null;
      if (req.method !== 'GET') {
        // CSRF defence: reject cross-origin browser requests, and require a JSON
        // content type (which a plain HTML form can't send).
        const origin = req.headers.origin;
        if (origin) {
          let host;
          try { host = new URL(origin).host; } catch { host = null; }
          if (host !== req.headers.host) fail(403, 'Cross-origin request blocked');
        }
        const ctype = req.headers['content-type'] || '';
        if (r.raw) {
          if (!ctype.startsWith(r.raw.type)) fail(415, `Expected ${r.raw.type}`);
          raw = await readRaw(req, r.raw.max);
        } else {
          if (req.method !== 'DELETE' && !ctype.startsWith('application/json')) fail(415, 'Expected application/json');
          body = await readBody(req);
        }
      }
      const m = url.pathname.match(r.re);
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      // Behind a reverse proxy (Caddy) every request comes from 127.0.0.1, which
      // would make the login rate limit global. With TRUST_PROXY=1, use the
      // client address the proxy put in X-Forwarded-For (Caddy overwrites any
      // value the client sent, so it can't be spoofed through it).
      const fwd = trustProxy && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      const ip = fwd || req.socket.remoteAddress || '';
      const out = await r.handler({ req, res, user, body, raw, params, query: url.searchParams, ip });
      if (out.buffer) {
        res.writeHead(200, { 'Content-Type': out.type, 'Content-Length': out.buffer.length, 'Cache-Control': 'private, max-age=86400' });
        return res.end(out.buffer);
      }
      send(res, out.status || 200, out.json);
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      console.error(e);
      send(res, 500, { error: 'Something went wrong' });
    }
  }

  // handler is exported separately so tests can drive it without opening a socket
  return { server: http.createServer(handler), handler, store };
}

// Start when run directly (not when imported by tests).
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '127.0.0.1';
  const { server } = createApp({ dataFile: process.env.WANDER_DATA || undefined });
  server.listen(port, host, () => console.log(`Wander running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`));
}

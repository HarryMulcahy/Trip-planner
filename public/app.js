// Wander frontend — vanilla JS, no build step, no dependencies.
// All DOM is built with h() which only ever uses textContent, so user input
// can never be interpreted as HTML.

import {
  ITEM_TYPES, ITEM_STATUSES, RSVP_STATUSES, CURRENCIES, DEFAULT_SCORE_CONFIG, SCORE_FORMULA,
  parseMoney, centsToInput, formatMoney, itemShares, tripTotals, userShareTotal, presentOn,
  parseRate, formatRate, convertCents,
  worthinessScore, normalizeScoreConfig, scoreBand,
} from './lib/calc.js';
import { buildIcs, buildCsv } from './lib/export.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $app = $('#app');
const $modal = $('#modal');

const state = {
  me: null,
  trips: [],
  trip: null,
  tab: 'itinerary',
  itFilter: 'all',
  lastSeq: 0,
  lastMsg: null, // for grouping consecutive chat messages
  pollTimer: null,
  scoreDraft: null,
  itStatus: 'all',
  openComments: new Set(),
  openReceipts: new Set(),
  map: null,
  destGeo: {},
  commentDrafts: {},
  panelStale: false,
  home: null,
  calMonth: null, // 'YYYY-MM'
  calDay: null,
};

const TABS = [
  { key: 'itinerary', label: 'Itinerary' },
  { key: 'discover', label: 'Discover' },
  { key: 'map', label: 'Map' },
  { key: 'money', label: 'Money' },
  { key: 'score', label: 'Score' },
  { key: 'people', label: 'People' },
  { key: 'chat', label: 'Chat', narrowOnly: true },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  const deferred = {};
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') Object.assign(el.style, v); // CSSOM — allowed by our CSP
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'selected') deferred[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  Object.assign(el, deferred);
  return el;
}

async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    const err = new Error('You’re offline — try again when you’re connected');
    err.status = 0;
    throw err;
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    if (res.status === 401 && state.me) { state.me = null; stopPolling(); renderAuth(); }
    throw err;
  }
  return data;
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function hashHue(s) {
  let x = 0;
  for (const ch of s) x = (x * 31 + ch.charCodeAt(0)) >>> 0;
  return x % 360;
}
function initials(name) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
}
function avatar(user, size = '') {
  return h('span', {
    class: `avatar ${size}`, title: user.name, 'aria-hidden': 'true',
    style: { backgroundColor: `hsl(${hashHue(user.id)} 42% 40%)` },
  }, initials(user.name));
}

const parseDay = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const fmtDay = (s) => parseDay(s).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
function fmtRange(a, b) {
  const o = { day: 'numeric', month: 'short' };
  if (a && b) return `${parseDay(a).toLocaleDateString(undefined, o)} – ${parseDay(b).toLocaleDateString(undefined, { ...o, year: 'numeric' })}`;
  if (a) return `From ${parseDay(a).toLocaleDateString(undefined, { ...o, year: 'numeric' })}`;
  if (b) return `Until ${parseDay(b).toLocaleDateString(undefined, { ...o, year: 'numeric' })}`;
  return '';
}
const pad2 = (n) => String(n).padStart(2, '0');
const dayStr = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const todayStr = () => dayStr(new Date());
const addDays = (s, n) => { const d = parseDay(s); d.setDate(d.getDate() + n); return dayStr(d); };
const daysBetween = (a, b) => Math.round((parseDay(b) - parseDay(a)) / 86400000);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'trip';
function relTime(ts) {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 60 * 24) return `${Math.round(m / 60)} h ago`;
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
// Trip colour slot: fixed by creation order; past 8 trips fold into neutral grey (never cycle hues)
const tripSlot = (colorIndex) => (colorIndex < 8 ? colorIndex + 1 : 0);

const fmtTime = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
function fmtChatDay(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yest = new Date(); yest.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yest.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
}

const money = (c) => formatMoney(c, state.trip?.currency || 'EUR');
const userOf = (id) => state.trip?.users[id] || { id, name: 'Unknown' };
const nameOf = (id) => (id === state.me?.id ? 'You' : userOf(id).name);

function field(label, input, hint) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), input, hint && h('span', { class: 'field-hint' }, hint));
}
function formError() { return h('p', { class: 'form-error', role: 'alert', hidden: true }); }
function showFormError(form, msg) {
  const el = $('.form-error', form);
  el.textContent = msg;
  el.hidden = !msg;
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------
function openModal(title, body, { wide = false } = {}) {
  $modal.className = wide ? 'wide' : '';
  $modal.replaceChildren(
    h('div', { class: 'modal-head' },
      h('h2', {}, title),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', onclick: closeModal }, '✕')),
    body,
  );
  $modal.showModal();
  const first = $('input:not([type=hidden]):not([type=radio]):not([type=checkbox]), textarea, select', $modal);
  first?.focus();
}
function closeModal() { $modal.close(); }
// Close on backdrop click only — clicks on the dialog's own padding also target
// the <dialog>, so check the pointer is actually outside its box.
$modal.addEventListener('click', (e) => {
  if (e.target !== $modal) return;
  const r = $modal.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeModal();
});

function confirmDialog(title, message, confirmLabel = 'Confirm', danger = false) {
  return new Promise((resolve) => {
    let result = false;
    const done = (v) => { result = v; closeModal(); };
    openModal(title, h('div', {},
      h('p', { class: 'confirm-text' }, message),
      h('div', { class: 'form-actions' },
        h('button', { type: 'button', class: 'btn ghost', onclick: () => done(false) }, 'Cancel'),
        h('button', { type: 'button', class: `btn ${danger ? 'danger' : 'primary'}`, onclick: () => done(true) }, confirmLabel))));
    $modal.addEventListener('close', () => resolve(result), { once: true });
  });
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
function renderAuth(mode = 'login') {
  const isLogin = mode === 'login';
  const form = h('form', { class: 'auth-form', novalidate: true },
    h('div', { class: 'seg', role: 'tablist' },
      h('button', { type: 'button', class: isLogin ? 'on' : '', onclick: () => renderAuth('login') }, 'Log in'),
      h('button', { type: 'button', class: isLogin ? '' : 'on', onclick: () => renderAuth('register') }, 'Create account')),
    field('Username', h('input', { name: 'username', autocomplete: 'username', required: true, maxlength: 24 })),
    !isLogin && field('Display name', h('input', { name: 'name', autocomplete: 'nickname', required: true, maxlength: 40 }), 'What your friends will see'),
    field('Password', h('input', { name: 'password', type: 'password', autocomplete: isLogin ? 'current-password' : 'new-password', required: true, minlength: 8 }),
      !isLogin && 'At least 8 characters'),
    formError(),
    h('button', { class: 'btn primary block', type: 'submit' }, isLogin ? 'Log in' : 'Create account'),
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(form));
    const btn = $('button[type=submit]', form);
    btn.disabled = true;
    try {
      const { user } = await api('POST', isLogin ? '/api/login' : '/api/register', body);
      clearOfflineData();
      state.me = user;
      await startApp();
    } catch (err) {
      showFormError(form, err.message);
      btn.disabled = false;
    }
  });
  $app.replaceChildren(h('div', { class: 'auth' },
    h('div', { class: 'auth-card' },
      h('div', { class: 'brand big' }, h('img', { class: 'brand-mark', src: '/icons/icon-192.png', alt: '' }), 'Wander'),
      h('p', { class: 'tagline' }, 'Plan trips with your people — chat, itinerary and who-owes-whom in one place.'),
      form)));
  $('input', form).focus();
}

async function logout() {
  try { await api('POST', '/api/logout', {}); } catch { /* ignore */ }
  clearOfflineData();
  stopPolling();
  clearInterval(state.tripsTimer);
  state.me = null;
  state.trip = null;
  location.hash = '';
  renderAuth();
}

// ---------------------------------------------------------------------------
// Shell & sidebar
// ---------------------------------------------------------------------------
async function startApp() {
  await loadTrips();
  $app.replaceChildren(h('div', { class: 'shell', id: 'shell' },
    h('aside', { class: 'sidebar', id: 'sidebar' }),
    h('main', { class: 'main', id: 'main' })));
  renderSidebar();
  clearInterval(state.tripsTimer);
  state.tripsTimer = setInterval(async () => {
    if (document.hidden || !state.me) return;
    try { await loadTrips(); renderSidebar(); } catch { /* offline — try again later */ }
  }, 20000);
  await route();
}

async function loadTrips() {
  const { trips } = await api('GET', '/api/trips');
  state.trips = trips;
}

function renderSidebar() {
  const el = $('#sidebar');
  if (!el) return;
  const activeId = state.trip?.id;
  el.replaceChildren(
    h('div', { class: 'brand' }, h('img', { class: 'brand-mark', src: '/icons/icon-192.png', alt: '' }), 'Wander'),
    h('div', { class: 'side-actions' },
      h('button', { class: 'btn primary', onclick: openNewTripModal }, '+ New trip'),
      h('button', { class: 'btn ghost', onclick: openJoinModal }, 'Join with code')),
    h('a', { href: '#/', class: `trip-link home-link ${activeId ? '' : 'active'}`, 'aria-current': activeId ? null : 'page' }, 'Home'),
    h('h3', { class: 'side-heading' }, 'Your trips'),
    state.trips.length
      ? h('nav', { class: 'trip-list', 'aria-label': 'Your trips' }, state.trips.map((t) =>
        h('a', { href: `#/t/${t.id}`, class: `trip-link ${t.id === activeId ? 'active' : ''}`, 'aria-current': t.id === activeId ? 'page' : null },
          h('span', { class: 'trip-link-name' }, h('span', {}, t.name),
            t.id !== activeId && t.unread > 0 && h('span', {
              class: `badge ${t.mentioned ? 'mention' : ''}`,
              'aria-label': `${t.unread} unread${t.mentioned ? ', you were mentioned' : ''}`,
            }, t.mentioned ? `@ ${t.unread}` : String(t.unread))),
          h('span', { class: 'trip-link-sub' }, [t.destination, fmtRange(t.startDate, t.endDate)].filter(Boolean).join(' · ') || 'No dates yet'),
          h('span', { class: 'trip-link-meta' }, `${t.memberCount} ${t.memberCount === 1 ? 'person' : 'people'}`))))
      : h('p', { class: 'muted small side-empty' }, 'No trips yet. Create one, or join a friend’s with their invite code.'),
    h('div', { class: 'side-foot' },
      avatar(state.me),
      h('div', { class: 'side-user' }, h('strong', {}, state.me.name), h('span', { class: 'muted small' }, `@${state.me.username}`)),
      h('button', { class: 'btn ghost small', onclick: logout }, 'Log out')),
  );
}

// ---------------------------------------------------------------------------
// Home: upcoming trips, what needs attention, calendar across all trips
// ---------------------------------------------------------------------------
function tripPhase(t, today = todayStr()) {
  if (!t.startDate) return 'undated';
  const end = t.endDate || t.startDate;
  if (end < today) return 'past';
  if (t.startDate <= today) return 'now';
  return 'upcoming';
}

function countdown(t) {
  const today = todayStr();
  const phase = tripPhase(t, today);
  if (phase === 'undated') return 'No dates yet';
  if (phase === 'past') return `Ended ${fmtRange(t.endDate || t.startDate, '').replace('From ', '')}`;
  if (phase === 'now') {
    const n = daysBetween(t.startDate, today) + 1;
    const total = daysBetween(t.startDate, t.endDate || t.startDate) + 1;
    return `Happening now · day ${n} of ${total}`;
  }
  const d = daysBetween(today, t.startDate);
  if (d === 1) return 'Tomorrow!';
  if (d <= 60) return `In ${d} days`;
  return `In ${Math.round(d / 7)} weeks`;
}

async function renderHome() {
  stopPolling();
  state.trip = null;
  $('#shell')?.classList.remove('has-trip');
  renderSidebar();
  const main = $('#main');
  if (!state.home) main.replaceChildren(h('div', { class: 'home' }, h('p', { class: 'muted' }, 'Loading…')));
  try {
    state.home = await api('GET', '/api/home');
  } catch (err) {
    if (state.trip || !state.me) return;
    main.replaceChildren(h('div', { class: 'home' }, h('div', { class: 'empty' },
      h('h3', {}, 'Couldn’t load your home page'),
      h('p', { class: 'muted' }, err.status === 404
        ? 'The server is running an older version of Wander. Restart it (Ctrl+C, then npm start) and try again.'
        : err.message),
      h('button', { class: 'btn primary', onclick: () => renderHome() }, 'Retry'))));
    return;
  }
  if (state.trip || !state.me) return; // navigated away while loading
  if (!state.calMonth) {
    const today = todayStr();
    const next = state.home.trips.filter((t) => ['now', 'upcoming'].includes(tripPhase(t, today)))
      .sort((x, y) => x.startDate.localeCompare(y.startDate))[0];
    state.calMonth = (next && tripPhase(next, today) === 'upcoming' ? next.startDate : today).slice(0, 7);
  }
  drawHome();
}

function drawHome() {
  const { trips } = state.home;
  const today = todayStr();
  const first = state.me.name.split(' ')[0];
  const main = $('#main');

  if (!trips.length) {
    main.replaceChildren(h('div', { class: 'welcome' },
      h('img', { class: 'welcome-mark', src: '/icons/icon-192.png', alt: '' }),
      h('h1', {}, `Hi ${first} — where to next?`),
      h('p', { class: 'muted' }, 'Each trip has its own members, chat, itinerary and money tracker. Plan a weekend with your partner and a festival with friends without the two ever mixing.'),
      h('div', { class: 'welcome-actions' },
        h('button', { class: 'btn primary', onclick: openNewTripModal }, '+ Plan a new trip'),
        h('button', { class: 'btn ghost', onclick: openJoinModal }, 'I have an invite code'),
        h('button', { class: 'btn ghost mobile-only', onclick: logout }, 'Log out'))));
    return;
  }

  const active = trips.filter((t) => tripPhase(t, today) !== 'past')
    .sort((x, y) => (x.startDate || '9999').localeCompare(y.startDate || '9999'));
  const past = trips.filter((t) => tripPhase(t, today) === 'past').sort((x, y) => y.startDate.localeCompare(x.startDate));
  const next = active.find((t) => t.startDate);
  const summary = next
    ? `${active.length} ${active.length === 1 ? 'trip' : 'trips'} on the go · ${next.name}: ${countdown(next).toLowerCase()}`
    : `${trips.length} ${trips.length === 1 ? 'trip' : 'trips'}`;

  const prevScroll = $('.home', main)?.scrollTop || 0; // keep position when the calendar redraws
  main.replaceChildren(h('div', { class: 'home' },
    h('div', { class: 'panel-head' },
      h('div', {}, h('h1', {}, `Hi ${first}`), h('p', { class: 'muted' }, summary)),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn primary', onclick: openNewTripModal }, '+ New trip'),
        h('button', { class: 'btn ghost', onclick: openJoinModal }, 'Join'),
        h('button', { class: 'btn ghost mobile-only', onclick: logout }, 'Log out'))),
    active.length > 0 && h('section', {}, h('h2', { class: 'section-title' }, 'Up next'),
      h('div', { class: 'trip-cards' }, active.map(tripCard))),
    h('div', { class: 'home-grid' }, attentionCard(trips), calendarCard(trips)),
    past.length > 0 && h('details', { class: 'past-trips' },
      h('summary', {}, `Past trips (${past.length})`),
      h('div', { class: 'trip-cards' }, past.map(tripCard)))));
  $('.home', main).scrollTop = prevScroll;
}

function tripCard(t) {
  const c = t.counts;
  const pct = c.total ? Math.round((100 * c.booked) / c.total) : 0;
  const bal = t.myBalance;
  return h('a', { href: `#/t/${t.id}`, class: 'trip-card' },
    h('span', { class: `trip-card-stripe c${tripSlot(t.colorIndex)}`, 'aria-hidden': 'true' }),
    h('div', { class: 'trip-card-top' },
      h('h3', {}, t.name),
      t.unread > 0 && h('span', { class: `badge ${t.mentioned ? 'mention' : ''}`, 'aria-label': `${t.unread} unread` }, t.mentioned ? `@ ${t.unread}` : String(t.unread))),
    h('p', { class: 'muted small' }, [t.destination, fmtRange(t.startDate, t.endDate)].filter(Boolean).join(' · ') || 'No destination or dates yet'),
    h('p', { class: 'countdown' }, countdown(t)),
    c.total > 0
      ? h('div', { class: 'card-progress' },
        h('div', { class: 'meter thin', role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': c.total, 'aria-valuenow': c.booked, 'aria-label': 'Items booked' },
          h('span', { class: 'meter-fill', style: { width: `${pct}%` } })),
        h('span', { class: 'small muted' }, `${c.booked} of ${c.total} booked${c.idea ? ` · ${c.idea} ${c.idea === 1 ? 'idea' : 'ideas'}` : ''}`))
      : h('p', { class: 'small muted' }, 'Nothing planned yet'),
    h('div', { class: 'trip-card-foot' },
      h('span', { class: 'avatar-row' }, t.members.slice(0, 5).map((m) => avatar(m, 'sm')), t.members.length > 5 && h('span', { class: 'small muted' }, ` +${t.members.length - 5}`)),
      t.myRsvp == null
        ? h('span', { class: 'pill warn' }, 'RSVP needed')
        : h('span', { class: 'small muted' }, bal > 0 ? `you’re owed ${formatMoney(bal, t.currency)}` : bal < 0 ? `you owe ${formatMoney(-bal, t.currency)}` : 'all square')));
}

function attentionCard(trips) {
  const today = todayStr();
  const tasks = [];
  for (const t of trips) {
    const live = tripPhase(t, today) !== 'past';
    if (t.mentioned) tasks.push({ tag: 'Mention', text: `You were mentioned in ${t.name}`, href: `#/t/${t.id}/chat`, rank: 0 });
    if (live && t.myRsvp == null) tasks.push({ tag: 'RSVP', text: `Tell ${t.name} if you’re coming`, href: `#/t/${t.id}/people`, rank: 1 });
    for (const o of t.iOwe) tasks.push({ tag: 'Payment', text: `Pay ${o.name} ${formatMoney(o.amount, t.currency)}`, sub: t.name, href: `#/t/${t.id}/money`, rank: 2 });
    for (const p of t.openPolls) if (!p.voted) tasks.push({ tag: 'Poll', text: `Vote: ${p.question}`, sub: t.name, href: `#/t/${t.id}/chat`, rank: 3 });
    if (live) {
      for (const it of t.toBook) {
        tasks.push({ tag: 'To book', text: `Book ${it.title}`, sub: [t.name, it.date && fmtDay(it.date)].filter(Boolean).join(' · '), href: `#/t/${t.id}/itinerary`, rank: 4, date: it.date || '9999' });
      }
    }
  }
  tasks.sort((a, b) => a.rank - b.rank || (a.date || '').localeCompare(b.date || ''));
  const shown = tasks.slice(0, 8);
  return h('section', { class: 'card attention' },
    h('h2', { class: 'section-title' }, 'Needs your attention'),
    shown.length
      ? h('ul', { class: 'task-list' }, shown.map((x) => h('li', {},
        h('a', { href: x.href },
          h('span', { class: 'task-tag' }, x.tag),
          h('span', { class: 'task-text' }, h('span', {}, x.text), x.sub && h('span', { class: 'muted small' }, x.sub)),
          h('span', { class: 'muted', 'aria-hidden': 'true' }, '›')))))
      : h('p', { class: 'square' }, 'Nothing needs you right now.'),
    tasks.length > shown.length && h('p', { class: 'muted small' }, `+ ${tasks.length - shown.length} more`));
}

function calendarCard(trips) {
  const [y, m] = state.calMonth.split('-').map(Number);
  const firstOfMonth = new Date(y, m - 1, 1);
  const offset = (firstOfMonth.getDay() + 6) % 7; // Monday-first weeks
  const start = addDays(dayStr(firstOfMonth), -offset);
  const today = todayStr();
  const monthKey = state.calMonth;
  const dated = trips.filter((t) => t.startDate);
  const itemsByDay = new Map();
  for (const t of trips) for (const it of t.items) {
    if (!itemsByDay.has(it.date)) itemsByDay.set(it.date, []);
    itemsByDay.get(it.date).push({ ...it, trip: t });
  }
  const tripsOn = (d) => dated.filter((t) => t.startDate <= d && d <= (t.endDate || t.startDate));
  const shift = (n) => {
    const d = new Date(y, m - 1 + n, 1);
    state.calMonth = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
    drawHome();
  };
  const weekdays = Array.from({ length: 7 }, (_, i) => parseDay(addDays('2024-01-01', i)).toLocaleDateString(undefined, { weekday: 'narrow' }));
  const cells = [];
  const inView = new Set();
  for (let i = 0; i < 42; i++) {
    const d = addDays(start, i);
    const ts = tripsOn(d);
    const its = itemsByDay.get(d) || [];
    if (d.startsWith(monthKey)) ts.forEach((t) => inView.add(t));
    const label = `${fmtDay(d)}${ts.length ? ': ' + ts.map((t) => t.name).join(', ') : ''}${its.length ? `, ${its.length} planned` : ''}`;
    cells.push(h('button', {
      class: `cal-cell ${d.startsWith(monthKey) ? '' : 'out'} ${d === today ? 'today' : ''} ${d === state.calDay ? 'sel' : ''}`,
      'aria-label': label, title: label, 'aria-pressed': String(d === state.calDay),
      onclick: () => { state.calDay = state.calDay === d ? null : d; drawHome(); },
    },
    h('span', { class: 'cal-num' }, String(parseDay(d).getDate())),
    h('span', { class: 'cal-bands', 'aria-hidden': 'true' },
      ts.slice(0, 3).map((t) => h('span', {
        class: `cal-band c${tripSlot(t.colorIndex)} ${d === t.startDate ? 'first' : ''} ${d === (t.endDate || t.startDate) ? 'last' : ''}`,
      }))),
    its.length > 0 && h('span', { class: 'cal-items', 'aria-hidden': 'true' }, `${its.length}`)));
  }
  const sel = state.calDay;
  const selItems = sel ? (itemsByDay.get(sel) || []).sort((a, b) => (a.time || '99').localeCompare(b.time || '99')) : [];
  return h('section', { class: 'card calendar' },
    h('div', { class: 'card-head' },
      h('h2', { class: 'section-title' }, firstOfMonth.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })),
      h('div', { class: 'btn-row' },
        h('button', { class: 'icon-btn', 'aria-label': 'Previous month', onclick: () => shift(-1) }, '‹'),
        h('button', { class: 'btn small ghost', onclick: () => { state.calMonth = today.slice(0, 7); state.calDay = today; drawHome(); } }, 'Today'),
        h('button', { class: 'icon-btn', 'aria-label': 'Next month', onclick: () => shift(1) }, '›'))),
    h('div', { class: 'cal-grid' }, weekdays.map((w) => h('span', { class: 'cal-wd', 'aria-hidden': 'true' }, w)), cells),
    inView.size > 0 && h('ul', { class: 'legend cal-legend' }, [...inView].map((t) => h('li', {},
      h('span', { class: `swatch c${tripSlot(t.colorIndex)}`, 'aria-hidden': 'true' }), h('a', { href: `#/t/${t.id}` }, t.name)))),
    sel && h('div', { class: 'cal-day' },
      h('h3', {}, fmtDay(sel)),
      tripsOn(sel).length === 0 && selItems.length === 0 && h('p', { class: 'muted small' }, 'Nothing on this day.'),
      tripsOn(sel).map((t) => h('p', { class: 'small' }, h('span', { class: `swatch c${tripSlot(t.colorIndex)}`, 'aria-hidden': 'true' }), ' ', h('a', { href: `#/t/${t.id}` }, t.name),
        h('span', { class: 'muted' }, ` · day ${daysBetween(t.startDate, sel) + 1}`))),
      selItems.length > 0 && h('ul', { class: 'cal-day-items' }, selItems.map((it) => h('li', {},
        h('a', { href: `#/t/${it.trip.id}/itinerary` },
          h('span', { class: 'item-time' }, it.time || '—'),
          h('span', {}, h('span', { class: `type-dot type-${it.type}`, 'aria-hidden': 'true' }), ` ${it.title}`),
          h('span', { class: 'muted small' }, `${it.trip.name} · ${ITEM_STATUSES[it.status]?.label || ''}`)))))));
}

// ---------------------------------------------------------------------------
// Routing: #/t/<tripId>/<tab>
// ---------------------------------------------------------------------------
async function route() {
  if (!state.me) return;
  const [, kind, id, tab] = location.hash.replace(/^#/, '').split('/');
  if (kind !== 't' || !id) return renderHome();
  const nextTab = TABS.some((t) => t.key === tab) ? tab : 'itinerary';
  if (state.trip?.id !== id) {
    await openTrip(id, nextTab);
  } else if (state.tab !== nextTab) {
    state.tab = nextTab;
    renderTabs();
    renderPanel();
  }
}
window.addEventListener('hashchange', route);
const goTab = (tab) => { location.hash = `#/t/${state.trip.id}/${tab}`; };

// ---------------------------------------------------------------------------
// Trip view
// ---------------------------------------------------------------------------
async function openTrip(id, tab) {
  stopPolling();
  let trip;
  try {
    ({ trip } = await api('GET', `/api/trips/${id}`));
  } catch (err) {
    toast(err.message);
    location.hash = '';
    return;
  }
  state.trip = trip;
  state.tab = tab;
  state.scoreDraft = null;
  state.itFilter = 'all';
  state.itStatus = 'all';
  state.openComments = new Set();
  state.openReceipts = new Set();
  state.map = null;
  state.commentDrafts = {};
  state.panelStale = false;
  state.lastSeq = 0;
  state.lastMsg = null;
  $('#shell').classList.add('has-trip');
  renderSidebar();
  $('#main').replaceChildren(
    h('header', { class: 'trip-header', id: 'trip-header' }),
    h('nav', { class: 'tabs', id: 'tabs', 'aria-label': 'Trip sections' }),
    h('div', { class: 'trip-body', id: 'trip-body' },
      h('section', { class: 'panel', id: 'panel' }),
      h('section', { class: 'chat', id: 'chat', 'aria-label': 'Group chat' })),
  );
  renderTripHeader();
  renderTabs();
  renderPanel();
  renderChat();
  await pollOnce();
  state.pollTimer = setInterval(() => { if (!document.hidden) pollOnce(); }, 3000);
}

function stopPolling() {
  clearInterval(state.pollTimer);
  state.pollTimer = null;
}
// Apply a deferred re-render once focus leaves a field in the panel. The delay
// lets a click on e.g. a "Post" button land before the DOM is replaced.
document.addEventListener('focusout', (e) => {
  if (!state.panelStale || !$('#panel')?.contains(e.target)) return;
  setTimeout(() => {
    const a = document.activeElement;
    if (state.panelStale && !($('#panel')?.contains(a) && a.matches('input, textarea, select'))) renderPanel();
  }, 250);
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.trip) pollOnce(); });

// Apply a fresh trip payload from the server and re-render dependent views.
// force=false (background refresh): if the user is typing in the panel, defer
// the re-render until they leave the field so we don't wipe their input.
function setTrip(trip, force = true) {
  state.trip = trip;
  const s = state.trips.find((t) => t.id === trip.id);
  if (s) Object.assign(s, { name: trip.name, destination: trip.destination, startDate: trip.startDate, endDate: trip.endDate, memberCount: trip.memberIds.length });
  renderSidebar();
  renderTripHeader();
  const panel = $('#panel');
  const typing = panel?.contains(document.activeElement) && document.activeElement.matches('input, textarea, select');
  if (!force && typing) state.panelStale = true;
  else renderPanel();
  refreshPolls();
  $('#chat-count') && ($('#chat-count').textContent = `${trip.memberIds.length} ${trip.memberIds.length === 1 ? 'member' : 'members'}`);
}

// Serialised poll: if a poll is in flight, schedule exactly one more after it.
let pollRunning = null;
let pollAgain = false;
function pollOnce() {
  if (pollRunning) { pollAgain = true; return pollRunning; }
  pollRunning = (async () => {
    do {
      pollAgain = false;
      const t = state.trip;
      if (!t) break;
      try {
        const read = !document.hidden;
        const r = await api('GET', `/api/trips/${t.id}/poll?after=${state.lastSeq}${read ? '&read=1' : ''}`);
        if (state.trip?.id !== t.id) break;
        addMessages(r.messages);
        const sum = state.trips.find((x) => x.id === t.id);
        if (read && sum && (sum.unread || sum.mentioned)) { sum.unread = 0; sum.mentioned = false; renderSidebar(); }
        if (r.version !== state.trip.version) {
          const { trip } = await api('GET', `/api/trips/${t.id}`);
          if (state.trip?.id === t.id) setTrip(trip, false);
        }
      } catch (err) {
        if (err.status === 404) {
          toast('You no longer have access to that trip');
          await loadTrips();
          location.hash = '';
        }
        break;
      }
    } while (pollAgain);
  })().finally(() => { pollRunning = null; });
  return pollRunning;
}

function renderTripHeader() {
  const t = state.trip;
  const el = $('#trip-header');
  if (!el) return;
  const members = t.memberIds.map(userOf);
  el.replaceChildren(
    h('button', { class: 'icon-btn back-btn', 'aria-label': 'Back to trips', onclick: () => { location.hash = ''; } }, '←'),
    h('div', { class: 'trip-title' },
      h('h1', {}, t.name),
      h('p', { class: 'muted' }, [t.destination, fmtRange(t.startDate, t.endDate)].filter(Boolean).join('   ·   ') || 'Add a destination and dates in People → Trip details')),
    h('button', { class: 'avatar-stack', title: 'People', 'aria-label': `${members.length} members — open People`, onclick: () => goTab('people') },
      members.slice(0, 5).map((m) => avatar(m)),
      members.length > 5 && h('span', { class: 'avatar more' }, `+${members.length - 5}`)),
  );
}

function renderTabs() {
  const el = $('#tabs');
  if (!el) return;
  el.replaceChildren(...TABS.map((tab) => h('a', {
    href: `#/t/${state.trip.id}/${tab.key}`,
    class: `tab ${state.tab === tab.key ? 'on' : ''} ${tab.narrowOnly ? 'narrow-only' : ''}`,
    'aria-current': state.tab === tab.key ? 'page' : null,
  }, tab.label)));
  $('#trip-body').classList.toggle('show-chat', state.tab === 'chat');
}

function renderPanel() {
  const panel = $('#panel');
  if (!panel || !state.trip) return;
  state.panelStale = false;
  const tab = state.tab === 'chat' ? 'itinerary' : state.tab; // chat tab = itinerary panel hidden on narrow screens
  const render = { itinerary: renderItinerary, discover: renderDiscover, map: renderMap, money: renderMoney, score: renderScore, people: renderPeople }[tab];
  panel.replaceChildren(...render().flat().filter(Boolean)); // optional sections may be false
  if (state.tab === 'chat') $('#chat-input')?.focus();
}

// ---------------------------------------------------------------------------
// Itinerary
// ---------------------------------------------------------------------------
function renderItinerary() {
  const t = state.trip;
  const { total } = tripTotals(t.items, t.memberIds.length);
  const items = t.items.filter((i) => (state.itFilter === 'all' || i.type === state.itFilter) && (state.itStatus === 'all' || i.status === state.itStatus));
  const booked = t.items.filter((i) => i.status === 'booked').length;
  const pct = t.items.length ? Math.round((100 * booked) / t.items.length) : 0;

  const groups = new Map();
  for (const it of [...items].sort((a, b) =>
    (a.date || '9999') .localeCompare(b.date || '9999') ||
    (a.time || '99:99').localeCompare(b.time || '99:99') ||
    a.createdAt - b.createdAt)) {
    const k = it.date || '';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }

  const head = h('div', { class: 'panel-head' },
    h('div', {},
      h('h2', {}, 'Itinerary'),
      h('p', { class: 'muted small' }, `${t.items.length} ${t.items.length === 1 ? 'item' : 'items'} · ${money(total)} total`)),
    h('div', { class: 'btn-row' },
      t.items.length > 0 && h('button', { class: 'btn ghost small', title: 'Download for Apple/Google/Outlook calendar', onclick: () => download(`${slug(t.name)}.ics`, buildIcs(t), 'text/calendar') }, 'Export calendar'),
      t.items.length > 0 && h('button', { class: 'btn ghost small', title: 'Download itinerary & balances as a spreadsheet', onclick: () => download(`${slug(t.name)}.csv`, buildCsv(t), 'text/csv') }, 'Export spreadsheet'),
      h('button', { class: 'btn primary', onclick: () => openItemModal() }, '+ Add item')));

  const progress = t.items.length > 0 && h('div', { class: 'progress-row' },
    h('div', { class: 'meter thin', role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': t.items.length, 'aria-valuenow': booked, 'aria-label': 'Items booked' },
      h('span', { class: 'meter-fill', style: { width: `${pct}%` } })),
    h('span', { class: 'small muted' }, `${booked} of ${t.items.length} booked`));

  const filters = h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter by type' },
    [['all', 'All'], ...Object.entries(ITEM_TYPES).map(([k, v]) => [k, v.label])].map(([k, label]) =>
      h('button', {
        class: `chip ${state.itFilter === k ? 'on' : ''}`, 'aria-pressed': String(state.itFilter === k),
        onclick: () => { state.itFilter = k; renderPanel(); },
      }, label)),
    h('span', { class: 'chip-sep', 'aria-hidden': 'true' }),
    [['all', 'Any status'], ...Object.entries(ITEM_STATUSES).map(([k, v]) => [k, v.label])].map(([k, label]) =>
      h('button', {
        class: `chip ${state.itStatus === k ? 'on' : ''}`, 'aria-pressed': String(state.itStatus === k),
        onclick: () => { state.itStatus = k; renderPanel(); },
      }, label)));

  if (!t.items.length) {
    return [head, h('div', { class: 'empty' },
      h('h3', {}, 'Nothing planned yet'),
      h('p', { class: 'muted' }, 'Add the flights, the place you’re staying, that restaurant everyone keeps mentioning. Prices and who-paid feed straight into Money.'),
      h('button', { class: 'btn primary', onclick: () => openItemModal() }, 'Add the first item'))];
  }
  if (!items.length) return [head, progress, filters, h('p', { class: 'muted empty-filter' }, 'Nothing matches these filters.')];

  return [head, progress, filters, ...[...groups].map(([date, list]) => {
    const dayTotal = list.reduce((s, i) => s + (i.amount || 0), 0);
    const dayNo = date && t.startDate ? Math.round((parseDay(date) - parseDay(t.startDate)) / 86400000) + 1 : null;
    return h('section', { class: 'day' },
      h('div', { class: 'day-head' },
        h('h3', {}, date ? fmtDay(date) : 'Not scheduled yet'),
        dayNo != null && dayNo >= 1 && h('span', { class: 'pill' }, `Day ${dayNo}`),
        h('span', { class: 'muted small day-total' }, dayTotal ? money(dayTotal) : '')),
      list.map(itemCard));
  })];
}

function easeText(e) { return e ? `Ease ${e}/5` : null; }
function easeDots(e) {
  if (!e) return null;
  return h('span', { class: 'ease', title: `Ease of access: ${e} out of 5` },
    h('span', { class: 'ease-dots', 'aria-hidden': 'true' }, '●'.repeat(e) + '○'.repeat(5 - e)),
    h('span', { class: 'sr-only' }, easeText(e)));
}

function withMentions(text) {
  const users = Object.values(state.trip?.users || {}).filter((u) => u.username);
  if (!users.length) return [text];
  const re = new RegExp(`(^|[^\\w@])@(${users.map((u) => escapeRe(u.username)).sort((a, b) => b.length - a.length).join('|')})(?![\\w-]|\\.\\w)`, 'gi');
  const out = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index + m[1].length;
    out.push(text.slice(last, at));
    const isMe = m[2].toLowerCase() === state.me.username.toLowerCase();
    out.push(h('span', { class: `mention ${isMe ? 'me' : ''}` }, `@${m[2]}`));
    last = at + 1 + m[2].length;
  }
  out.push(text.slice(last));
  return out;
}

function itemCard(it) {
  const type = ITEM_TYPES[it.type];
  const st = ITEM_STATUSES[it.status] || ITEM_STATUSES.tobook;
  const shares = itemShares(it);
  const myShare = shares[state.me.id];
  const people = Object.keys(shares);
  const splitTitle = people.map((u) => `${userOf(u).name}: ${money(shares[u])}`).join('\n');
  const voted = it.votes.includes(state.me.id);
  const open = state.openComments.has(it.id);
  const safeLink = /^https?:\/\//i.test(it.link || '') ? it.link : null;
  let host = '';
  try { host = safeLink ? new URL(safeLink).hostname.replace(/^www\./, '') : ''; } catch { /* ignore */ }
  return h('article', { class: `item type-${it.type} status-${it.status}` },
    h('div', { class: 'item-main' },
      h('div', { class: 'item-title-row' },
        h('h4', { class: 'item-title' }, it.title),
        h('button', { class: `status-pill st-${it.status}`, title: 'Click to change status', 'aria-label': `Status: ${st.label}. Click to change.`, onclick: () => cycleStatus(it) }, st.label)),
      h('div', { class: 'item-meta' },
        [it.time && h('span', { class: 'item-time' }, it.time), h('span', { class: 'type-label' }, h('span', { class: `type-dot type-${it.type}`, 'aria-hidden': 'true' }), type.label), it.location && h('span', {}, it.location), easeDots(it.ease)]
          .filter(Boolean).flatMap((n, i) => (i ? [h('span', { class: 'dot', 'aria-hidden': 'true' }, '·'), n] : [n]))),
      (it.bookingRef || safeLink) && h('div', { class: 'item-booking small' },
        it.bookingRef && h('span', {}, 'Ref ', h('code', {}, it.bookingRef)),
        safeLink && h('a', { href: safeLink, target: '_blank', rel: 'noopener noreferrer' }, host)),
      it.notes && h('p', { class: 'item-notes' }, it.notes),
      h('div', { class: 'item-social' },
        h('button', {
          class: `social-btn ${voted ? 'on' : ''}`, 'aria-pressed': String(voted),
          title: it.votes.length ? `Liked by ${it.votes.map(nameOf).join(', ')}` : 'Like this',
          onclick: () => toggleVote(it),
        }, `${voted ? 'Liked' : 'Like'}${it.votes.length ? ` · ${it.votes.length}` : ''}`),
        h('button', {
          class: `social-btn ${open ? 'on' : ''}`, 'aria-expanded': String(open),
          onclick: () => { if (open) state.openComments.delete(it.id); else state.openComments.add(it.id); renderPanel(); if (!open) $(`#c-${it.id}`)?.focus(); },
        }, it.comments.length ? `Comments · ${it.comments.length}` : 'Comment'),
        h('button', {
          class: `social-btn ${state.openReceipts.has(it.id) ? 'on' : ''}`, 'aria-expanded': String(state.openReceipts.has(it.id)),
          onclick: () => { if (state.openReceipts.has(it.id)) state.openReceipts.delete(it.id); else state.openReceipts.add(it.id); renderPanel(); },
        }, it.receipts?.length ? `Receipts · ${it.receipts.length}` : 'Receipt'),
        it.geo && h('button', { class: 'social-btn', title: 'Show on map', onclick: () => { state.map = { ...(state.map || {}), tripId: state.trip.id, selected: it.id, focus: it.id }; goTab('map'); } }, 'Show on map')),
      open && commentThread(it),
      state.openReceipts.has(it.id) && receiptStrip(it)),
    h('div', { class: 'item-cost' },
      h('strong', {}, it.originalAmount || it.amount ? formatMoney(it.originalAmount ?? it.amount, it.currency || state.trip.currency) : 'Free'),
      it.currency && it.currency !== state.trip.currency && it.amount > 0 && h('span', { class: 'muted small', title: `at 1 ${it.currency} = ${formatRate(state.trip.rates[it.currency] || 0)} ${state.trip.currency}` }, `≈ ${money(it.amount)}`),
      it.amount > 0 && h('span', { class: 'muted small' }, `paid by ${nameOf(it.payerId)}`),
      it.amount > 0 && h('span', { class: 'muted small', title: splitTitle },
        it.split.mode === 'custom' ? `custom split · ${people.length}` : `split ${people.length} ${people.length === 1 ? 'way' : 'ways'}`),
      myShare > 0 && h('span', { class: 'small my-share' }, `your share ${money(myShare)}`)),
    h('div', { class: 'item-actions' },
      h('button', { class: 'link-btn', 'aria-label': `Edit ${it.title}`, onclick: () => openItemModal(it) }, 'Edit'),
      h('button', { class: 'link-btn', 'aria-label': `Duplicate ${it.title}`, onclick: () => openItemModal(it, { copy: true }) }, 'Duplicate'),
      h('button', { class: 'link-btn danger-link', 'aria-label': `Delete ${it.title}`, onclick: () => deleteItem(it) }, 'Delete')),
  );
}

function commentThread(it) {
  const input = h('input', { id: `c-${it.id}`, placeholder: 'Add a comment…', maxlength: 1000, value: state.commentDrafts[it.id] || '', 'aria-label': `Comment on ${it.title}` });
  input.addEventListener('input', () => { state.commentDrafts[it.id] = input.value; });
  const form = h('form', { class: 'comment-form' }, input, h('button', { class: 'btn small primary', type: 'submit' }, 'Post'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    try {
      const { trip } = await api('POST', `/api/trips/${state.trip.id}/items/${it.id}/comments`, { text });
      delete state.commentDrafts[it.id];
      setTrip(trip);
      $(`#c-${it.id}`)?.focus();
    } catch (err) { toast(err.message); }
  });
  return h('div', { class: 'comments' },
    it.comments.map((c) => h('div', { class: 'comment' },
      avatar(userOf(c.userId), 'sm'),
      h('div', { class: 'comment-body' },
        h('div', { class: 'comment-head small' },
          h('strong', {}, userOf(c.userId).name), h('span', { class: 'muted' }, ` · ${relTime(c.ts)}`),
          c.userId === state.me.id && h('button', {
            class: 'link-btn', 'aria-label': 'Delete comment',
            onclick: async () => {
              try { setTrip((await api('DELETE', `/api/trips/${state.trip.id}/items/${it.id}/comments/${c.id}`)).trip); } catch (err) { toast(err.message); }
            },
          }, 'delete')),
        h('p', { class: 'comment-text' }, withMentions(c.text))))),
    form);
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------
const receiptUrl = (r) => `/api/trips/${state.trip.id}/receipts/${r.id}`;

// Re-encode in the browser: shrinks phone photos (incl. HEIC, which Safari can
// decode) to a ~1600px JPEG and strips EXIF metadata such as GPS location.
async function toJpeg(file, max = 1600, quality = 0.82) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('That file isn’t an image this browser can open'));
      i.src = url;
    });
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!blob) throw new Error('Couldn’t process that image');
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function uploadReceipts(it, files) {
  for (const file of files) {
    try {
      toast('Uploading receipt…');
      const blob = await toJpeg(file);
      const res = await fetch(`/api/trips/${state.trip.id}/items/${it.id}/receipts`, {
        method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob, credentials: 'same-origin',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
      setTrip(data.trip);
      toast('Receipt added');
    } catch (err) {
      toast(err instanceof TypeError ? 'You’re offline — try again when connected' : err.message);
      return;
    }
  }
}

function receiptStrip(it) {
  const input = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true });
  input.addEventListener('change', () => uploadReceipts(it, [...input.files].slice(0, 5 - it.receipts.length)));
  const canDelete = (r) => r.userId === state.me.id || state.trip.ownerId === state.me.id;
  return h('div', { class: 'receipts' },
    it.receipts.map((r) => h('div', { class: 'receipt' },
      h('button', { class: 'receipt-thumb', 'aria-label': 'Open receipt', onclick: () => viewReceipt(it, r) },
        h('img', { src: receiptUrl(r), alt: `Receipt for ${it.title}`, loading: 'lazy' })),
      canDelete(r) && h('button', {
        class: 'receipt-del', 'aria-label': 'Delete receipt', title: 'Delete',
        onclick: async () => {
          if (!(await confirmDialog('Delete receipt?', 'The photo is removed for everyone.', 'Delete', true))) return;
          try { setTrip((await api('DELETE', `/api/trips/${state.trip.id}/items/${it.id}/receipts/${r.id}`)).trip); } catch (err) { toast(err.message); }
        },
      }, '✕'))),
    it.receipts.length < 5 && h('button', { class: 'receipt-add', onclick: () => input.click() }, h('span', { 'aria-hidden': 'true' }, '+'), h('span', {}, 'Add photo')),
    input);
}

function viewReceipt(it, r) {
  openModal(`Receipt · ${it.title}`, h('div', { class: 'receipt-view' },
    h('img', { src: receiptUrl(r), alt: `Receipt for ${it.title}` }),
    h('p', { class: 'muted small' }, `Added by ${userOf(r.userId).name} · ${new Date(r.ts).toLocaleString()} · `,
      h('a', { href: receiptUrl(r), target: '_blank', rel: 'noopener' }, 'open full size'))), { wide: true });
}

function itemPayload(it, over = {}) {
  return {
    type: it.type, title: it.title, date: it.date, time: it.time, location: it.location, notes: it.notes,
    status: it.status, bookingRef: it.bookingRef, link: it.link, ease: it.ease, payerId: it.payerId,
    currency: it.currency || state.trip.currency,
    price: centsToInput(it.originalAmount ?? it.amount ?? 0),
    split: it.split.mode === 'custom'
      ? { mode: 'custom', amounts: Object.fromEntries(Object.entries(it.split.originalAmounts || it.split.amounts).map(([u, c]) => [u, centsToInput(c)])) }
      : it.split,
    ...over,
  };
}

async function cycleStatus(it) {
  const order = Object.keys(ITEM_STATUSES);
  const next = order[(order.indexOf(it.status) + 1) % order.length];
  try {
    setTrip((await api('PUT', `/api/trips/${state.trip.id}/items/${it.id}`, itemPayload(it, { status: next }))).trip);
    toast(`${it.title}: ${ITEM_STATUSES[next].label}`);
  } catch (err) { toast(err.message); }
}

async function toggleVote(it) {
  try { setTrip((await api('POST', `/api/trips/${state.trip.id}/items/${it.id}/vote`, {})).trip); } catch (err) { toast(err.message); }
}

async function deleteItem(it) {
  if (!(await confirmDialog('Delete item?', `“${it.title}” will be removed for everyone, and balances will be recalculated.`, 'Delete', true))) return;
  try {
    const { trip } = await api('DELETE', `/api/trips/${state.trip.id}/items/${it.id}`);
    setTrip(trip);
    pollOnce();
  } catch (err) { toast(err.message); }
}

function openItemModal(source, { copy = false, prefill = null } = {}) {
  const t = state.trip;
  const existing = copy ? null : source;
  // People selectable on this item: members + anyone already on it (ex-members)
  const ids = [...t.memberIds];
  if (source) {
    for (const u of [source.payerId, ...(source.split.participants || []), ...Object.keys(source.split.amounts || {})]) {
      if (u && !ids.includes(u)) ids.push(u);
    }
  }
  const people = ids.map(userOf);
  // Default split: members who are going (not "can't make it") and around on that date
  const defaultsFor = (date) => {
    const here = t.memberIds.filter((id) => presentOn(t.rsvp?.[id], date));
    return here.length ? here : [...t.memberIds];
  };
  const it = source ? { ...source } : {
    type: 'activity', status: 'tobook', bookingRef: '', link: '', title: '', date: '', time: '', location: '', notes: '',
    amount: 0, ease: null, payerId: state.me.id, split: { mode: 'equal', participants: [] }, ...prefill,
  };
  const customAmounts = it.split.mode === 'custom' ? (it.split.originalAmounts || it.split.amounts) : {};
  const startCur = it.currency || t.currency;
  const participants = new Set(it.split.mode === 'equal' && it.split.participants.length ? it.split.participants : defaultsFor(it.date));
  let participantsTouched = !!source;

  const typeSeg = h('div', { class: 'type-seg', role: 'radiogroup', 'aria-label': 'Type' },
    Object.entries(ITEM_TYPES).map(([k, v]) => h('label', { class: 'type-opt' },
      h('input', { type: 'radio', name: 'type', value: k, checked: it.type === k }),
      h('span', {}, h('span', { class: `type-dot type-${k}`, 'aria-hidden': 'true' }), v.label))));

  const startPrice = it.originalAmount ?? it.amount;
  const priceInput = h('input', { name: 'price', inputmode: 'decimal', placeholder: '0.00', value: startPrice ? centsToInput(startPrice) : '', autocomplete: 'off' });
  const curSelect = h('select', { name: 'currency', value: startCur, 'aria-label': 'Currency' }, CURRENCIES.map((c) => h('option', { value: c }, c)));
  const rateInput = h('input', { name: 'rate', inputmode: 'decimal', class: 'rate-input', autocomplete: 'off', value: t.rates[startCur] ? formatRate(t.rates[startCur]) : '', 'aria-label': 'Exchange rate' });
  const rateLabelFrom = h('span', {});
  const ratePreview = h('span', { class: 'muted' });
  const rateRow = h('div', { class: 'rate-row small' },
    h('span', {}, '1 '), rateLabelFrom, h('span', {}, ' = '), rateInput, h('span', {}, ` ${t.currency}`), ratePreview,
    h('span', { class: 'field-hint rate-hint' }, 'Changing the rate re-converts every item in this currency.'));

  const equalList = h('div', { class: 'split-people' }, people.map((p) => h('label', { class: 'check' },
    h('input', { type: 'checkbox', name: 'participant', value: p.id, checked: participants.has(p.id) }),
    avatar(p, 'sm'), h('span', {}, p.name + (p.isMember === false ? ' (left)' : '')))));
  const customList = h('div', { class: 'split-people custom' }, people.map((p) => h('label', { class: 'custom-row' },
    avatar(p, 'sm'), h('span', { class: 'custom-name' }, p.name),
    h('input', { name: `amt-${p.id}`, dataset: { uid: p.id }, inputmode: 'decimal', placeholder: '0.00', value: customAmounts[p.id] ? centsToInput(customAmounts[p.id]) : '' }))));
  const splitStatus = h('p', { class: 'split-status small', 'aria-live': 'polite' });

  const costSection = h('fieldset', { class: 'cost-section' },
    h('legend', {}, 'Who paid & how to split'),
    field('Paid by', h('select', { name: 'payerId', value: it.payerId || state.me.id }, people.map((p) => h('option', { value: p.id }, p.name)))),
    h('div', { class: 'seg small', role: 'radiogroup', 'aria-label': 'Split mode' },
      h('label', {}, h('input', { type: 'radio', name: 'mode', value: 'equal', checked: it.split.mode !== 'custom' }), h('span', {}, 'Split equally')),
      h('label', {}, h('input', { type: 'radio', name: 'mode', value: 'custom', checked: it.split.mode === 'custom' }), h('span', {}, 'Custom amounts'))),
    equalList, customList, splitStatus);

  const easeGroup = h('div', { class: 'ease-pick', role: 'radiogroup', 'aria-label': 'Ease of access' },
    [['', 'Not rated'], ['1', '1 · Hard'], ['2', '2'], ['3', '3 · OK'], ['4', '4'], ['5', '5 · Easy']].map(([v, label]) =>
      h('label', {}, h('input', { type: 'radio', name: 'ease', value: v, checked: String(it.ease ?? '') === v }), h('span', {}, label))));

  const statusSeg = h('div', { class: 'seg small', role: 'radiogroup', 'aria-label': 'Status' },
    Object.entries(ITEM_STATUSES).map(([k, v]) => h('label', {},
      h('input', { type: 'radio', name: 'status', value: k, checked: (it.status || 'tobook') === k }),
      h('span', {}, v.label))));

  const form = h('form', { class: 'item-form', novalidate: true },
    typeSeg,
    statusSeg,
    field('Title', h('input', { name: 'title', required: true, maxlength: 120, value: it.title, placeholder: 'e.g. Sagrada Família tour' })),
    h('div', { class: 'row' },
      field('Date', h('input', { name: 'date', type: 'date', value: it.date })),
      field('Time', h('input', { name: 'time', type: 'time', value: it.time })),
      field('Price', h('div', { class: 'price-input' }, priceInput, curSelect), 'Total, for everyone')),
    rateRow,
    field('Location', h('input', { name: 'location', maxlength: 200, value: it.location, placeholder: 'Optional' })),
    h('div', { class: 'row' },
      field('Booking reference', h('input', { name: 'bookingRef', maxlength: 100, value: it.bookingRef || '', placeholder: 'Optional', autocomplete: 'off' })),
      field('Link', h('input', { name: 'link', type: 'url', maxlength: 500, value: it.link || '', placeholder: 'https://…' }))),
    costSection,
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Ease of access'), easeGroup,
      h('span', { class: 'field-hint' }, 'How easy is it to get to and do? Transport links, accessibility, booking hassle. Feeds the trip score.')),
    field('Notes', h('textarea', { name: 'notes', rows: 2, maxlength: 1000, value: it.notes, placeholder: 'Booking refs, links, who’s bringing what…' })),
    formError(),
    h('div', { class: 'form-actions' },
      h('button', { type: 'button', class: 'btn ghost', onclick: closeModal }, 'Cancel'),
      h('button', { type: 'submit', class: 'btn primary' }, existing ? 'Save changes' : copy ? 'Add copy' : 'Add to itinerary')),
  );

  function update() {
    const price = parseMoney(priceInput.value);
    const custom = form.mode.value === 'custom';
    const cur = curSelect.value;
    const fmt = (c) => formatMoney(c, cur);
    const foreign = cur !== t.currency;
    rateRow.hidden = !foreign;
    rateLabelFrom.textContent = cur;
    const rate = parseRate(rateInput.value);
    ratePreview.textContent = foreign && price > 0 && rate ? `  → ${money(convertCents(price, rate))}` : foreign && !rate ? '  enter a rate' : '';
    costSection.hidden = !(price > 0);
    equalList.hidden = custom;
    customList.hidden = !custom;
    splitStatus.className = 'split-status small';
    if (!(price > 0)) return;
    if (custom) {
      let sum = 0;
      let bad = false;
      for (const inp of customList.querySelectorAll('input')) {
        const c = parseMoney(inp.value);
        if (c == null) bad = true; else sum += c;
      }
      const left = price - sum;
      if (bad) { splitStatus.textContent = 'One of the amounts isn’t a valid number'; splitStatus.classList.add('warn'); }
      else if (left === 0) { splitStatus.textContent = '✓ Adds up to the price'; splitStatus.classList.add('ok'); }
      else if (left > 0) { splitStatus.textContent = `${fmt(left)} still to assign`; splitStatus.classList.add('warn'); }
      else { splitStatus.textContent = `Over the price by ${fmt(-left)}`; splitStatus.classList.add('warn'); }
    } else {
      const n = equalList.querySelectorAll('input:checked').length;
      splitStatus.textContent = n ? `${fmt(Math.floor(price / n))}${price % n ? '–' + fmt(Math.ceil(price / n)) : ''} each · ${n} ${n === 1 ? 'person' : 'people'}` : 'Pick at least one person';
      if (!n) splitStatus.classList.add('warn');
    }
  }
  form.addEventListener('input', update);
  form.addEventListener('change', (e) => {
    if (e.target.name === 'participant') participantsTouched = true;
    if (e.target === curSelect) rateInput.value = t.rates[curSelect.value] ? formatRate(t.rates[curSelect.value]) : '';
    if (e.target.name === 'date' && !participantsTouched) {
      const here = new Set(defaultsFor(e.target.value));
      for (const box of equalList.querySelectorAll('input')) box.checked = here.has(box.value);
    }
    update();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const mode = fd.get('mode');
    const body = {
      type: fd.get('type'), title: fd.get('title'), date: fd.get('date'), time: fd.get('time'),
      location: fd.get('location'), notes: fd.get('notes'), price: fd.get('price') || '0',
      status: fd.get('status'), bookingRef: fd.get('bookingRef'), link: fd.get('link'),
      ease: fd.get('ease') || null, payerId: fd.get('payerId'),
      currency: fd.get('currency'), rate: fd.get('currency') !== t.currency ? fd.get('rate') : '',
      split: mode === 'custom'
        ? { mode, amounts: Object.fromEntries([...customList.querySelectorAll('input')].filter((i) => i.value.trim()).map((i) => [i.dataset.uid, i.value])) }
        : { mode, participants: fd.getAll('participant') },
    };
    const btn = $('button[type=submit]', form);
    btn.disabled = true;
    try {
      const url = existing ? `/api/trips/${t.id}/items/${existing.id}` : `/api/trips/${t.id}/items`;
      const { trip } = await api(existing ? 'PUT' : 'POST', url, body);
      closeModal();
      setTrip(trip);
      pollOnce();
      toast(existing ? 'Saved' : 'Added to the itinerary');
    } catch (err) {
      showFormError(form, err.message);
      btn.disabled = false;
    }
  });

  openModal(existing ? 'Edit item' : copy ? 'Duplicate item' : 'Add to itinerary', form, { wide: true });
  update();
}

// ---------------------------------------------------------------------------
// Map — OpenStreetMap tiles drawn directly (no map library). Web Mercator maths:
// world is 256·2^z pixels wide; x/y are "world pixel" coordinates at zoom z.
// ---------------------------------------------------------------------------
const TILE = 256;
const lon2x = (lon, z) => ((lon + 180) / 360) * TILE * 2 ** z;
const lat2y = (lat, z) => { const r = (lat * Math.PI) / 180; return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * TILE * 2 ** z; };
const x2lon = (x, z) => (x / (TILE * 2 ** z)) * 360 - 180;
const y2lat = (y, z) => { const n = Math.PI - (2 * Math.PI * y) / (TILE * 2 ** z); return (180 / Math.PI) * Math.atan(Math.sinh(n)); };
const svgEl = (tag, attrs = {}) => { const el = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); return el; };

function sortItems(items) {
  return [...items].sort((a, b) =>
    (a.date || '9999').localeCompare(b.date || '9999') || (a.time || '99:99').localeCompare(b.time || '99:99') || a.createdAt - b.createdAt);
}
const whenText = (it) => [it.date && fmtDay(it.date), it.time].filter(Boolean).join(' · ') || 'Not scheduled';

function renderMap() {
  const t = state.trip;
  const ordered = sortItems(t.items);
  const pinned = ordered.filter((i) => i.geo);
  const findable = ordered.filter((i) => !i.geo && i.location);
  const noLoc = ordered.filter((i) => !i.geo && !i.location);
  if (!state.map || state.map.tripId !== t.id) state.map = { tripId: t.id };
  const m = state.map;
  const box = h('div', { class: `map ${m.pinFor ? 'pinning' : ''}`, tabindex: 0, role: 'application', 'aria-label': 'Trip map. Drag to pan, plus and minus keys to zoom.' });

  const head = h('div', { class: 'panel-head' },
    h('div', {}, h('h2', {}, 'Map'),
      h('p', { class: 'muted small' }, `${pinned.length} of ${t.items.length} items on the map`)),
    findable.length > 0 && h('button', { class: 'btn primary', onclick: () => findAll(findable) }, `Find ${findable.length} ${findable.length === 1 ? 'place' : 'places'}`));
  const pinItem = m.pinFor && t.items.find((i) => i.id === m.pinFor);
  const banner = pinItem && h('div', { class: 'pin-banner' },
    h('span', {}, `Click the map where “${pinItem.title}” is.`),
    h('button', { class: 'btn small ghost', onclick: () => { m.pinFor = null; renderPanel(); } }, 'Cancel'));

  const row = (it, n) => h('li', { class: `map-row ${m.selected === it.id ? 'sel' : ''}` },
    n ? h('button', { class: `map-num type-${it.type}`, 'aria-label': `Show ${it.title} on the map`, onclick: () => { m.selected = it.id; m.focus = it.id; renderPanel(); } }, String(n))
      : h('span', { class: 'map-num empty', 'aria-hidden': 'true' }, '·'),
    h('div', { class: 'map-row-main' },
      h('strong', {}, it.title),
      h('span', { class: 'muted small' }, [whenText(it), it.location].filter(Boolean).join(' · '))),
    h('div', { class: 'map-row-actions' },
      !it.geo && it.location && h('button', { class: 'link-btn', onclick: () => findAll([it]) }, 'Find'),
      h('button', { class: 'link-btn', onclick: () => { m.pinFor = it.id; m.selected = null; renderPanel(); } }, it.geo ? 'Move' : 'Place pin'),
      it.geo && h('button', { class: 'link-btn', onclick: () => setGeo(it, null) }, 'Remove')));

  const list = h('div', { class: 'map-list card' },
    pinned.length > 0 && h('ol', { class: 'map-rows' }, pinned.map((it, i) => row(it, i + 1))),
    findable.length > 0 && [h('h4', {}, 'Not on the map yet'), h('ul', { class: 'map-rows' }, findable.map((it) => row(it)))],
    noLoc.length > 0 && [h('h4', {}, 'No location'), h('p', { class: 'muted small' }, 'Add a location to an item to find it automatically, or place a pin by hand.'),
      h('ul', { class: 'map-rows' }, noLoc.map((it) => row(it)))],
    !t.items.length && h('p', { class: 'muted small' }, 'Add items with a location and they’ll show up here.'));

  requestAnimationFrame(() => mountMap(box, pinned));
  return [head, banner, h('div', { class: 'map-layout' }, box, list)];
}

function mountMap(box, pinned) {
  if (!box.isConnected) return;
  const m = state.map;
  const t = state.trip;
  const layer = h('div', { class: 'map-layer' });
  const tiles = h('div', { class: 'map-tiles' });
  const marks = h('div', { class: 'map-marks' });
  layer.append(tiles, marks);
  const popup = h('div', { class: 'map-popup', hidden: true });
  box.replaceChildren(layer, popup,
    h('div', { class: 'map-zoom' },
      h('button', { type: 'button', 'aria-label': 'Zoom in', onclick: () => zoomBy(1) }, '+'),
      h('button', { type: 'button', 'aria-label': 'Zoom out', onclick: () => zoomBy(-1) }, '−'),
      h('button', { type: 'button', 'aria-label': 'Fit all pins', title: 'Fit all pins', onclick: () => { fit(); draw(); } }, 'Fit')),
    h('div', { class: 'map-attrib' }, '© ', h('a', { href: 'https://www.openstreetmap.org/copyright', target: '_blank', rel: 'noopener noreferrer' }, 'OpenStreetMap'), ' contributors'));

  const size = () => [box.clientWidth || 600, box.clientHeight || 420];
  function fit() {
    const [W, H] = size();
    if (!pinned.length) {
      const g = state.destGeo[t.id];
      m.z = g ? 11 : 2;
      m.cx = lon2x(g ? g.lon : 10, m.z);
      m.cy = lat2y(g ? g.lat : 30, m.z);
      return;
    }
    const lats = pinned.map((p) => p.geo.lat);
    const lons = pinned.map((p) => p.geo.lon);
    const [minLat, maxLat, minLon, maxLon] = [Math.min(...lats), Math.max(...lats), Math.min(...lons), Math.max(...lons)];
    let z = 16;
    while (z > 1 && (lon2x(maxLon, z) - lon2x(minLon, z) > W - 90 || lat2y(minLat, z) - lat2y(maxLat, z) > H - 90)) z--;
    m.z = pinned.length === 1 ? 14 : z;
    m.cx = (lon2x(minLon, m.z) + lon2x(maxLon, m.z)) / 2;
    m.cy = (lat2y(minLat, m.z) + lat2y(maxLat, m.z)) / 2;
  }
  function clamp() {
    const [, H] = size();
    const world = TILE * 2 ** m.z;
    m.cy = world <= H ? world / 2 : Math.min(world - H / 2, Math.max(H / 2, m.cy));
  }
  function zoomBy(dz, mx, my) {
    const [W, H] = size();
    const z = Math.min(18, Math.max(1, m.z + dz));
    if (z === m.z) return;
    mx ??= W / 2; my ??= H / 2;
    const k = 2 ** (z - m.z);
    const px = m.cx - W / 2 + mx;
    const py = m.cy - H / 2 + my;
    m.z = z;
    m.cx = px * k - mx + W / 2;
    m.cy = py * k - my + H / 2;
    draw();
  }
  function draw() {
    if (!box.isConnected) return;
    clamp();
    const [W, H] = size();
    const n = 2 ** m.z;
    const left = m.cx - W / 2;
    const top = m.cy - H / 2;
    const imgs = [];
    for (let tx = Math.floor(left / TILE); tx <= Math.floor((left + W) / TILE); tx++) {
      for (let ty = Math.max(0, Math.floor(top / TILE)); ty <= Math.min(n - 1, Math.floor((top + H) / TILE)); ty++) {
        const wx = ((tx % n) + n) % n;
        imgs.push(h('img', {
          class: 'map-tile', alt: '', draggable: 'false',
          src: `https://tile.openstreetmap.org/${m.z}/${wx}/${ty}.png`,
          style: { left: `${tx * TILE - left}px`, top: `${ty * TILE - top}px` },
        }));
      }
    }
    tiles.replaceChildren(...imgs);
    const pts = pinned.map((p) => [lon2x(p.geo.lon, m.z) - left, lat2y(p.geo.lat, m.z) - top]);
    const svg = svgEl('svg', { class: 'map-route', width: W, height: H, 'aria-hidden': 'true' });
    if (pts.length > 1) svg.append(svgEl('polyline', { points: pts.map((p) => p.join(',')).join(' ') }));
    marks.replaceChildren(svg, ...pinned.map((p, i) => h('button', {
      class: `map-pin type-${p.type} ${m.selected === p.id ? 'sel' : ''}`,
      style: { left: `${pts[i][0]}px`, top: `${pts[i][1]}px` },
      'aria-label': `${i + 1}. ${p.title}`, title: p.title,
      onclick: (e) => { e.stopPropagation(); m.selected = m.selected === p.id ? null : p.id; draw(); },
    }, String(i + 1))));
    const sel = pinned.findIndex((p) => p.id === m.selected);
    popup.hidden = sel < 0;
    if (sel >= 0) {
      const p = pinned[sel];
      popup.replaceChildren(
        h('strong', {}, h('span', { class: `type-dot type-${p.type}`, 'aria-hidden': 'true' }), ` ${p.title}`),
        h('span', { class: 'muted small' }, whenText(p)),
        p.location && h('span', { class: 'small' }, p.location),
        h('a', { class: 'small', href: `https://www.openstreetmap.org/?mlat=${p.geo.lat}&mlon=${p.geo.lon}#map=17/${p.geo.lat}/${p.geo.lon}`, target: '_blank', rel: 'noopener noreferrer' }, 'Open in OpenStreetMap ↗'));
      Object.assign(popup.style, { left: `${Math.min(W - 230, Math.max(10, pts[sel][0] - 110))}px`, top: `${Math.max(10, pts[sel][1] - 130)}px` });
    }
  }

  // drag to pan (translate during the drag, redraw tiles once at the end)
  let drag = null;
  box.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button, a')) return;
    drag = { x: e.clientX, y: e.clientY, moved: false };
    box.setPointerCapture(e.pointerId);
  });
  box.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
    if (drag.moved) layer.style.transform = `translate(${dx}px, ${dy}px)`;
  });
  box.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    layer.style.transform = '';
    const moved = drag.moved;
    drag = null;
    if (moved) { m.cx -= dx; m.cy -= dy; draw(); return; }
    if (m.pinFor) {
      const rect = box.getBoundingClientRect();
      const [W, H] = size();
      const wx = m.cx - W / 2 + (e.clientX - rect.left);
      const wy = m.cy - H / 2 + (e.clientY - rect.top);
      const world = TILE * 2 ** m.z;
      const it = state.trip.items.find((i) => i.id === m.pinFor);
      m.pinFor = null;
      m.selected = it?.id;
      if (it) setGeo(it, { lat: y2lat(wy, m.z), lon: x2lon(((wx % world) + world) % world, m.z) });
    } else if (m.selected) { m.selected = null; draw(); }
  });
  box.addEventListener('pointercancel', () => { drag = null; layer.style.transform = ''; });
  let wheel = 0;
  box.addEventListener('wheel', (e) => {
    e.preventDefault();
    wheel += e.deltaY;
    if (Math.abs(wheel) < 60) return;
    const rect = box.getBoundingClientRect();
    zoomBy(wheel < 0 ? 1 : -1, e.clientX - rect.left, e.clientY - rect.top);
    wheel = 0;
  }, { passive: false });
  box.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, a')) return;
    const rect = box.getBoundingClientRect();
    zoomBy(1, e.clientX - rect.left, e.clientY - rect.top);
  });
  box.addEventListener('keydown', (e) => {
    const pan = { ArrowLeft: [-100, 0], ArrowRight: [100, 0], ArrowUp: [0, -100], ArrowDown: [0, 100] }[e.key];
    if (pan) { e.preventDefault(); m.cx += pan[0]; m.cy += pan[1]; draw(); }
    else if (e.key === '+' || e.key === '=') zoomBy(1);
    else if (e.key === '-') zoomBy(-1);
    else if (e.key === 'Escape' && m.pinFor) { m.pinFor = null; renderPanel(); }
  });
  state.mapObserver?.disconnect(); // one observer at a time across re-renders
  state.mapObserver = new ResizeObserver(() => draw());
  state.mapObserver.observe(box);

  if (m.z == null) fit();
  if (m.focus) {
    const p = pinned.find((x) => x.id === m.focus);
    if (p) { m.z = Math.max(m.z, 14); m.cx = lon2x(p.geo.lon, m.z); m.cy = lat2y(p.geo.lat, m.z); }
    m.focus = null;
  }
  draw();

  // No pins yet: centre on the trip destination (looked up once per session)
  if (!pinned.length && t.destination && !(t.id in state.destGeo)) {
    state.destGeo[t.id] = null;
    api('GET', `/api/geocode?q=${encodeURIComponent(t.destination)}`).then(({ result }) => {
      if (!result) return;
      state.destGeo[t.id] = result;
      if (state.tab === 'map' && state.trip?.id === t.id && !state.trip.items.some((i) => i.geo)) { fit(); draw(); }
    }).catch(() => {});
  }
}

async function setGeo(it, geo) {
  try {
    const { trip } = await api('PUT', `/api/trips/${state.trip.id}/items/${it.id}/geo`, geo || { lat: null, lon: null });
    setTrip(trip);
  } catch (err) { toast(err.message); }
}

async function findAll(items) {
  const t = state.trip;
  let found = 0;
  let latest = null;
  for (const [i, it] of items.entries()) {
    if (items.length > 1) toast(`Finding ${i + 1} of ${items.length}…`);
    const tries = [it.location];
    if (t.destination && !it.location.toLowerCase().includes(t.destination.toLowerCase())) tries.unshift(`${it.location}, ${t.destination}`);
    try {
      let hit = null;
      for (const q of tries) {
        hit = (await api('GET', `/api/geocode?q=${encodeURIComponent(q)}`)).result;
        if (hit) break;
      }
      if (!hit) continue;
      latest = (await api('PUT', `/api/trips/${t.id}/items/${it.id}/geo`, { lat: hit.lat, lon: hit.lon })).trip;
      found += 1;
    } catch (err) {
      toast(err.message);
      break;
    }
  }
  if (latest && state.trip?.id === t.id) {
    if (state.map) state.map.z = null; // refit to include the new pins
    setTrip(latest);
  }
  if (found || items.length > 1) toast(found === items.length ? `Found ${found === 1 ? 'it' : `all ${found}`}` : `Found ${found} of ${items.length} — place the rest by hand`);
  else toast('Couldn’t find that place — try a more specific location, or place the pin by hand');
}

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------
function renderMoney() {
  const t = state.trip;
  const { total, byType, perPerson } = tripTotals(t.items, t.memberIds.length);
  const myBal = t.balances[state.me.id] || 0;

  const tiles = h('div', { class: 'tiles' },
    tile('Total trip cost', money(total), `${t.items.filter((i) => i.amount).length} paid items`),
    tile('Average per person', money(perPerson), `across ${t.memberIds.length} ${t.memberIds.length === 1 ? 'person' : 'people'}`),
    tile('Your balance', myBal === 0 ? 'All square' : money(Math.abs(myBal)), myBal > 0 ? 'the group owes you' : myBal < 0 ? 'you owe the group' : 'nothing owed either way'));

  // Spend by category: one whole split into parts (thin segmented bar + legend)
  const cats = Object.entries(ITEM_TYPES).map(([k, v], i) => ({ key: k, label: v.label, amount: byType[k], slot: i + 1 }));
  const catSection = total > 0 && h('section', { class: 'card' },
    h('h3', {}, 'Where the money goes'),
    h('div', { class: 'segbar', role: 'img', 'aria-label': cats.map((c) => `${c.label} ${money(c.amount)}`).join(', ') },
      cats.filter((c) => c.amount > 0).map((c) => h('span', {
        class: `seg-part s${c.slot}`, title: `${c.label}: ${money(c.amount)} (${Math.round((100 * c.amount) / total)}%)`,
        style: { flexGrow: String(c.amount) },
      }))),
    h('ul', { class: 'legend' }, cats.map((c) => h('li', {},
      h('span', { class: `swatch s${c.slot}`, 'aria-hidden': 'true' }),
      h('span', {}, c.label),
      h('span', { class: 'legend-val' }, `${money(c.amount)} · ${total ? Math.round((100 * c.amount) / total) : 0}%`)))));

  // Net balances: diverging bars, owes (left, red) vs gets back (right, blue)
  const balEntries = Object.entries(t.balances).filter(([u, c]) => c !== 0 || t.memberIds.includes(u))
    .sort((a, b) => b[1] - a[1]);
  const maxAbs = Math.max(1, ...balEntries.map(([, c]) => Math.abs(c)));
  const balances = h('section', { class: 'card' },
    h('h3', {}, 'Net balances'),
    h('p', { class: 'muted small' }, 'What each person paid, minus their share of every item, adjusted for settle-up payments.'),
    h('div', { class: 'bal-legend small muted' },
      h('span', {}, h('span', { class: 'swatch neg', 'aria-hidden': 'true' }), 'owes'),
      h('span', {}, h('span', { class: 'swatch pos', 'aria-hidden': 'true' }), 'gets back')),
    h('div', { class: 'bal-chart' }, balEntries.map(([u, c]) => {
      const pct = (Math.abs(c) / maxAbs) * 50;
      const label = c > 0 ? `gets back ${money(c)}` : c < 0 ? `owes ${money(-c)}` : 'square';
      return h('div', { class: 'bal-row', title: `${userOf(u).name} ${label}` },
        h('span', { class: 'bal-name' }, avatar(userOf(u), 'sm'), h('span', {}, nameOf(u) + (userOf(u).isMember ? '' : ' (left)'))),
        h('span', { class: 'bal-track', 'aria-hidden': 'true' },
          c !== 0 && h('span', { class: `bal-bar ${c > 0 ? 'pos' : 'neg'}`, style: { width: `${pct}%` } })),
        h('span', { class: 'bal-amt' }, label));
    })));

  const settle = h('section', { class: 'card' },
    h('h3', {}, 'Settle up'),
    t.settlements.length
      ? [h('p', { class: 'muted small' }, `The fewest payments that clear every debt (${t.settlements.length}).`),
        h('ul', { class: 'settle-list' }, t.settlements.map((s) => h('li', {},
          avatar(userOf(s.from), 'sm'),
          h('span', {}, h('strong', {}, nameOf(s.from)), ` ${s.from === state.me.id ? 'pay' : 'pays'} `, h('strong', {}, nameOf(s.to))),
          h('span', { class: 'settle-amt' }, money(s.amount)),
          h('button', { class: 'btn small ghost', onclick: () => recordPayment(s) }, 'Mark paid'))))]
      : h('p', { class: 'square' }, 'Everyone is square.'));

  const history = t.payments.length > 0 && h('section', { class: 'card' },
    h('h3', {}, 'Payments recorded'),
    h('ul', { class: 'pay-list' }, [...t.payments].reverse().map((p) => h('li', {},
      h('span', {}, `${nameOf(p.from)} → ${nameOf(p.to)}`),
      h('span', { class: 'muted small' }, new Date(p.ts).toLocaleDateString()),
      h('strong', {}, money(p.amount)),
      h('button', { class: 'icon-btn', 'aria-label': 'Remove payment', title: 'Remove', onclick: () => removePayment(p) }, '✕')))));

  return [h('div', { class: 'panel-head' }, h('h2', {}, 'Money owed')), tiles, h('div', { class: 'money-grid' }, balances, settle), budgetCard(), catSection, history];
}

function budgetCard() {
  const t = state.trip;
  const myShare = userShareTotal(t.items, state.me.id);
  const ideas = userShareTotal(t.items.filter((i) => i.status === 'idea'), state.me.id);
  const b = t.myBudget;
  const input = h('input', { inputmode: 'decimal', value: b ? centsToInput(b) : '', placeholder: 'e.g. 600', 'aria-label': `Your budget in ${t.currency}` });
  const form = h('form', { class: 'budget-form' }, input, h('button', { class: 'btn small primary', type: 'submit' }, b ? 'Update' : 'Set budget'),
    b && h('button', { class: 'btn small ghost', type: 'button', onclick: () => saveBudget('') }, 'Clear'));
  form.addEventListener('submit', (e) => { e.preventDefault(); saveBudget(input.value); });
  const over = b && myShare > b;
  const pct = b ? Math.min(100, Math.round((100 * myShare) / b)) : 0;
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h3', {}, 'Your budget'), h('span', { class: 'muted small' }, 'Only you can see this')),
    b
      ? [h('p', { class: 'budget-line' },
        h('strong', {}, money(myShare)), h('span', { class: 'muted' }, ` of ${money(b)} · your share of everything planned`)),
      h('div', { class: `meter ${over ? 'over' : ''}`, role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': b, 'aria-valuenow': Math.min(myShare, b), 'aria-label': 'Budget used' },
        h('span', { class: 'meter-fill', style: { width: `${pct}%` } })),
      h('p', { class: `small ${over ? 'over-text' : 'muted'}` }, over ? `Over budget by ${money(myShare - b)}` : `✓ ${money(b - myShare)} left`,
        ideas > 0 && h('span', { class: 'muted' }, ` · ${money(ideas)} of this is still just ideas`))]
      : h('p', { class: 'muted small' }, `Set a personal ceiling and Wander tracks your share against it. So far your share is ${money(myShare)}.`),
    form);
}

async function saveBudget(amount) {
  try {
    setTrip((await api('PUT', `/api/trips/${state.trip.id}/budget`, { amount })).trip);
    toast(amount ? 'Budget saved' : 'Budget cleared');
  } catch (err) { toast(err.message); }
}

function tile(label, value, sub) {
  return h('div', { class: 'tile' }, h('span', { class: 'tile-label' }, label), h('span', { class: 'tile-value' }, value), h('span', { class: 'tile-sub muted small' }, sub));
}

async function recordPayment(s) {
  if (!(await confirmDialog('Record payment?', `${userOf(s.from).name} paid ${userOf(s.to).name} ${money(s.amount)}. This updates everyone’s balances.`, 'Record payment'))) return;
  try {
    const { trip } = await api('POST', `/api/trips/${state.trip.id}/payments`, { from: s.from, to: s.to, amount: centsToInput(s.amount) });
    setTrip(trip);
    pollOnce();
  } catch (err) { toast(err.message); }
}
async function removePayment(p) {
  if (!(await confirmDialog('Remove payment?', `Undo “${userOf(p.from).name} paid ${userOf(p.to).name} ${money(p.amount)}”?`, 'Remove', true))) return;
  try {
    const { trip } = await api('DELETE', `/api/trips/${state.trip.id}/payments/${p.id}`);
    setTrip(trip);
    pollOnce();
  } catch (err) { toast(err.message); }
}

// ---------------------------------------------------------------------------
// Worthiness score
// ---------------------------------------------------------------------------
function renderDiscover() {
  const t = state.trip;
  const section = h('section', { class: 'card discover' },
    h('h3', {}, `Discover ${t.destination || 'activities'}`),
    h('p', { class: 'muted small' }, 'Swipe through ideas for this trip. Shortlisted ones land below — add them to the itinerary when the group agrees.'),
    h('div', { id: 'deck-area' }, h('p', { class: 'muted' }, 'Loading…')));
  loadDeck();
  return [section, h('section', { class: 'card', id: 'shortlist-card' }, h('p', { class: 'muted' }, 'Loading shortlist…'))];
}

async function loadDeck() {
  const t = state.trip;
  const deckArea = $('#deck-area');
  const slCard = $('#shortlist-card');
  if (!deckArea || !slCard || !t) return;
  try {
    const { cards, shortlist } = await api('GET', `/api/trips/${t.id}/deck`);
    if (!$('#deck-area') || state.trip?.id !== t.id) return;
    const card = cards[0];
    deckArea.replaceChildren(
      h('p', { class: 'muted small deck-count' }, `${cards.length} left to swipe · ${shortlist.length} shortlisted`),
      card ? h('div', { class: 'swipe-card', id: 'swipe-card' },
        card.image ? h('img', { src: card.image, alt: card.title, loading: 'lazy' }) : null,
        h('div', { class: 'swipe-body' },
          h('span', { class: 'badge' }, card.category),
          h('strong', {}, card.title),
          h('p', { class: 'small muted' }, card.description),
          h('div', { class: 'swipe-price' }, card.price > 0 ? `${money(Math.round(card.price * 100))} / person` : 'Free'))),
        h('div', { class: 'btn-row swipe-actions' },
          h('button', { class: 'btn ghost', onclick: () => swipe(t, card, 'skip') }, '✕ Skip'),
          h('button', { class: 'btn primary', onclick: () => swipe(t, card, 'like') }, '♥ Shortlist')))
      : h('p', { class: 'muted' }, 'Deck finished — everything is swiped. Unlike something below to bring it back.'));
    slCard.replaceChildren(
      h('h3', {}, `Shortlist (${shortlist.length})`),
      shortlist.length === 0
        ? h('p', { class: 'muted' }, 'Nothing shortlisted yet. Swipe right on activities the group might like.')
        : h('div', {}, shortlist.map((s) => h('div', { class: 'shortlist-row' },
            h('div', {},
              h('strong', {}, s.title),
              h('div', { class: 'muted small' }, s.price > 0 ? `${money(Math.round(s.price * 100))} / person` : 'Free')),
            h('div', { class: 'btn-row' },
              h('button', { class: 'btn primary small', onclick: () => addShortlisted(t, s) }, 'Add to itinerary'),
              h('button', { class: 'btn ghost small', onclick: () => unlike(t, s) }, '✕'))))));
  } catch (err) {
    deckArea.replaceChildren(h('p', { class: 'muted' }, err.message));
  }
}

async function swipe(t, card, decision) {
  try {
    await api('POST', `/api/trips/${t.id}/swipe`, { suggestionId: card.id, decision });
    loadDeck();
  } catch (err) { toast(err.message); }
}

async function unlike(t, s) {
  try {
    await api('DELETE', `/api/trips/${t.id}/shortlist/${encodeURIComponent(s.id)}`);
    loadDeck();
  } catch (err) { toast(err.message); }
}

async function addShortlisted(t, s) {
  try {
    const { trip } = await api('POST', `/api/trips/${t.id}/shortlist/${encodeURIComponent(s.id)}/add`, {});
    setTrip(trip);
    toast(`Added “${s.title}” to the itinerary`);
    loadDeck();
  } catch (err) { toast(err.message); }
}

function renderScore() {
  const t = state.trip;
  const saved = normalizeScoreConfig(t.scoreConfig);
  const cfg = state.scoreDraft || saved;
  const result = h('div', { id: 'score-result' });
  const dirty = () => JSON.stringify(normalizeScoreConfig(state.scoreDraft || saved)) !== JSON.stringify(saved);

  function refresh() {
    const r = worthinessScore(t.items, t.memberIds.length, state.scoreDraft || saved, t.currency);
    result.replaceChildren(scoreResult(r));
    actions.hidden = !dirty();
    for (const k of r.components) {
      const out = $(`[data-eff="${k.key}"]`, tuning);
      if (out) out.textContent = k.hasData ? `${Math.round(k.effectiveWeight * 100)}% of score` : 'no data — excluded';
    }
  }
  function setDraft(mut) {
    state.scoreDraft = normalizeScoreConfig(state.scoreDraft || saved);
    mut(state.scoreDraft);
    refresh();
  }

  const slider = (key, label, hint) => {
    const out = h('output', { class: 'slider-val' }, String(cfg.weights[key]));
    return h('div', { class: 'slider' },
      h('div', { class: 'slider-top' }, h('label', { for: `w-${key}` }, label), out),
      h('input', {
        id: `w-${key}`, type: 'range', min: 0, max: 100, step: 5, value: cfg.weights[key],
        oninput: (e) => { out.textContent = e.target.value; setDraft((d) => { d.weights[key] = Number(e.target.value); }); },
      }),
      h('div', { class: 'slider-foot muted small' }, h('span', {}, hint), h('span', { dataset: { eff: key } })));
  };
  const targetOut = h('output', { class: 'slider-val' }, String(cfg.targetActivities));
  const costInput = h('input', { inputmode: 'decimal', value: centsToInput(cfg.maxCostPerActivity), 'aria-label': 'Cost per activity that scores zero' });
  costInput.addEventListener('input', () => {
    const c = parseMoney(costInput.value);
    costInput.classList.toggle('invalid', !(c >= 100));
    if (c >= 100) setDraft((d) => { d.maxCostPerActivity = c; });
  });

  const actions = h('div', { class: 'form-actions', hidden: true },
    h('span', { class: 'muted small draft-note' }, 'Previewing your changes — only you can see them until saved.'),
    h('button', { class: 'btn ghost', onclick: () => { state.scoreDraft = null; renderPanel(); } }, 'Discard'),
    h('button', { class: 'btn primary', onclick: saveScoreConfig }, 'Save for everyone'));

  const tuning = h('section', { class: 'card tuning' },
    h('div', { class: 'card-head' }, h('h3', {}, 'Tune the formula'),
      h('button', { class: 'btn small ghost', onclick: () => { state.scoreDraft = normalizeScoreConfig(DEFAULT_SCORE_CONFIG); renderPanel(); } }, 'Reset to defaults')),
    h('p', { class: 'muted small' }, 'Weights are relative — they don’t need to add up to 100.'),
    slider('activities', 'Things to do', 'more activities, higher score'),
    slider('ease', 'Ease of access', 'average ease rating'),
    slider('cost', 'Value for money', 'cheaper per activity, higher score'),
    slider('interest', 'Group interest', 'likes on activities'),
    h('div', { class: 'slider' },
      h('div', { class: 'slider-top' }, h('label', { for: 'target-acts' }, 'Activities for full marks'), targetOut),
      h('input', {
        id: 'target-acts', type: 'range', min: 1, max: 30, step: 1, value: cfg.targetActivities,
        oninput: (e) => { targetOut.textContent = e.target.value; setDraft((d) => { d.targetActivities = Number(e.target.value); }); },
      })),
    field(`Cost per activity that scores zero (${t.currency}, per person)`, costInput),
    actions);

  const wrap = [
    h('div', { class: 'panel-head' },
      h('div', {}, h('h2', {}, 'Trip worthiness'), h('p', { class: 'muted small' }, 'Experimental — a rough 0–100 signal, not a verdict. Tune it below and see what changes.'))),
    h('div', { class: 'score-grid' }, result, tuning),
    h('details', { class: 'card formula' }, h('summary', {}, 'Show the exact formula'), h('pre', {}, SCORE_FORMULA)),
  ];
  refresh();
  return wrap;
}

function scoreResult(r) {
  const pct = r.score ?? 0;
  return h('section', { class: 'card score-card' },
    h('div', { class: 'score-hero' },
      h('span', { class: 'score-num' }, r.score == null ? '—' : String(r.score)),
      h('span', { class: 'score-of muted' }, '/ 100'),
      h('span', { class: 'score-band' }, scoreBand(r.score))),
    h('div', { class: 'meter', role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': pct, 'aria-label': 'Trip worthiness score' },
      h('span', { class: 'meter-fill', style: { width: `${pct}%` } })),
    h('table', { class: 'breakdown' },
      h('caption', { class: 'sr-only' }, 'Score breakdown'),
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Component'), h('th', { scope: 'col' }, 'Measured'), h('th', { scope: 'col', class: 'num' }, 'Subscore'), h('th', { scope: 'col', class: 'num' }, 'Weight'), h('th', { scope: 'col', class: 'num' }, 'Points'))),
      h('tbody', {}, r.components.map((k) => h('tr', { class: k.hasData ? '' : 'nodata' },
        h('th', { scope: 'row' }, k.label),
        h('td', {}, k.measured),
        h('td', { class: 'num' }, k.hasData ? `${Math.round(k.subscore * 100)}` : '—'),
        h('td', { class: 'num' }, k.hasData ? `${Math.round(k.effectiveWeight * 100)}%` : 'excluded'),
        h('td', { class: 'num' }, k.hasData ? k.points.toFixed(1) : '—')))),
      h('tfoot', {}, h('tr', {}, h('th', { scope: 'row', colspan: 4 }, 'Total'), h('td', { class: 'num' }, r.score == null ? '—' : String(r.score))))),
    r.components.some((k) => !k.hasData) && h('p', { class: 'muted small' }, 'Components without data are left out and their weight is shared among the rest — “no data” isn’t counted as “bad”.'),
    r.score == null && h('p', { class: 'muted small' }, 'All weights with data are zero, so there’s nothing to score.'));
}

async function saveScoreConfig() {
  try {
    const { trip } = await api('PATCH', `/api/trips/${state.trip.id}`, { scoreConfig: state.scoreDraft });
    state.scoreDraft = null;
    setTrip(trip);
    toast('Score formula saved for the group');
  } catch (err) { toast(err.message); }
}

// ---------------------------------------------------------------------------
// People & trip settings
// ---------------------------------------------------------------------------
function renderPeople() {
  const t = state.trip;
  const isOwner = t.ownerId === state.me.id;
  const inviteText = `Join “${t.name}” on Wander: open ${location.origin} and use invite code ${t.inviteCode}`;
  const copy = async (text, msg) => {
    try { await navigator.clipboard.writeText(text); toast(msg); } catch { toast('Couldn’t copy — select the code and copy it manually'); }
  };

  const invite = h('section', { class: 'card invite' },
    h('h3', {}, 'Invite people'),
    h('p', { class: 'muted small' }, 'Anyone with this code can join this trip — and only this trip.'),
    h('div', { class: 'invite-code', 'aria-label': 'Invite code' }, t.inviteCode),
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn primary', onclick: () => copy(t.inviteCode, 'Code copied') }, 'Copy code'),
      h('button', { class: 'btn ghost', onclick: () => copy(inviteText, 'Invite message copied') }, 'Copy invite message'),
      isOwner && h('button', {
        class: 'btn ghost',
        onclick: async () => {
          if (!(await confirmDialog('Reset invite code?', 'The old code will stop working. People already on the trip stay.', 'Reset code'))) return;
          try { setTrip((await api('POST', `/api/trips/${t.id}/invite`, {})).trip); toast('New invite code ready'); } catch (err) { toast(err.message); }
        },
      }, 'Reset code')));

  const members = h('section', { class: 'card' },
    h('h3', {}, `Members (${t.memberIds.length})`),
    h('ul', { class: 'member-list' }, t.memberIds.map((id) => {
      const u = userOf(id);
      const bal = t.balances[id] || 0;
      const r = t.rsvp?.[id];
      const rs = r && RSVP_STATUSES[r.status];
      const when = r && (r.arrive || r.depart) ? ` · ${fmtRange(r.arrive, r.depart)}` : '';
      return h('li', {},
        avatar(u),
        h('div', { class: 'member-info' },
          h('strong', {}, u.name, id === state.me.id && h('span', { class: 'pill' }, 'you'), id === t.ownerId && h('span', { class: 'pill' }, 'organiser')),
          h('span', { class: 'muted small' }, `@${u.username} · ${rs ? rs.label : 'No reply yet'}${when}`)),
        h('span', { class: 'small muted' }, bal > 0 ? `gets back ${money(bal)}` : bal < 0 ? `owes ${money(-bal)}` : 'square'));
    })));

  const details = h('form', { class: 'card details-form', novalidate: true },
    h('h3', {}, 'Trip details'),
    field('Trip name', h('input', { name: 'name', required: true, maxlength: 80, value: t.name })),
    field('Destination', h('input', { name: 'destination', maxlength: 120, value: t.destination })),
    h('div', { class: 'row' },
      field('Start', h('input', { name: 'startDate', type: 'date', value: t.startDate })),
      field('End', h('input', { name: 'endDate', type: 'date', value: t.endDate })),
      field('Currency', h('select', { name: 'currency', value: t.currency }, CURRENCIES.map((c) => h('option', { value: c }, c))))),
    formError(),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn primary', type: 'submit' }, 'Save details')));
  details.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(details));
    if (body.currency !== t.currency && Object.keys(t.rates || {}).length
      && !(await confirmDialog('Change main currency?', `Balances will be shown in ${body.currency}. Your exchange rates are relative to the main currency, so check them afterwards (Exchange rates card).`, 'Change currency'))) return;
    try {
      setTrip((await api('PATCH', `/api/trips/${t.id}`, body)).trip);
      toast('Trip details saved');
    } catch (err) { showFormError(details, err.message); }
  });

  const leave = h('section', { class: 'card danger-zone' },
    h('h3', {}, 'Leave trip'),
    h('p', { class: 'muted small' }, t.memberIds.length === 1
      ? 'You’re the only member — leaving deletes the trip, its chat and itinerary.'
      : 'You’ll lose access to the chat and itinerary. Items you paid for stay, so balances remain correct.'),
    h('button', { class: 'btn danger', onclick: leaveTrip }, t.memberIds.length === 1 ? 'Delete trip' : 'Leave trip'));

  return [h('div', { class: 'panel-head' }, h('h2', {}, 'People')), rsvpCard(), h('div', { class: 'people-grid' }, invite, members), details, ratesCard(), leave];
}

function ratesCard() {
  const t = state.trip;
  const used = new Set(t.items.map((i) => i.currency).filter((c) => c && c !== t.currency));
  const rows = new Map(Object.entries(t.rates || {}).map(([c, m]) => [c, formatRate(m)]));
  for (const c of used) if (!rows.has(c)) rows.set(c, '');
  const list = h('div', { class: 'rates-list' });
  const addSel = h('select', { 'aria-label': 'Add a currency' });
  const draw = () => {
    list.replaceChildren(...[...rows].map(([c, v]) => {
      const input = h('input', { inputmode: 'decimal', value: v, class: 'rate-input', 'aria-label': `Rate for ${c}` });
      input.addEventListener('input', () => rows.set(c, input.value));
      return h('div', { class: 'rate-row' },
        h('span', {}, `1 ${c} =`), input, h('span', {}, t.currency),
        used.has(c)
          ? h('span', { class: 'muted small' }, `${t.items.filter((i) => i.currency === c).length} items`)
          : h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Remove ${c}`, onclick: () => { rows.delete(c); draw(); } }, '✕'));
    }));
    if (!rows.size) list.append(h('p', { class: 'muted small' }, `Everything is in ${t.currency}. Add a currency if you'll pay for things in another one, or pick it when adding an item.`));
    addSel.replaceChildren(h('option', { value: '' }, '+ Add currency…'),
      ...CURRENCIES.filter((c) => c !== t.currency && !rows.has(c)).map((c) => h('option', { value: c }, c)));
  };
  addSel.addEventListener('change', () => { if (addSel.value) { rows.set(addSel.value, ''); draw(); $(`input[aria-label="Rate for ${addSel.value}"]`, list)?.focus(); } });
  draw();
  const form = h('form', { class: 'card', novalidate: true },
    h('h3', {}, 'Exchange rates'),
    h('p', { class: 'muted small' }, `Items can be priced in any currency; balances are always settled in ${t.currency}. Rates are entered by hand — check your bank or card app for the rate you actually got.`),
    list, addSel, formError(),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn primary', type: 'submit' }, 'Save rates')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      setTrip((await api('PATCH', `/api/trips/${t.id}`, { rates: Object.fromEntries(rows) })).trip);
      toast('Rates saved — prices re-converted');
    } catch (err) { showFormError(form, err.message); }
  });
  return form;
}

function rsvpCard() {
  const t = state.trip;
  const my = t.rsvp?.[state.me.id] || {};
  const counts = { going: 0, maybe: 0, out: 0, none: 0 };
  for (const id of t.memberIds) counts[t.rsvp?.[id]?.status || 'none'] += 1;
  const form = h('form', { class: 'card rsvp', novalidate: true },
    h('div', { class: 'card-head' }, h('h3', {}, 'Are you coming?'),
      h('span', { class: 'muted small' }, [counts.going && `${counts.going} going`, counts.maybe && `${counts.maybe} maybe`, counts.out && `${counts.out} out`, counts.none && `${counts.none} no reply`].filter(Boolean).join(' · '))),
    h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Your RSVP' },
      Object.entries(RSVP_STATUSES).map(([k, v]) => h('label', {},
        h('input', { type: 'radio', name: 'status', value: k, checked: my.status === k }), h('span', {}, v.label)))),
    h('div', { class: 'row' },
      field('Arriving', h('input', { name: 'arrive', type: 'date', value: my.arrive || '' })),
      field('Leaving', h('input', { name: 'depart', type: 'date', value: my.depart || '' }))),
    h('p', { class: 'field-hint' }, 'New costs default to being split among people who are around on that day.'),
    formError(),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn primary', type: 'submit' }, 'Save RSVP')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(form));
    if (!body.status) return showFormError(form, 'Pick going, maybe or can’t make it');
    try {
      setTrip((await api('PUT', `/api/trips/${t.id}/rsvp`, body)).trip);
      pollOnce();
      toast('RSVP saved');
    } catch (err) { showFormError(form, err.message); }
  });
  return form;
}

async function leaveTrip() {
  const t = state.trip;
  const bal = t.balances[state.me.id] || 0;
  const last = t.memberIds.length === 1;
  const msg = last
    ? `This permanently deletes “${t.name}” — its itinerary, chat and payments.`
    : bal !== 0
      ? `Heads up: you ${bal > 0 ? `are owed ${money(bal)}` : `owe ${money(-bal)}`}. Consider settling up first. Leave “${t.name}” anyway?`
      : `Leave “${t.name}”? You can rejoin later with the invite code.`;
  if (!(await confirmDialog(last ? 'Delete trip?' : 'Leave trip?', msg, last ? 'Delete trip' : 'Leave', true))) return;
  try {
    await api('POST', `/api/trips/${t.id}/leave`, {});
    stopPolling();
    state.trip = null;
    await loadTrips();
    location.hash = '';
    toast(last ? 'Trip deleted' : 'You left the trip');
  } catch (err) { toast(err.message); }
}

// ---------------------------------------------------------------------------
// New trip / join
// ---------------------------------------------------------------------------
function openNewTripModal() {
  const form = h('form', { novalidate: true },
    field('Trip name', h('input', { name: 'name', required: true, maxlength: 80, placeholder: 'e.g. Lisbon long weekend' })),
    field('Destination', h('input', { name: 'destination', maxlength: 120, placeholder: 'Optional' })),
    h('div', { class: 'row' },
      field('Start', h('input', { name: 'startDate', type: 'date' })),
      field('End', h('input', { name: 'endDate', type: 'date' })),
      field('Currency', h('select', { name: 'currency', value: 'EUR' }, CURRENCIES.map((c) => h('option', { value: c }, c))))),
    formError(),
    h('div', { class: 'form-actions' },
      h('button', { type: 'button', class: 'btn ghost', onclick: closeModal }, 'Cancel'),
      h('button', { type: 'submit', class: 'btn primary' }, 'Create trip')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const { trip } = await api('POST', '/api/trips', Object.fromEntries(new FormData(form)));
      closeModal();
      await loadTrips();
      location.hash = `#/t/${trip.id}/people`;
      toast('Trip created — share the invite code with your group');
    } catch (err) { showFormError(form, err.message); }
  });
  openModal('New trip', form);
}

function openJoinModal() {
  const form = h('form', { novalidate: true },
    field('Invite code', h('input', { name: 'code', required: true, maxlength: 12, autocomplete: 'off', class: 'code-input', placeholder: 'ABCD2345' }), 'Ask whoever organised the trip for it.'),
    formError(),
    h('div', { class: 'form-actions' },
      h('button', { type: 'button', class: 'btn ghost', onclick: closeModal }, 'Cancel'),
      h('button', { type: 'submit', class: 'btn primary' }, 'Join trip')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const { trip } = await api('POST', '/api/join', Object.fromEntries(new FormData(form)));
      closeModal();
      await loadTrips();
      location.hash = `#/t/${trip.id}`;
      toast(`You’re in — welcome to ${trip.name}`);
    } catch (err) { showFormError(form, err.message); }
  });
  openModal('Join a trip', form);
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------
function renderChat() {
  const n = state.trip.memberIds.length;
  const input = h('textarea', { id: 'chat-input', rows: 1, maxlength: 2000, placeholder: 'Message the group… (@ to mention)', 'aria-label': 'Message' });
  const suggest = h('div', { class: 'mention-suggest', hidden: true, role: 'listbox', 'aria-label': 'Mention someone' });
  const form = h('form', { class: 'chat-form' },
    h('button', { class: 'btn ghost small', type: 'button', title: 'Create a poll', onclick: openPollModal }, 'Poll'),
    input, h('button', { class: 'btn primary', type: 'submit', 'aria-label': 'Send' }, 'Send'));
  // @mention autocomplete: show matching members while typing "@na…"
  const updateSuggest = () => {
    const before = input.value.slice(0, input.selectionStart);
    const m = before.match(/(^|\s)@([\w.-]*)$/);
    if (!m) { suggest.hidden = true; return; }
    const q = m[2].toLowerCase();
    const matches = state.trip.memberIds.map(userOf)
      .filter((u) => u.id !== state.me.id && (u.username.toLowerCase().startsWith(q) || u.name.toLowerCase().includes(q))).slice(0, 5);
    if (!matches.length) { suggest.hidden = true; return; }
    suggest.replaceChildren(...matches.map((u) => h('button', {
      type: 'button', class: 'suggest-opt', role: 'option',
      onmousedown: (e) => e.preventDefault(), // keep focus in the textarea
      onclick: () => {
        const start = before.length - q.length - 1;
        input.value = `${input.value.slice(0, start)}@${u.username} ${input.value.slice(input.selectionStart)}`;
        const caret = start + u.username.length + 2;
        input.setSelectionRange(caret, caret);
        suggest.hidden = true;
        input.focus();
      },
    }, avatar(u, 'sm'), h('span', {}, u.name), h('span', { class: 'muted small' }, `@${u.username}`))));
    suggest.hidden = false;
  };
  input.addEventListener('input', updateSuggest);
  input.addEventListener('blur', () => setTimeout(() => { suggest.hidden = true; }, 150));
  const send = async () => {
    const text = input.value.trim();
    if (!text) return;
    input.disabled = true;
    try {
      await api('POST', `/api/trips/${state.trip.id}/messages`, { text });
      input.value = '';
      autosize();
      await pollOnce();
      scrollChat(true);
    } catch (err) { toast(err.message); }
    input.disabled = false;
    input.focus();
  };
  const autosize = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 140)}px`; };
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') suggest.hidden = true;
    if (e.key === 'Tab' && !suggest.hidden) { e.preventDefault(); $('.suggest-opt', suggest)?.click(); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  form.addEventListener('submit', (e) => { e.preventDefault(); send(); });

  $('#chat').replaceChildren(
    h('div', { class: 'chat-head' }, h('h2', {}, 'Group chat'), h('span', { class: 'muted small', id: 'chat-count' }, `${n} ${n === 1 ? 'member' : 'members'}`)),
    h('div', { class: 'chat-log', id: 'chat-log', role: 'log', 'aria-live': 'polite' }),
    h('div', { class: 'chat-compose' }, suggest, form));
}

function scrollChat(force) {
  const log = $('#chat-log');
  if (!log) return;
  if (force || log.scrollHeight - log.scrollTop - log.clientHeight < 80) log.scrollTop = log.scrollHeight;
}

function addMessages(msgs) {
  const log = $('#chat-log');
  if (!log || !msgs.length) return;
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  for (const m of msgs) {
    if (m.seq <= state.lastSeq) continue;
    state.lastSeq = m.seq;
    const prev = state.lastMsg;
    if (!prev || new Date(prev.ts).toDateString() !== new Date(m.ts).toDateString()) {
      log.append(h('div', { class: 'chat-day' }, h('span', {}, fmtChatDay(m.ts))));
      state.lastMsg = null;
    }
    if (m.system) {
      log.append(h('div', { class: 'msg-system' }, m.text, h('time', {}, ` · ${fmtTime(m.ts)}`)));
    } else {
      const mine = m.userId === state.me.id;
      const cont = state.lastMsg && !state.lastMsg.system && state.lastMsg.userId === m.userId && m.ts - state.lastMsg.ts < 5 * 60 * 1000;
      const u = userOf(m.userId);
      const body = withMentions(m.text);
      const mentionsMe = !mine && body.some((n) => n instanceof Node && n.classList.contains('me'));
      log.append(h('div', { class: `msg ${mine ? 'mine' : ''} ${cont ? 'cont' : ''} ${m.kind === 'poll' ? 'is-poll' : ''}` },
        !mine && (cont ? h('span', { class: 'avatar-spacer' }) : avatar(u, 'sm')),
        h('div', { class: `bubble ${mentionsMe ? 'mentions-me' : ''}` },
          !mine && !cont && h('span', { class: 'msg-name' }, u.name),
          m.kind === 'poll'
            ? fillPoll(h('div', { class: 'poll', dataset: { poll: m.pollId } }))
            : h('span', { class: 'msg-text' }, body),
          h('time', { class: 'msg-time', datetime: new Date(m.ts).toISOString(), title: new Date(m.ts).toLocaleString() }, fmtTime(m.ts)))));
    }
    state.lastMsg = m;
  }
  if (nearBottom) scrollChat(true);
}

// ---------------------------------------------------------------------------
// Polls (live in the chat; data comes from trip.polls so votes update in place)
// ---------------------------------------------------------------------------
function fillPoll(node) {
  const poll = state.trip?.polls?.find((p) => p.id === node.dataset.poll);
  if (!poll) { node.replaceChildren(h('span', { class: 'muted small' }, 'Loading poll…')); return node; }
  const voters = new Set(poll.options.flatMap((o) => o.votes));
  const top = Math.max(0, ...poll.options.map((o) => o.votes.length));
  const leaders = top ? poll.options.filter((o) => o.votes.length === top) : [];
  const canClose = !poll.closed && (poll.createdBy === state.me.id || state.trip.ownerId === state.me.id);
  node.replaceChildren(
    h('div', { class: 'poll-q' }, poll.question),
    h('div', { class: 'poll-sub small' }, `${poll.multi ? 'Pick any' : 'Pick one'} · ${voters.size} of ${state.trip.memberIds.length} voted${poll.closed ? ' · Closed' : ''}`),
    poll.options.map((o) => {
      const mine = o.votes.includes(state.me.id);
      const pct = voters.size ? (100 * o.votes.length) / voters.size : 0;
      return h('button', {
        type: 'button',
        class: `poll-opt ${mine ? 'mine' : ''} ${poll.closed && leaders.includes(o) ? 'winner' : ''}`,
        disabled: poll.closed, 'aria-pressed': String(mine),
        title: o.votes.length ? o.votes.map(nameOf).join(', ') : 'No votes yet',
        onclick: () => votePoll(poll, o),
      },
      h('span', { class: 'poll-bar', style: { width: `${pct}%` }, 'aria-hidden': 'true' }),
      h('span', { class: 'poll-text' }, `${mine ? '✓ ' : ''}${o.text}`),
      h('span', { class: 'poll-count' }, String(o.votes.length)));
    }),
    h('div', { class: 'poll-actions' },
      leaders.length === 1 && h('button', {
        type: 'button', class: 'link-btn',
        onclick: () => openItemModal(null, { prefill: { title: leaders[0].text, status: 'idea' } }),
      }, `+ Add “${leaders[0].text.slice(0, 30)}” to itinerary`),
      canClose && h('button', { type: 'button', class: 'link-btn', onclick: () => closePoll(poll) }, 'Close poll')));
  return node;
}

function refreshPolls() {
  for (const node of document.querySelectorAll('#chat-log .poll[data-poll]')) fillPoll(node);
}

async function votePoll(poll, opt) {
  try { setTrip((await api('POST', `/api/trips/${state.trip.id}/polls/${poll.id}/vote`, { optionId: opt.id })).trip); } catch (err) { toast(err.message); }
}

async function closePoll(poll) {
  if (!(await confirmDialog('Close poll?', `No more votes on “${poll.question}”. The result is posted to the chat.`, 'Close poll'))) return;
  try {
    setTrip((await api('POST', `/api/trips/${state.trip.id}/polls/${poll.id}/close`, {})).trip);
    pollOnce();
  } catch (err) { toast(err.message); }
}

function openPollModal() {
  const optionsBox = h('div', { class: 'poll-options-edit' });
  const addOption = (value = '') => {
    if (optionsBox.children.length >= 8) return;
    const n = optionsBox.children.length + 1;
    optionsBox.append(h('input', { name: 'option', maxlength: 100, value, placeholder: `Option ${n}`, 'aria-label': `Option ${n}` }));
    addBtn.hidden = optionsBox.children.length >= 8;
  };
  const addBtn = h('button', { type: 'button', class: 'link-btn', onclick: () => { addOption(); optionsBox.lastChild.focus(); } }, '+ Add option');
  const form = h('form', { novalidate: true },
    field('Question', h('input', { name: 'question', required: true, maxlength: 200, placeholder: 'e.g. Which night for the fancy dinner?' })),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Options'), optionsBox, addBtn),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'multi' }), h('span', {}, 'Allow picking more than one')),
    formError(),
    h('div', { class: 'form-actions' },
      h('button', { type: 'button', class: 'btn ghost', onclick: closeModal }, 'Cancel'),
      h('button', { type: 'submit', class: 'btn primary' }, 'Post poll')));
  addOption(); addOption(); addOption();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    try {
      const { trip } = await api('POST', `/api/trips/${state.trip.id}/polls`, {
        question: fd.get('question'), options: fd.getAll('option').map((o) => o.trim()).filter(Boolean), multi: fd.get('multi') === 'on',
      });
      closeModal();
      setTrip(trip);
      await pollOnce();
      scrollChat(true);
    } catch (err) { showFormError(form, err.message); }
  });
  openModal('New poll', form);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Installable app + offline support
// ---------------------------------------------------------------------------
function clearOfflineData() {
  // Cached trip data belongs to whoever was logged in — never show it to the next person
  if ('caches' in window) caches.delete('wander-data-v1').catch(() => {});
}
function updateOnline() { $('#offline').hidden = navigator.onLine; }
window.addEventListener('online', () => { updateOnline(); if (state.trip) pollOnce(); });
window.addEventListener('offline', updateOnline);
updateOnline();
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(() => { /* offline support is optional */ });
}

(async function boot() {
  try {
    const { user } = await api('GET', '/api/me');
    state.me = user;
    await startApp();
  } catch {
    renderAuth();
  }
})();

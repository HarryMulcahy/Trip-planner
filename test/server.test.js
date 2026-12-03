import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createApp } from '../server.js';

// Drives the real request handler in-process with mock req/res objects —
// no socket needed (some sandboxes forbid listen()). Same routing, auth,
// validation and static serving as production; separate cookie jars per client.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wander-test-'));
const dataFile = path.join(dir, 'data.json');
const { handler } = createApp({ dataFile });

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

function request(method, url, { headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const req = Readable.from(body ? [Buffer.from(body)] : []);
    Object.assign(req, {
      method, url, socket: { remoteAddress: '127.0.0.1' },
      headers: { host: 'localhost:3000', ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) },
    });
    const out = {};
    const res = {
      setHeader: (k, v) => { out[k.toLowerCase()] = v; },
      writeHead: (status, h = {}) => { res.statusCode = status; for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = v; },
      end: (b) => { const buf = b ? Buffer.from(b) : Buffer.alloc(0); resolve({ status: res.statusCode, headers: out, buf, text: buf.toString('utf8') }); },
    };
    handler(req, res);
  });
}

function client() {
  let cookie = '';
  return async (method, url, body, headers = {}) => {
    const res = await request(method, url, {
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers['set-cookie'];
    if (set) cookie = String(set).split(';')[0];
    let json = null;
    try { json = JSON.parse(res.text); } catch { /* html */ }
    return { status: res.status, json, text: res.text };
  };
}

const alice = client();
const bob = client();
const eve = client();
let trip;

test('register, login, me', async () => {
  let r = await alice('POST', '/api/register', { username: 'alice', name: 'Alice', password: 'password1' });
  assert.equal(r.status, 201);
  assert.equal(r.json.user.name, 'Alice');
  assert.equal(r.json.user.hash, undefined, 'never leak password hash');
  r = await bob('POST', '/api/register', { username: 'bob', name: 'Bob', password: 'password2' });
  assert.equal(r.status, 201);
  r = await eve('POST', '/api/register', { username: 'eve', name: 'Eve', password: 'password3' });
  assert.equal(r.status, 201);

  assert.equal((await alice('POST', '/api/register', { username: 'ALICE', name: 'x', password: 'password1' })).status, 409);
  assert.equal((await client()('POST', '/api/login', { username: 'alice', password: 'wrong-pass' })).status, 401);
  const fresh = client();
  assert.equal((await fresh('POST', '/api/login', { username: 'Alice', password: 'password1' })).status, 200);
  assert.equal((await fresh('GET', '/api/me')).json.user.username, 'alice');
  assert.equal((await client()('GET', '/api/me')).status, 401);
});

test('create trip, join by code, isolation from non-members', async () => {
  let r = await alice('POST', '/api/trips', { name: 'Lisbon', destination: 'Lisbon, PT', startDate: '2027-05-01', endDate: '2027-05-04', currency: 'EUR' });
  assert.equal(r.status, 201);
  trip = r.json.trip;
  assert.match(trip.inviteCode, /^[A-Z2-9]{8}$/);

  r = await bob('POST', '/api/join', { code: trip.inviteCode.toLowerCase() });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.trip.memberIds.length, 2);

  // Eve is not a member — every trip route must 404
  assert.equal((await eve('GET', `/api/trips/${trip.id}`)).status, 404);
  assert.equal((await eve('GET', `/api/trips/${trip.id}/poll`)).status, 404);
  assert.equal((await eve('POST', `/api/trips/${trip.id}/messages`, { text: 'hi' })).status, 404);
  assert.equal((await eve('GET', '/api/trips')).json.trips.length, 0);
  assert.equal((await eve('POST', '/api/join', { code: 'NOPE2345' })).status, 404);
});

test('chat messages and polling', async () => {
  await alice('POST', `/api/trips/${trip.id}/messages`, { text: 'Flights booked?' });
  await bob('POST', `/api/trips/${trip.id}/messages`, { text: '<script>alert(1)</script>' });
  const r = await alice('GET', `/api/trips/${trip.id}/poll?after=0`);
  const texts = r.json.messages.map((m) => m.text);
  assert.ok(texts.includes('Flights booked?'));
  assert.ok(texts.includes('<script>alert(1)</script>'), 'stored verbatim; rendered as text by the client');
  assert.ok(r.json.messages.some((m) => m.system && /joined/.test(m.text)));
  const last = r.json.messages.at(-1).seq;
  assert.equal((await alice('GET', `/api/trips/${trip.id}/poll?after=${last}`)).json.messages.length, 0);
  assert.equal((await alice('POST', `/api/trips/${trip.id}/messages`, { text: '   ' })).status, 400);
});

test('itinerary items, balances and settle-up', async () => {
  const A = trip.ownerId;
  const B = (await bob('GET', '/api/me')).json.user.id;
  const E = (await eve('GET', '/api/me')).json.user.id;

  let r = await alice('POST', `/api/trips/${trip.id}/items`, {
    type: 'hotel', title: 'Alfama flat', date: '2027-05-01', price: '300', ease: 4,
    payerId: A, split: { mode: 'equal', participants: [A, B] },
  });
  assert.equal(r.status, 201);
  r = await bob('POST', `/api/trips/${trip.id}/items`, {
    type: 'food', title: 'Time Out Market', date: '2027-05-02', time: '19:30', price: '80,00',
    payerId: B, split: { mode: 'custom', amounts: { [A]: '50', [B]: '30' } },
  });
  assert.equal(r.status, 201);
  assert.deepEqual(r.json.trip.balances, { [A]: 15000 - 5000, [B]: -15000 + 5000 });
  assert.deepEqual(r.json.trip.settlements, [{ from: B, to: A, amount: 10000 }]);

  // validation
  const bad = (body) => alice('POST', `/api/trips/${trip.id}/items`, { type: 'activity', title: 'x', price: '10', payerId: A, split: { mode: 'equal', participants: [A] }, ...body });
  assert.equal((await bad({ split: { mode: 'custom', amounts: { [A]: '5' } } })).status, 400, 'custom split must sum to price');
  assert.equal((await bad({ payerId: E })).status, 400, 'payer must be a member');
  assert.equal((await bad({ split: { mode: 'equal', participants: [E] } })).status, 400, 'participants must be members');
  assert.equal((await bad({ type: 'spaceship' })).status, 400);
  assert.equal((await bad({ ease: 9 })).status, 400);
  assert.equal((await bad({ price: '-3' })).status, 400);
  assert.equal((await bad({ time: '25:00' })).status, 400);

  // free item needs no payer
  r = await alice('POST', `/api/trips/${trip.id}/items`, { type: 'activity', title: 'Walk the Alfama', price: '', ease: 5 });
  assert.equal(r.status, 201);

  // record payment → square
  r = await bob('POST', `/api/trips/${trip.id}/payments`, { from: B, to: A, amount: '100.00' });
  assert.equal(r.status, 201);
  assert.deepEqual(r.json.trip.settlements, []);
  assert.ok(Object.values(r.json.trip.balances).every((v) => v === 0));

  // edit + delete
  const hotel = r.json.trip.items.find((i) => i.title === 'Alfama flat');
  r = await bob('PUT', `/api/trips/${trip.id}/items/${hotel.id}`, { ...hotel, price: '320', split: hotel.split });
  assert.equal(r.status, 200);
  assert.equal(r.json.trip.items.find((i) => i.id === hotel.id).amount, 32000);
  r = await bob('DELETE', `/api/trips/${trip.id}/items/${hotel.id}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.trip.items.length, 2);
});

test('score config is saved and normalised', async () => {
  const r = await bob('PATCH', `/api/trips/${trip.id}`, { scoreConfig: { weights: { activities: 999, ease: 10, cost: 10 }, targetActivities: 3, maxCostPerActivity: 5000 } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.trip.scoreConfig, { weights: { activities: 100, ease: 10, cost: 10, interest: 20 }, targetActivities: 3, maxCostPerActivity: 5000 });
});

test('only the owner can reset the invite code; leaving transfers ownership', async () => {
  assert.equal((await bob('POST', `/api/trips/${trip.id}/invite`, {})).status, 403);
  const r = await alice('POST', `/api/trips/${trip.id}/invite`, {});
  assert.notEqual(r.json.trip.inviteCode, trip.inviteCode);
  assert.equal((await eve('POST', '/api/join', { code: trip.inviteCode })).status, 404, 'old code is dead');

  assert.equal((await alice('POST', `/api/trips/${trip.id}/leave`, {})).status, 200);
  assert.equal((await alice('GET', `/api/trips/${trip.id}`)).status, 404);
  const t = (await bob('GET', `/api/trips/${trip.id}`)).json.trip;
  assert.equal(t.ownerId, t.memberIds[0]);
  assert.equal(t.users[trip.ownerId].isMember, false, 'ex-member still resolvable for history');
  assert.equal((await bob('POST', `/api/trips/${trip.id}/leave`, {})).json.deleted, true);
});

test('CSRF and request hygiene', async () => {
  assert.equal((await alice('POST', '/api/trips', { name: 'x' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await request('POST', '/api/trips', { headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401, 'auth checked before the body is read');
  const r = await alice('POST', '/api/trips', undefined, { 'Content-Type': 'text/plain' });
  assert.equal(r.status, 415, 'non-JSON bodies (e.g. cross-site forms) rejected');
  for (const p of ['/../server.js', '/%2e%2e/server.js', '/lib/../../server.js', '/..%2fserver.js']) {
    assert.equal((await request('GET', p)).text.includes('createApp'), false, `no path traversal via ${p}`);
  }
});

test('static files served with security headers; data persisted to disk', async () => {
  const res = await request('GET', '/');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-security-policy'], /default-src 'self'/);
  assert.ok(res.text.includes('<div id="app"'));
  const calc = await request('GET', '/lib/calc.js');
  assert.match(calc.headers['content-type'], /javascript/);
  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.equal(Object.keys(saved.users).length, 3);
  assert.ok(Object.values(saved.users).every((u) => u.hash && u.salt));
});

// ---------------------------------------------------------------------------
// Phase 1 features: status/link, votes, comments, RSVP, budgets, polls,
// unread + mentions, home feed, and migration of old data files.
// ---------------------------------------------------------------------------
test('booking status, link validation, votes and comments', async () => {
  const t = (await alice('POST', '/api/trips', { name: 'Porto', startDate: '2027-06-10', endDate: '2027-06-12' })).json.trip;
  await bob('POST', '/api/join', { code: t.inviteCode });
  const A = t.ownerId;
  const item = (body) => alice('POST', `/api/trips/${t.id}/items`, { type: 'activity', title: 'Port cellar tour', date: '2027-06-11', ...body });

  assert.equal((await item({ status: 'maybe-ish' })).status, 400);
  assert.equal((await item({ link: 'javascript:alert(1)' })).status, 400, 'only http(s) links');
  assert.equal((await item({ link: 'not a url' })).status, 400);
  let r = await item({ status: 'booked', bookingRef: 'PC-123', link: 'https://example.com/tour' });
  assert.equal(r.status, 201);
  let it = r.json.trip.items[0];
  assert.deepEqual([it.status, it.bookingRef, it.link, it.votes, it.comments], ['booked', 'PC-123', 'https://example.com/tour', [], []]);

  // votes toggle
  r = await bob('POST', `/api/trips/${t.id}/items/${it.id}/vote`, {});
  assert.equal(r.json.trip.items[0].votes.length, 1);
  r = await bob('POST', `/api/trips/${t.id}/items/${it.id}/vote`, {});
  assert.equal(r.json.trip.items[0].votes.length, 0);
  await alice('POST', `/api/trips/${t.id}/items/${it.id}/vote`, {});

  // comments: anyone can post, only the author can delete
  r = await bob('POST', `/api/trips/${t.id}/items/${it.id}/comments`, { text: 'Is lunch included?' });
  assert.equal(r.status, 201);
  const c = r.json.trip.items[0].comments[0];
  assert.equal((await alice('DELETE', `/api/trips/${t.id}/items/${it.id}/comments/${c.id}`)).status, 403);
  assert.equal((await alice('POST', `/api/trips/${t.id}/items/${it.id}/comments`, { text: '' })).status, 400);

  // editing an item keeps its votes and comments
  r = await alice('PUT', `/api/trips/${t.id}/items/${it.id}`, { type: 'activity', title: 'Port cellar tour (Graham’s)', status: 'idea' });
  it = r.json.trip.items[0];
  assert.equal(it.status, 'idea');
  assert.equal(it.votes.length, 1);
  assert.equal(it.comments.length, 1);
  assert.equal((await bob('DELETE', `/api/trips/${t.id}/items/${it.id}/comments/${c.id}`)).status, 200);
  assert.equal((await eve('POST', `/api/trips/${t.id}/items/${it.id}/vote`, {})).status, 404, 'non-members cannot vote');
  assert.equal(A, t.ownerId);
});

test('RSVP and private budgets', async () => {
  const t = (await alice('POST', '/api/trips', { name: 'Berlin' })).json.trip;
  await bob('POST', '/api/join', { code: t.inviteCode });
  const B = (await bob('GET', '/api/me')).json.user.id;
  assert.equal(t.rsvp[t.ownerId].status, 'going', 'creator defaults to going');

  assert.equal((await bob('PUT', `/api/trips/${t.id}/rsvp`, { status: 'yes' })).status, 400);
  assert.equal((await bob('PUT', `/api/trips/${t.id}/rsvp`, { status: 'going', arrive: '2027-07-05', depart: '2027-07-01' })).status, 400);
  let r = await bob('PUT', `/api/trips/${t.id}/rsvp`, { status: 'maybe', arrive: '2027-07-01', depart: '2027-07-03' });
  assert.deepEqual(r.json.trip.rsvp[B], { status: 'maybe', arrive: '2027-07-01', depart: '2027-07-03' });
  const msgs = (await alice('GET', `/api/trips/${t.id}/poll?after=0`)).json.messages;
  assert.ok(msgs.some((m) => m.system && m.text === 'Bob might come'));

  r = await alice('PUT', `/api/trips/${t.id}/budget`, { amount: '750' });
  assert.equal(r.json.trip.myBudget, 75000);
  assert.equal((await bob('GET', `/api/trips/${t.id}`)).json.trip.myBudget, null, 'budgets are private');
  assert.ok(!JSON.stringify((await bob('GET', `/api/trips/${t.id}`)).json).includes('75000'), 'not leaked anywhere in the payload');
  assert.equal((await alice('PUT', `/api/trips/${t.id}/budget`, { amount: '0' })).status, 400);
  r = await alice('PUT', `/api/trips/${t.id}/budget`, { amount: '' });
  assert.equal(r.json.trip.myBudget, null);
});

test('polls: single/multi choice, closing, permissions, chat message', async () => {
  const t = (await alice('POST', '/api/trips', { name: 'Paris' })).json.trip;
  await bob('POST', '/api/join', { code: t.inviteCode });
  const P = `/api/trips/${t.id}/polls`;
  assert.equal((await bob('POST', P, { question: 'Dinner?', options: ['Bistro'] })).status, 400, 'needs 2+ options');
  assert.equal((await bob('POST', P, { question: 'Dinner?', options: ['A', 'a ', 'A'] })).status, 400, 'duplicates collapse');
  let r = await bob('POST', P, { question: 'Which night?', options: ['Friday', 'Saturday', ''] });
  assert.equal(r.status, 201);
  const poll = r.json.trip.polls[0];
  assert.equal(poll.options.length, 2);
  const [fri, sat] = poll.options;

  const msgs = (await alice('GET', `/api/trips/${t.id}/poll?after=0`)).json.messages;
  assert.ok(msgs.some((m) => m.kind === 'poll' && m.pollId === poll.id));

  await alice('POST', `${P}/${poll.id}/vote`, { optionId: fri.id });
  r = await alice('POST', `${P}/${poll.id}/vote`, { optionId: sat.id }); // single choice: moves the vote
  let opts = r.json.trip.polls[0].options;
  assert.deepEqual(opts.map((o) => o.votes.length), [0, 1]);
  r = await alice('POST', `${P}/${poll.id}/vote`, { optionId: sat.id }); // clicking again un-votes
  assert.deepEqual(r.json.trip.polls[0].options.map((o) => o.votes.length), [0, 0]);
  await alice('POST', `${P}/${poll.id}/vote`, { optionId: sat.id });
  await bob('POST', `${P}/${poll.id}/vote`, { optionId: sat.id });

  assert.equal((await eve('POST', `${P}/${poll.id}/close`, {})).status, 404);
  r = await alice('POST', `${P}/${poll.id}/close`, {}); // organiser may close someone else's poll
  assert.equal(r.status, 200);
  assert.equal(r.json.trip.polls[0].closed, true);
  assert.equal((await bob('POST', `${P}/${poll.id}/vote`, { optionId: fri.id })).status, 400, 'closed polls reject votes');
  const after = (await alice('GET', `/api/trips/${t.id}/poll?after=0`)).json.messages;
  assert.ok(after.some((m) => m.system && /winner: “Saturday”/.test(m.text)));

  // multi-choice
  r = await alice('POST', P, { question: 'Museums?', options: ['Louvre', 'Orsay', 'Rodin'], multi: true });
  const multi = r.json.trip.polls[1];
  await bob('POST', `${P}/${multi.id}/vote`, { optionId: multi.options[0].id });
  r = await bob('POST', `${P}/${multi.id}/vote`, { optionId: multi.options[2].id });
  opts = r.json.trip.polls[1].options;
  assert.deepEqual(opts.map((o) => o.votes.length), [1, 0, 1]);
  assert.equal((await bob('POST', `${P}/${multi.id}/close`, {})).status, 403, 'only creator or organiser');
});

test('unread counts and @mentions; reading clears them', async () => {
  const t = (await alice('POST', '/api/trips', { name: 'Rome' })).json.trip;
  await bob('POST', '/api/join', { code: t.inviteCode });
  await alice('GET', `/api/trips/${t.id}/poll?after=0&read=1`);
  await bob('POST', `/api/trips/${t.id}/messages`, { text: 'Gelato tour?' });
  await bob('POST', `/api/trips/${t.id}/messages`, { text: 'what do you think @Alice.' });
  await alice('POST', `/api/trips/${t.id}/messages`, { text: 'my own message does not count' });
  let s = (await alice('GET', '/api/trips')).json.trips.find((x) => x.id === t.id);
  assert.equal(s.unread, 2);
  assert.equal(s.mentioned, true);
  const bobs = (await bob('GET', '/api/trips')).json.trips.find((x) => x.id === t.id);
  assert.equal(bobs.mentioned, false);

  await alice('GET', `/api/trips/${t.id}/poll?after=0&read=1`);
  s = (await alice('GET', '/api/trips')).json.trips.find((x) => x.id === t.id);
  assert.deepEqual([s.unread, s.mentioned], [0, false]);
});

test('home feed aggregates every trip for the user only', async () => {
  const h = (await bob('GET', '/api/home')).json.trips;
  assert.ok(h.length >= 4);
  const paris = h.find((x) => x.name === 'Paris');
  assert.ok(paris);
  assert.equal(paris.myRsvp, null, 'joined members start with no RSVP');
  for (const x of h) {
    for (const k of ['colorIndex', 'counts', 'items', 'toBook', 'iOwe', 'owedToMe', 'openPolls', 'members', 'myBalance', 'unread']) assert.ok(k in x, k);
  }
  assert.ok(paris.openPolls.some((p) => p.question === 'Museums?' && p.voted));
  assert.ok(!paris.openPolls.some((p) => p.question === 'Which night?'), 'closed polls excluded');
  const porto = h.find((x) => x.name === 'Porto');
  assert.equal(porto.counts.idea, 1);
  assert.deepEqual(porto.items, [], 'PUT is a full replace: the edit above sent no date, so the item is unscheduled');
  assert.deepEqual(porto.toBook, [], 'ideas are not on the to-book list');
  assert.equal((await eve('GET', '/api/home')).json.trips.length, 0);
  assert.deepEqual([...new Set(h.map((x) => x.colorIndex))].length, h.length, 'distinct colour slot per trip');
});

test('data files from the first version are migrated on load', async () => {
  const crypto = await import('node:crypto');
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wander-legacy-'));
  const file = path.join(legacyDir, 'data.json');
  const token = 'legacy-token';
  fs.writeFileSync(file, JSON.stringify({
    users: { u1: { id: 'u1', username: 'old', name: 'Old Timer', salt: 's', hash: '00' } },
    sessions: { [crypto.createHash('sha256').update(token).digest('hex')]: { userId: 'u1', expiresAt: Date.now() + 1e9 } },
    trips: { t1: { id: 't1', name: 'Legacy', destination: '', startDate: '', endDate: '', currency: 'EUR', ownerId: 'u1', memberIds: ['u1'],
      inviteCode: 'AAAA2222', items: [{ id: 'i1', type: 'food', title: 'Old item', amount: 0, payerId: null, split: { mode: 'equal', participants: [] }, createdAt: 1 }],
      payments: [], messages: [], msgSeq: 0, version: 1, scoreConfig: { weights: { activities: 40, ease: 30, cost: 30 }, targetActivities: 6, maxCostPerActivity: 15000 }, createdAt: 1, updatedAt: 1 } },
  }));
  const legacy = createApp({ dataFile: file }).handler;
  const call = (method, url, body) => new Promise((resolve) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    Object.assign(req, { method, url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost', cookie: `wander_sid=${token}`, ...(body ? { 'content-type': 'application/json' } : {}) } });
    const res = { setHeader() {}, writeHead(st) { this.statusCode = st; }, end(b) { resolve({ status: this.statusCode, json: JSON.parse(b) }); } };
    legacy(req, res);
  });
  let r = await call('GET', '/api/trips/t1');
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.trip.items[0].status, r.json.trip.items[0].votes, r.json.trip.polls, r.json.trip.rsvp], ['tobook', [], [], {}]);
  r = await call('POST', '/api/trips/t1/items/i1/vote', {});
  assert.equal(r.status, 200);
  assert.equal((await call('GET', '/api/home')).json.trips[0].counts.tobook, 1);
  fs.rmSync(legacyDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Phase 2: currencies, receipts, map, installable app
// ---------------------------------------------------------------------------
test('multi-currency items, rate changes, main-currency change', async () => {
  const t = (await alice('POST', '/api/trips', { name: 'Tokyo', currency: 'EUR' })).json.trip;
  await bob('POST', '/api/join', { code: t.inviteCode });
  const A = t.ownerId;
  const B = (await bob('GET', '/api/me')).json.user.id;
  const add = (body) => alice('POST', `/api/trips/${t.id}/items`, { type: 'food', title: 'Sushi', payerId: A, ...body });

  assert.equal((await add({ currency: 'JPY', price: '12000', split: { mode: 'equal', participants: [A, B] } })).status, 400, 'needs a rate');
  assert.equal((await add({ currency: 'XXX', price: '1' })).status, 400);
  assert.equal((await add({ currency: 'JPY', rate: '-1', price: '1' })).status, 400);
  let r = await add({ currency: 'JPY', rate: '0.0062', price: '12000', split: { mode: 'custom', amounts: { [A]: '8000', [B]: '4000' } } });
  assert.equal(r.status, 201);
  let it = r.json.trip.items[0];
  assert.deepEqual([it.currency, it.originalAmount, it.amount], ['JPY', 1200000, 7440]);
  assert.deepEqual(it.split.originalAmounts, { [A]: 800000, [B]: 400000 });
  assert.deepEqual(it.split.amounts, { [A]: 4960, [B]: 2480 });
  assert.equal(r.json.trip.rates.JPY, 6200, 'rate saved on the trip');
  assert.deepEqual(r.json.trip.balances, { [A]: 2480, [B]: -2480 }, 'balances in the main currency');
  assert.equal((await add({ currency: 'JPY', price: '12000', split: { mode: 'custom', amounts: { [A]: '1' } } })).status, 400, 'custom split checked in item currency');

  // a second JPY item reuses the saved rate
  r = await add({ currency: 'JPY', price: '1000', split: { mode: 'equal', participants: [A, B] } });
  assert.equal(r.json.trip.items[1].amount, 620);

  // changing the rate re-converts every JPY item
  r = await bob('PATCH', `/api/trips/${t.id}`, { rates: { JPY: '0.006' } });
  assert.deepEqual(r.json.trip.items.map((i) => i.amount), [7200, 600]);
  assert.deepEqual(r.json.trip.items[0].split.amounts, { [A]: 4800, [B]: 2400 });
  assert.equal((await bob('PATCH', `/api/trips/${t.id}`, { rates: {} })).status, 400, 'cannot drop a rate in use');
  assert.equal((await bob('PATCH', `/api/trips/${t.id}`, { rates: { JPY: 'lots' } })).status, 400);

  // editing via the form's rate field also updates the trip rate
  it = r.json.trip.items[1];
  r = await alice('PUT', `/api/trips/${t.id}/items/${it.id}`, { type: 'food', title: 'Ramen', currency: 'JPY', rate: '0.0065', price: '1000', payerId: A, split: { mode: 'equal', participants: [A, B] } });
  assert.deepEqual(r.json.trip.items.map((i) => i.amount), [7800, 650]);

  // main-currency change relabels main-currency items, keeps foreign ones converting
  await alice('POST', `/api/trips/${t.id}/items`, { type: 'activity', title: 'Museum', price: '20', payerId: A, split: { mode: 'equal', participants: [A] } });
  r = await alice('PATCH', `/api/trips/${t.id}`, { currency: 'GBP' });
  const museum = r.json.trip.items.find((i) => i.title === 'Museum');
  assert.deepEqual([museum.currency, museum.amount], ['GBP', 2000]);
  assert.equal(r.json.trip.items[0].currency, 'JPY');
});

test('receipts: JPEG only, members only, size limit, cleanup', async () => {
  const t = (await alice('POST', '/api/trips', { name: 'Receipts trip' })).json.trip;
  await bob('POST', '/api/join', { code: t.inviteCode });
  const itemId = (await alice('POST', `/api/trips/${t.id}/items`, { type: 'food', title: 'Dinner' })).json.trip.items[0].id;
  const url = `/api/trips/${t.id}/items/${itemId}/receipts`;
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 7)]);

  assert.equal((await bob('POST', url, undefined, { 'Content-Type': 'image/png' })).status, 415);
  const fake = await request('POST', url, { headers: { 'Content-Type': 'image/jpeg', Cookie: '' }, body: jpeg });
  assert.equal(fake.status, 401);
  // our client() helper JSON-encodes bodies, so send raw bytes with bob's cookie via a fresh login
  const raw = async (who, body, type = 'image/jpeg') => {
    const login = await request('POST', '/api/login', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: who, password: who === 'alice' ? 'password1' : 'password2' }) });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    return request('POST', url, { headers: { 'Content-Type': type, Cookie: cookie }, body });
  };
  assert.equal((await raw('bob', Buffer.from('not an image at all'))).status, 400, 'magic bytes checked');
  assert.equal((await raw('bob', Buffer.alloc(3 * 1024 * 1024 + 10, 0xff))).status, 413);
  let r = await raw('bob', jpeg);
  assert.equal(r.status, 201);
  const receipt = JSON.parse(r.text).trip.items[0].receipts[0];
  const file = path.join(dir, 'uploads', `${receipt.id}.jpg`);
  assert.ok(fs.existsSync(file));

  const got = await request('GET', `/api/trips/${t.id}/receipts/${receipt.id}`, { headers: { Cookie: (await (async () => { const l = await request('POST', '/api/login', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'password1' }) }); return String(l.headers['set-cookie']).split(';')[0]; })()) } });
  assert.equal(got.status, 200);
  assert.equal(got.headers['content-type'], 'image/jpeg');
  assert.ok(got.buf.equals(jpeg), 'bytes round-trip');
  assert.equal((await eve('GET', `/api/trips/${t.id}/receipts/${receipt.id}`)).status, 404, 'non-members cannot view');

  // only the uploader or organiser may delete; organiser (alice) can
  const carol = client();
  await carol('POST', '/api/register', { username: 'carol', name: 'Carol', password: 'password4' });
  await carol('POST', '/api/join', { code: t.inviteCode });
  assert.equal((await carol('DELETE', `${url}/${receipt.id}`)).status, 403);
  r = await alice('DELETE', `${url}/${receipt.id}`);
  assert.equal(r.status, 200);
  await new Promise((res) => setTimeout(res, 50));
  assert.ok(!fs.existsSync(file), 'file removed');

  // deleting the item removes its receipt files too
  r = await raw('alice', jpeg);
  const rid = JSON.parse(r.text).trip.items[0].receipts[0].id;
  await alice('DELETE', `/api/trips/${t.id}/items/${itemId}`);
  await new Promise((res) => setTimeout(res, 50));
  assert.ok(!fs.existsSync(path.join(dir, 'uploads', `${rid}.jpg`)));
});

test('map: geocode proxy (cached, failure-tolerant) and manual pins', async () => {
  const geoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wander-geo-'));
  let calls = 0;
  const { handler: h2 } = createApp({
    dataFile: path.join(geoDir, 'd.json'),
    geocode: async (q) => { calls += 1; if (q === 'boom') throw new Error('network'); return q.includes('nowhere') ? null : { lat: 38.7139, lon: -9.1334, label: q }; },
  });
  const call = (method, url, body, cookie = '') => new Promise((resolve) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    Object.assign(req, { method, url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost', cookie, ...(body ? { 'content-type': 'application/json' } : {}) } });
    const hdrs = {};
    const res = { setHeader(k, v) { hdrs[k.toLowerCase()] = v; }, writeHead(st) { this.statusCode = st; }, end(b) { resolve({ status: this.statusCode, json: JSON.parse(b), cookie: hdrs['set-cookie'] && String(hdrs['set-cookie']).split(';')[0] }); } };
    h2(req, res);
  });
  const cookie = (await call('POST', '/api/register', { username: 'mapper', name: 'Map', password: 'password9' })).cookie;
  assert.equal((await call('GET', '/api/geocode?q=Lisbon')).status, 401);
  let r = await call('GET', '/api/geocode?q=Alfama,%20Lisbon', null, cookie);
  assert.deepEqual(r.json.result, { lat: 38.7139, lon: -9.1334, label: 'Alfama, Lisbon' });
  await call('GET', '/api/geocode?q=alfama,%20%20LISBON', null, cookie);
  assert.equal(calls, 1, 'normalised queries are cached');
  assert.equal((await call('GET', '/api/geocode?q=nowhere%20at%20all', null, cookie)).json.result, null);
  r = await call('GET', '/api/geocode?q=boom', null, cookie);
  assert.equal(r.status, 502);
  assert.match(r.json.error, /place pins by hand/);
  assert.equal((await call('GET', '/api/geocode?q=x', null, cookie)).status, 400);

  const t = (await call('POST', '/api/trips', { name: 'Lisbon' }, cookie)).json.trip;
  const it = (await call('POST', `/api/trips/${t.id}/items`, { type: 'activity', title: 'Castle', location: 'São Jorge' }, cookie)).json.trip.items[0];
  const G = `/api/trips/${t.id}/items/${it.id}/geo`;
  assert.equal((await call('PUT', G, { lat: 91, lon: 0 }, cookie)).status, 400);
  assert.equal((await call('PUT', G, { lat: 'x', lon: 0 }, cookie)).status, 400);
  r = await call('PUT', G, { lat: 38.71389123456, lon: -9.13333 }, cookie);
  assert.deepEqual(r.json.trip.items[0].geo, { lat: 38.713891, lon: -9.13333 });
  // editing without changing location keeps the pin; changing location clears it
  r = await call('PUT', `/api/trips/${t.id}/items/${it.id}`, { type: 'activity', title: 'Castle tour', location: 'São Jorge' }, cookie);
  assert.ok(r.json.trip.items[0].geo);
  r = await call('PUT', `/api/trips/${t.id}/items/${it.id}`, { type: 'activity', title: 'Castle tour', location: 'Belém' }, cookie);
  assert.equal(r.json.trip.items[0].geo, null);
  r = await call('PUT', G, { lat: 38.69, lon: -9.21 }, cookie);
  r = await call('PUT', G, { lat: null, lon: null }, cookie);
  assert.equal(r.json.trip.items[0].geo, null, 'pin removed');
  fs.rmSync(geoDir, { recursive: true, force: true });
});

test('installable app assets and CSP for map tiles', async () => {
  const man = await request('GET', '/manifest.webmanifest');
  assert.equal(man.status, 200);
  assert.match(man.headers['content-type'], /manifest\+json/);
  const m = JSON.parse(man.text);
  assert.equal(m.display, 'standalone');
  for (const icon of m.icons) {
    const r = await request('GET', icon.src);
    assert.equal(r.status, 200, icon.src);
    assert.ok(r.buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'valid PNG signature');
  }
  const sw = await request('GET', '/sw.js');
  assert.match(sw.headers['content-type'], /javascript/);
  const page = await request('GET', '/');
  assert.match(page.headers['content-security-policy'], /img-src 'self' data: blob: https:\/\/tile\.openstreetmap\.org;/);
  assert.match(page.headers['content-security-policy'], /connect-src 'self'/, 'no third-party fetches from the page');
});

test('TRUST_PROXY: login rate limit is per client, not per proxy', async () => {
  const pdir = fs.mkdtempSync(path.join(os.tmpdir(), 'wander-proxy-'));
  const { handler: hp } = createApp({ dataFile: path.join(pdir, 'd.json'), trustProxy: true });
  const login = (xff) => new Promise((resolve) => {
    const req = Readable.from([Buffer.from(JSON.stringify({ username: 'nobody', password: 'wrongpass1' }))]);
    Object.assign(req, { method: 'POST', url: '/api/login', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'x', 'content-type': 'application/json', 'x-forwarded-for': xff } });
    hp(req, { setHeader() {}, writeHead(st) { this.st = st; }, end() { resolve(this.st); } });
  });
  for (let i = 0; i < 20; i++) await login('203.0.113.9');
  assert.equal(await login('203.0.113.9'), 429, 'attacker is throttled');
  assert.equal(await login('198.51.100.7'), 401, 'another visitor behind the same proxy is not');
  fs.rmSync(pdir, { recursive: true, force: true });
});

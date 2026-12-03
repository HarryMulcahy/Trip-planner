import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMoney, itemShares, computeBalances, settleUp, worthinessScore,
  normalizeScoreConfig, DEFAULT_SCORE_CONFIG, scoreBand, userShareTotal, presentOn,
} from '../public/lib/calc.js';
import { buildIcs, buildCsv, csvCell } from '../public/lib/export.js';

test('parseMoney handles common formats without float error', () => {
  assert.equal(parseMoney('12'), 1200);
  assert.equal(parseMoney('12.5'), 1250);
  assert.equal(parseMoney('0.29'), 29); // 0.29*100 = 28.999… in floats
  assert.equal(parseMoney('12,50'), 1250); // European decimal comma
  assert.equal(parseMoney('1,234.56'), 123456);
  assert.equal(parseMoney(''), 0);
  assert.equal(parseMoney(19.99), 1999);
  for (const bad of ['-5', 'abc', '1.234', '1e5', '12.', null]) assert.equal(parseMoney(bad), null, bad);
});

test('equal split distributes leftover cents and always sums to the amount', () => {
  const shares = itemShares({ amount: 1000, split: { mode: 'equal', participants: ['a', 'b', 'c'] } });
  assert.deepEqual(shares, { a: 334, b: 333, c: 333 });
  for (let amount = 1; amount < 500; amount += 7) {
    const s = itemShares({ amount, split: { mode: 'equal', participants: ['a', 'b', 'c', 'd'] } });
    assert.equal(Object.values(s).reduce((x, y) => x + y, 0), amount);
  }
});

test('custom split uses explicit amounts', () => {
  assert.deepEqual(itemShares({ amount: 5000, split: { mode: 'custom', amounts: { a: 3000, b: 2000, c: 0 } } }), { a: 3000, b: 2000 });
});

test('balances: payer is owed, participants owe, total is zero', () => {
  const items = [
    { amount: 9000, payerId: 'a', split: { mode: 'equal', participants: ['a', 'b', 'c'] } }, // hotel
    { amount: 3000, payerId: 'b', split: { mode: 'equal', participants: ['b', 'c'] } }, // dinner
    { amount: 0, payerId: null, split: { mode: 'equal', participants: [] } }, // free walk
  ];
  const bal = computeBalances(items, [], ['a', 'b', 'c', 'd']);
  assert.deepEqual(bal, { a: 6000, b: -1500, c: -4500, d: 0 });
  assert.equal(Object.values(bal).reduce((x, y) => x + y, 0), 0);
});

test('payments reduce debts', () => {
  const items = [{ amount: 2000, payerId: 'a', split: { mode: 'equal', participants: ['a', 'b'] } }];
  const bal = computeBalances(items, [{ from: 'b', to: 'a', amount: 1000 }], ['a', 'b']);
  assert.deepEqual(bal, { a: 0, b: 0 });
});

test('settleUp clears every balance with at most n-1 transfers', () => {
  const bal = { a: 6000, b: -1500, c: -4500, d: 0 };
  const tx = settleUp(bal);
  assert.deepEqual(tx, [{ from: 'c', to: 'a', amount: 4500 }, { from: 'b', to: 'a', amount: 1500 }]);

  // randomised: applying the transfers always zeroes everyone
  for (let run = 0; run < 200; run++) {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    const b = Object.fromEntries(ids.map((u) => [u, 0]));
    for (let i = 0; i < 8; i++) {
      const amt = 1 + Math.floor(Math.random() * 10000);
      const payer = ids[Math.floor(Math.random() * ids.length)];
      const ps = ids.filter(() => Math.random() < 0.6);
      if (!ps.length) continue;
      const shares = itemShares({ amount: amt, split: { mode: 'equal', participants: ps } });
      b[payer] += amt;
      for (const [u, c] of Object.entries(shares)) b[u] -= c;
    }
    const transfers = settleUp(b);
    const after = { ...b };
    for (const t of transfers) { after[t.from] += t.amount; after[t.to] -= t.amount; assert.ok(t.amount > 0); }
    assert.ok(Object.values(after).every((v) => v === 0));
    assert.ok(transfers.length <= ids.length - 1);
  }
});

test('worthiness score: breakdown and weighted blend', () => {
  const items = [
    { type: 'activity', amount: 4000, ease: 5 },
    { type: 'activity', amount: 2000, ease: 3 },
    { type: 'activity', amount: 0, ease: 4 },
    { type: 'hotel', amount: 24000, ease: null },
  ];
  // 2 members: total 30000 → 15000 pp → 5000 pp per activity
  const r = worthinessScore(items, 2, DEFAULT_SCORE_CONFIG);
  const by = Object.fromEntries(r.components.map((c) => [c.key, c]));
  assert.equal(r.inputs.activityCount, 3);
  assert.equal(r.inputs.costPerActivity, 5000);
  assert.equal(by.activities.subscore, 3 / 6);
  assert.equal(by.ease.subscore, (4 - 1) / 4);
  assert.ok(Math.abs(by.cost.subscore - (1 - 5000 / 15000)) < 1e-9);
  // no thumbs-up votes -> interest excluded; remaining default weights 35/25/20 renormalised
  assert.equal(by.interest.hasData, false);
  const expected = (100 * (35 * 0.5 + 25 * 0.75 + 20 * (2 / 3))) / 80;
  assert.equal(r.score, Math.round(expected));
  assert.ok(Math.abs(r.components.reduce((s, c) => s + c.points, 0) - expected) < 1e-9);
});

test('worthiness score excludes components without data and redistributes weight', () => {
  const r = worthinessScore([{ type: 'hotel', amount: 10000 }], 2, DEFAULT_SCORE_CONFIG);
  const by = Object.fromEntries(r.components.map((c) => [c.key, c]));
  assert.equal(by.ease.hasData, false);
  assert.equal(by.cost.hasData, false);
  assert.equal(by.activities.effectiveWeight, 1);
  assert.equal(r.score, 0);
  assert.equal(scoreBand(r.score), 'Needs work');
});

test('worthiness score is null when all weights with data are zero', () => {
  const r = worthinessScore([], 1, { weights: { activities: 0, ease: 50, cost: 50 } });
  assert.equal(r.score, null);
});

test('normalizeScoreConfig clamps junk input', () => {
  const c = normalizeScoreConfig({ weights: { activities: 500, ease: -3, cost: 'x' }, targetActivities: 0, maxCostPerActivity: 1 });
  assert.deepEqual(c, { weights: { activities: 100, ease: 0, cost: 20, interest: 20 }, targetActivities: 1, maxCostPerActivity: 100 });
});

test('group interest = average share of members liking each activity', () => {
  const items = [
    { type: 'activity', amount: 0, votes: ['a', 'b'] },
    { type: 'activity', amount: 0, votes: [] },
    { type: 'hotel', amount: 0, votes: ['a', 'b', 'c', 'd'] }, // non-activities don't count
  ];
  const r = worthinessScore(items, 4, { weights: { activities: 0, ease: 0, cost: 0, interest: 100 } });
  assert.equal(r.components.find((c) => c.key === 'interest').subscore, (0.5 + 0) / 2);
  assert.equal(r.score, 25);
});

test('userShareTotal and presentOn', () => {
  const items = [
    { amount: 900, payerId: 'a', split: { mode: 'equal', participants: ['a', 'b', 'c'] } },
    { amount: 500, payerId: 'b', split: { mode: 'custom', amounts: { a: 500 } } },
  ];
  assert.equal(userShareTotal(items, 'a'), 800);
  assert.equal(userShareTotal(items, 'c'), 300);
  assert.equal(presentOn(undefined, '2027-05-02'), true);
  assert.equal(presentOn({ status: 'out' }, ''), false);
  assert.equal(presentOn({ status: 'going', arrive: '2027-05-02', depart: '2027-05-04' }, '2027-05-01'), false);
  assert.equal(presentOn({ status: 'maybe', arrive: '2027-05-02', depart: '2027-05-04' }, '2027-05-04'), true);
});

const exportTrip = {
  id: 't1', name: 'Lisbon; with, friends', destination: 'Lisbon', startDate: '2027-05-01', endDate: '2027-05-03', currency: 'EUR',
  users: { a: { name: 'Alice' }, b: { name: '=HYPERLINK("x")' } },
  balances: { a: 500, b: -500 }, settlements: [{ from: 'b', to: 'a', amount: 500 }],
  items: [
    { id: 'i1', type: 'food', title: 'Dinner, "the good one"', date: '2027-05-02', time: '23:30', status: 'booked', amount: 1000, payerId: 'a',
      split: { mode: 'equal', participants: ['a', 'b'] }, location: 'Bairro Alto', notes: 'line1\nline2', bookingRef: 'X1', link: 'https://example.com/r' },
    { id: 'i2', type: 'activity', title: 'Tram 28 ' + 'é'.repeat(80), date: '2027-05-03', time: '', status: 'idea', amount: 0, split: { mode: 'equal', participants: [] }, link: 'javascript:alert(1)' },
    { id: 'i3', type: 'hotel', title: 'Undated', date: '', time: '', status: 'tobook', amount: 0, split: { mode: 'equal', participants: [] } },
  ],
};

test('ICS export: escaping, timed vs all-day, folding, no unsafe URLs', () => {
  const ics = buildIcs(exportTrip, new Date('2027-01-01T00:00:00Z'));
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n') && ics.endsWith('END:VCALENDAR\r\n'));
  assert.ok(ics.includes('X-WR-CALNAME:Lisbon\\; with\\, friends'));
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20270501\r\nDTEND;VALUE=DATE:20270504'), 'trip span, end exclusive');
  assert.ok(ics.includes('DTSTART:20270502T233000\r\nDTEND:20270503T003000'), '+1h crosses midnight');
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20270503\r\nDTEND;VALUE=DATE:20270504'));
  const unfolded = ics.replace(/\r\n /g, '');
  assert.match(unfolded, /DESCRIPTION:Booked\\nPrice: .*\\nBooking ref: X1\\nline1\\nline2/);
  assert.ok(unfolded.includes('é'.repeat(80)), 'folding preserves multi-byte text');
  assert.ok(!ics.includes('Undated'), 'undated items are skipped');
  assert.ok(!ics.includes('javascript:'), 'only http(s) links exported');
  const enc = new TextEncoder();
  for (const line of ics.split('\r\n')) assert.ok(enc.encode(line).length <= 75, `line too long: ${line}`);
});

test('CSV export: quoting, formula-injection guard, balances', () => {
  assert.equal(csvCell('a"b'), '"a""b"');
  assert.equal(csvCell('=1+1'), `"'=1+1"`);
  assert.equal(csvCell('-5'), `"'-5"`);
  const csv = buildCsv(exportTrip);
  assert.ok(csv.startsWith('﻿"Date"'));
  assert.ok(csv.includes('"Dinner, ""the good one"""'));
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`), 'names starting with = are neutralised');
  assert.ok(csv.includes('"Alice","5.00","gets back"'));
  assert.ok(csv.includes('"5.00","5.00"'), 'per-person shares');
});

test('exchange rates: parsing, exact conversion, proportional allocation', async () => {
  const { parseRate, formatRate, convertCents, allocate } = await import('../public/lib/calc.js');
  assert.equal(parseRate('0.0062'), 6200);
  assert.equal(parseRate('1,08'), 1080000);
  assert.equal(parseRate('1.1234567'), null, 'max 6 decimals');
  for (const bad of ['0', '-1', 'abc', '', null]) assert.equal(parseRate(bad), null, String(bad));
  assert.equal(formatRate(6200), '0.0062');
  assert.equal(formatRate(1000000), '1');
  assert.equal(convertCents(1200000, 6200), 7440); // ¥12,000 at 0.0062 = €74.40
  assert.equal(convertCents(99_999_999_99, 999_999_999), 9_999_999_989_000, 'BigInt keeps huge products exact');
  assert.deepEqual(allocate(7440, { a: 800000, b: 400000 }), { a: 4960, b: 2480 });
  assert.deepEqual(allocate(100, { a: 1, b: 1, c: 1 }), { a: 34, b: 33, c: 33 });
  assert.deepEqual(allocate(5, { a: 0 }), {});
  for (let i = 0; i < 300; i++) {
    const total = Math.floor(Math.random() * 1e7);
    const w = { a: Math.floor(Math.random() * 1e9), b: Math.floor(Math.random() * 1e3) + 1, c: Math.floor(Math.random() * 1e6) };
    assert.equal(Object.values(allocate(total, w)).reduce((x, y) => x + y, 0), total);
  }
});

test('CSV/ICS keep the original currency for foreign items', () => {
  const trip = { ...exportTrip, items: [{ ...exportTrip.items[0], currency: 'USD', originalAmount: 1100, amount: 1000 }] };
  const csv = buildCsv(trip);
  assert.ok(csv.includes('"Original price","Original currency"'));
  assert.ok(csv.includes('"10.00","11.00","USD"'));
  assert.match(buildIcs(trip).replace(/\r\n /g, ''), /Price: .*11\.00.*≈/);
});

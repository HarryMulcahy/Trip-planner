// Shared pure logic for Wander: money parsing, cost splitting, balances,
// settle-up and the experimental trip worthiness score.
// Imported by BOTH the Node server and the browser, so it must stay
// dependency-free and DOM-free. All money is integer cents.

export const ITEM_TYPES = {
  activity: { label: 'Activity' },
  hotel: { label: 'Stay' },
  transport: { label: 'Transport' },
  food: { label: 'Food' },
};

export const ITEM_STATUSES = {
  idea: { label: 'Idea' },
  tobook: { label: 'To book' },
  booked: { label: 'Booked' },
};

export const RSVP_STATUSES = {
  going: { label: 'Going' },
  maybe: { label: 'Maybe' },
  out: { label: 'Can’t make it' },
};

export const CURRENCIES = [
  'EUR', 'GBP', 'USD', 'AUD', 'CAD', 'NZD', 'CHF', 'SEK', 'NOK', 'DKK', 'ISK', 'PLN', 'CZK', 'HUF', 'TRY',
  'JPY', 'KRW', 'CNY', 'HKD', 'SGD', 'THB', 'INR', 'AED', 'ZAR', 'MXN', 'BRL',
];

// ---------------------------------------------------------------------------
// Multi-currency. Rates are stored as integer micro-units: 1 unit of the
// foreign currency = rateMicro / 1e6 units of the trip's main currency.
// BigInt keeps cents × micro-rate exact (it can exceed 2^53).
// ---------------------------------------------------------------------------
export const RATE_SCALE = 1_000_000;

export function parseRate(input) {
  if (input == null) return null;
  let s = String(input).trim();
  if (s.includes(',') && !s.includes('.')) s = s.replace(',', '.');
  if (!/^\d{1,7}(\.\d{1,6})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const micro = Number(whole) * RATE_SCALE + Number((frac + '000000').slice(0, 6));
  return micro > 0 ? micro : null;
}

export function formatRate(micro) {
  return (micro / RATE_SCALE).toFixed(6).replace(/\.?0+$/, '');
}

export function convertCents(cents, rateMicro) {
  return Number((BigInt(cents) * BigInt(rateMicro) + BigInt(RATE_SCALE / 2)) / BigInt(RATE_SCALE));
}

/**
 * Split `total` cents in proportion to `weights` ({ id: number }) using the
 * largest-remainder method, so the parts always sum exactly to `total`.
 */
export function allocate(total, weights) {
  const entries = Object.entries(weights).filter(([, w]) => w > 0);
  const sum = entries.reduce((s, [, w]) => s + BigInt(w), 0n);
  if (!sum) return {};
  const T = BigInt(total);
  const parts = entries.map(([id, w], i) => {
    const num = T * BigInt(w);
    return { id, i, base: num / sum, rem: num % sum };
  });
  let left = Number(T - parts.reduce((s, p) => s + p.base, 0n));
  [...parts].sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.i - b.i))
    .forEach((p) => { if (left > 0) { p.base += 1n; left -= 1; } });
  return Object.fromEntries(parts.map((p) => [p.id, Number(p.base)]));
}

export const MAX_AMOUNT_CENTS = 100_000_000_00; // 100M major units — sanity cap

/**
 * Parse a user-entered money string into integer cents without float error.
 * Accepts "12", "12.5", "12.50", "1,234.50" and the European "12,50".
 * Returns null when the input is not a valid non-negative amount.
 */
export function parseMoney(input) {
  if (input == null) return null;
  if (typeof input === 'number') input = String(input);
  let s = String(input).trim();
  if (s === '') return 0;
  if (s.includes(',') && !s.includes('.')) s = s.replace(',', '.');
  else s = s.replace(/,/g, '');
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const cents = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
  return cents > MAX_AMOUNT_CENTS ? null : cents;
}

export function centsToInput(cents) {
  return (cents / 100).toFixed(2);
}

export function formatMoney(cents, currency = 'EUR') {
  const v = (cents || 0) / 100;
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(v);
  } catch {
    return `${v.toFixed(2)} ${currency}`;
  }
}

/**
 * Who owes what for a single itinerary item: { userId: cents }.
 * - equal:  amount split across participants; leftover cents go one each to
 *           the first participants so shares always sum exactly to the amount.
 * - custom: explicit per-person cents (server validates they sum to amount).
 */
export function itemShares(item) {
  const shares = {};
  const amount = item.amount || 0;
  if (!amount) return shares;
  const split = item.split || {};
  if (split.mode === 'custom') {
    for (const [uid, c] of Object.entries(split.amounts || {})) if (c > 0) shares[uid] = c;
    return shares;
  }
  const people = split.participants || [];
  if (!people.length) return shares;
  const base = Math.floor(amount / people.length);
  let rem = amount - base * people.length;
  for (const uid of people) {
    shares[uid] = (shares[uid] || 0) + base + (rem > 0 ? 1 : 0);
    if (rem > 0) rem--;
  }
  return shares;
}

/**
 * Net balance per person in cents. Positive = the group owes them,
 * negative = they owe the group. Always sums to zero.
 * payments: [{ from, to, amount }] — money handed over to settle up.
 */
export function computeBalances(items, payments = [], userIds = []) {
  const bal = {};
  for (const u of userIds) bal[u] = 0;
  const add = (u, c) => { bal[u] = (bal[u] || 0) + c; };
  for (const item of items) {
    if (!item.amount || !item.payerId) continue;
    const shares = itemShares(item);
    if (!Object.keys(shares).length) continue;
    add(item.payerId, item.amount);
    for (const [u, c] of Object.entries(shares)) add(u, -c);
  }
  for (const p of payments) {
    add(p.from, p.amount);
    add(p.to, -p.amount);
  }
  return bal;
}

/**
 * Greedy debt simplification: repeatedly match the biggest debtor with the
 * biggest creditor. Produces at most n-1 transfers. Deterministic ordering
 * (amount desc, then id) so every member sees the same suggestions.
 */
export function settleUp(balances) {
  const byAmount = (a, b) => b.c - a.c || (a.u < b.u ? -1 : a.u > b.u ? 1 : 0);
  const creditors = [];
  const debtors = [];
  for (const [u, c] of Object.entries(balances)) {
    if (c > 0) creditors.push({ u, c });
    else if (c < 0) debtors.push({ u, c: -c });
  }
  creditors.sort(byAmount);
  debtors.sort(byAmount);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const amount = Math.min(debtors[i].c, creditors[j].c);
    out.push({ from: debtors[i].u, to: creditors[j].u, amount });
    debtors[i].c -= amount;
    creditors[j].c -= amount;
    if (!debtors[i].c) i++;
    if (!creditors[j].c) j++;
  }
  return out;
}

export function tripTotals(items, memberCount) {
  const byType = Object.fromEntries(Object.keys(ITEM_TYPES).map((k) => [k, 0]));
  let total = 0;
  for (const it of items) {
    total += it.amount || 0;
    if (it.type in byType) byType[it.type] += it.amount || 0;
  }
  return { total, byType, perPerson: Math.round(total / Math.max(1, memberCount)) };
}

// ---------------------------------------------------------------------------
// Experimental trip worthiness score (0–100)
// ---------------------------------------------------------------------------

export const DEFAULT_SCORE_CONFIG = Object.freeze({
  weights: Object.freeze({ activities: 35, ease: 25, cost: 20, interest: 20 }),
  targetActivities: 6, // this many activities = full marks for "things to do"
  maxCostPerActivity: 15000, // cents per person per activity that scores 0 for value
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const intOr = (v, d) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : d);

export function normalizeScoreConfig(cfg = {}) {
  const d = DEFAULT_SCORE_CONFIG;
  const w = cfg.weights || {};
  return {
    weights: {
      activities: clamp(intOr(w.activities, d.weights.activities), 0, 100),
      ease: clamp(intOr(w.ease, d.weights.ease), 0, 100),
      cost: clamp(intOr(w.cost, d.weights.cost), 0, 100),
      interest: clamp(intOr(w.interest, d.weights.interest), 0, 100),
    },
    targetActivities: clamp(intOr(cfg.targetActivities, d.targetActivities), 1, 100),
    maxCostPerActivity: clamp(intOr(cfg.maxCostPerActivity, d.maxCostPerActivity), 100, MAX_AMOUNT_CENTS),
  };
}

export const SCORE_FORMULA =
  'score = 100 × Σ(weightᵢ × subscoreᵢ) ÷ Σ(weightᵢ)   — summed over components that have data\n' +
  '  activities = min(1, activityCount ÷ targetActivities)\n' +
  '  ease       = (avgEase − 1) ÷ 4            (ease ratings are 1–5, any item type)\n' +
  '  cost       = max(0, 1 − costPerActivity ÷ maxCostPerActivity)\n' +
  '  interest   = average over activities of min(1, likes ÷ members)   (needs at least one like)\n' +
  '  costPerActivity = (total trip cost ÷ members) ÷ activityCount';

/**
 * Returns { score, components[], config, inputs } with a full breakdown so the
 * formula can be inspected and tuned. Components without data (no ease
 * ratings yet; no activities to divide cost by) are excluded and their weight
 * is redistributed — "no data" is not treated as "bad".
 */
export function worthinessScore(items, memberCount, cfg, currency = 'EUR') {
  const c = normalizeScoreConfig(cfg);
  const activityCount = items.filter((i) => i.type === 'activity').length;
  const rated = items.filter((i) => Number.isInteger(i.ease));
  const avgEase = rated.length ? rated.reduce((s, i) => s + i.ease, 0) / rated.length : null;
  const { total, perPerson } = tripTotals(items, memberCount);
  const costPerActivity = activityCount ? Math.round(perPerson / activityCount) : null;
  const acts = items.filter((i) => i.type === 'activity');
  const totalVotes = acts.reduce((s, i) => s + (i.votes?.length || 0), 0);
  const people = Math.max(1, memberCount);
  const liked = acts.filter((i) => i.votes?.length).length;
  const interest = totalVotes
    ? acts.reduce((s, i) => s + Math.min(1, (i.votes?.length || 0) / people), 0) / acts.length
    : null;

  const components = [
    {
      key: 'activities',
      label: 'Things to do',
      measured: `${activityCount} ${activityCount === 1 ? 'activity' : 'activities'} (target ${c.targetActivities})`,
      subscore: Math.min(1, activityCount / c.targetActivities),
    },
    {
      key: 'ease',
      label: 'Ease of access',
      measured: avgEase == null
        ? 'No items rated yet'
        : `avg ${avgEase.toFixed(1)} / 5 over ${rated.length} rated ${rated.length === 1 ? 'item' : 'items'}`,
      subscore: avgEase == null ? null : (avgEase - 1) / 4,
    },
    {
      key: 'cost',
      label: 'Value for money',
      measured: costPerActivity == null
        ? 'Needs at least one activity'
        : `${formatMoney(costPerActivity, currency)} pp per activity (zero at ${formatMoney(c.maxCostPerActivity, currency)})`,
      subscore: costPerActivity == null ? null : Math.max(0, 1 - costPerActivity / c.maxCostPerActivity),
    },
    {
      key: 'interest',
      label: 'Group interest',
      measured: interest == null
        ? 'No likes on activities yet'
        : `${liked} of ${acts.length} activities liked · avg ${Math.round(interest * 100)}% of the group`,
      subscore: interest,
    },
  ];

  const weightWithData = components.reduce((s, k) => s + (k.subscore == null ? 0 : c.weights[k.key]), 0);
  let raw = 0;
  for (const k of components) {
    k.weight = c.weights[k.key];
    k.hasData = k.subscore != null;
    k.effectiveWeight = k.hasData && weightWithData ? k.weight / weightWithData : 0;
    k.points = k.hasData ? 100 * k.subscore * k.effectiveWeight : 0;
    raw += k.points;
  }
  return {
    score: weightWithData ? Math.round(raw) : null,
    components,
    config: c,
    inputs: { activityCount, ratedCount: rated.length, avgEase, total, perPerson, costPerActivity },
  };
}

/** Sum of one person's shares across all items (what the trip costs them). */
export function userShareTotal(items, userId) {
  let sum = 0;
  for (const it of items) sum += itemShares(it)[userId] || 0;
  return sum;
}

/** Does an RSVP mean this person is around on `date` (YYYY-MM-DD)? */
export function presentOn(rsvp, date) {
  if (rsvp?.status === 'out') return false;
  if (!date) return true;
  if (rsvp?.arrive && date < rsvp.arrive) return false;
  if (rsvp?.depart && date > rsvp.depart) return false;
  return true;
}

export function scoreBand(score) {
  if (score == null) return 'Not enough data';
  if (score >= 70) return 'Worth it';
  if (score >= 40) return 'Promising';
  return 'Needs work';
}

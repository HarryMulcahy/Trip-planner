// Pure export builders (no DOM): iCalendar (.ics) and CSV for a trip.
// Shared by the browser (download buttons) and the tests.

import { ITEM_TYPES, ITEM_STATUSES, itemShares, formatMoney } from './calc.js';

// ---------- iCalendar (RFC 5545) ----------

const icsEscape = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

// Fold lines at 75 octets (UTF-8 aware) with CRLF + space continuation.
function fold(line) {
  const enc = new TextEncoder();
  const out = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    if (bytes + b > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join('\r\n ');
}

const compactDate = (d) => d.replace(/-/g, '');
function nextDay(d) {
  const [y, m, day] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, day + 1)).toISOString().slice(0, 10);
}
function addHour(date, time) {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d, hh + 1, mm));
  const iso = t.toISOString(); // YYYY-MM-DDTHH:MM
  return `${compactDate(iso.slice(0, 10))}T${iso.slice(11, 13)}${iso.slice(14, 16)}00`;
}

export function buildIcs(trip, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Wander//Trip Planner//EN', 'CALSCALE:GREGORIAN', `X-WR-CALNAME:${icsEscape(trip.name)}`];
  const event = (uid, props) => {
    lines.push('BEGIN:VEVENT', `UID:${uid}@wander`, `DTSTAMP:${stamp}`, ...props, 'END:VEVENT');
  };
  if (trip.startDate) {
    event(`trip-${trip.id}`, [
      `DTSTART;VALUE=DATE:${compactDate(trip.startDate)}`,
      `DTEND;VALUE=DATE:${compactDate(nextDay(trip.endDate || trip.startDate))}`,
      `SUMMARY:${icsEscape(trip.name)}`,
      trip.destination && `LOCATION:${icsEscape(trip.destination)}`,
    ].filter(Boolean));
  }
  for (const it of trip.items) {
    if (!it.date) continue;
    const when = it.time
      ? [`DTSTART:${compactDate(it.date)}T${it.time.replace(':', '')}00`, `DTEND:${addHour(it.date, it.time)}`]
      : [`DTSTART;VALUE=DATE:${compactDate(it.date)}`, `DTEND;VALUE=DATE:${compactDate(nextDay(it.date))}`];
    const desc = [
      `${ITEM_STATUSES[it.status]?.label || ''}`,
      it.amount ? `Price: ${it.currency && it.currency !== trip.currency ? `${formatMoney(it.originalAmount, it.currency)} (≈ ${formatMoney(it.amount, trip.currency)})` : formatMoney(it.amount, trip.currency)}` : '',
      it.bookingRef ? `Booking ref: ${it.bookingRef}` : '',
      it.notes || '',
    ].filter(Boolean).join('\n');
    event(`item-${it.id}`, [
      ...when,
      `SUMMARY:${icsEscape(it.title)}`,
      it.location && `LOCATION:${icsEscape(it.location)}`,
      desc && `DESCRIPTION:${icsEscape(desc)}`,
      /^https?:\/\//i.test(it.link || '') && `URL:${it.link}`,
    ].filter(Boolean));
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

// ---------- CSV ----------

// Quote every cell; neutralise spreadsheet formula injection (=, +, -, @, tab, CR).
export function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export function buildCsv(trip) {
  const users = trip.users || {};
  const name = (id) => users[id]?.name || '';
  const people = Object.keys(users);
  const money = (c) => (c / 100).toFixed(2);
  const rows = [[
    'Date', 'Time', 'Type', 'Title', 'Status', 'Location', `Price (${trip.currency})`, 'Original price', 'Original currency', 'Paid by',
    ...people.map((id) => `Share: ${name(id)}`), 'Booking ref', 'Link', 'Notes',
  ]];
  const sorted = [...trip.items].sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999') || (a.time || '').localeCompare(b.time || ''));
  for (const it of sorted) {
    const shares = itemShares(it);
    rows.push([
      it.date, it.time, ITEM_TYPES[it.type]?.label, it.title, ITEM_STATUSES[it.status]?.label, it.location,
      money(it.amount || 0),
      it.currency && it.currency !== trip.currency ? money(it.originalAmount || 0) : '',
      it.currency && it.currency !== trip.currency ? it.currency : '',
      name(it.payerId),
      ...people.map((id) => (shares[id] ? money(shares[id]) : '')), it.bookingRef, it.link, it.notes,
    ]);
  }
  rows.push([]);
  rows.push(['Balances', `Net (${trip.currency})`, 'Meaning']);
  for (const id of people) {
    const b = trip.balances?.[id] || 0;
    rows.push([name(id), money(b), b > 0 ? 'gets back' : b < 0 ? 'owes' : 'square']);
  }
  if (trip.settlements?.length) {
    rows.push([]);
    rows.push(['Settle up: from', 'to', `Amount (${trip.currency})`]);
    for (const s of trip.settlements) rows.push([name(s.from), name(s.to), money(s.amount)]);
  }
  // BOM so Excel opens UTF-8 (accents, emoji) correctly
  return '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

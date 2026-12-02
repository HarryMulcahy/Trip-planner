const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { db, q } = require('./db');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const WORTHINESS = {
  maxActivities: 12,
  baseAccess: 3,
  costPerActivityRef: 150,
  weights: { quantity: 0.45, access: 0.35, value: 0.2 },
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString('hex');
}

function publicUser(u) {
  return { id: u.id, username: u.username };
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1e6) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function authUser(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return null;
  const row = q.getSessionUser.get(token);
  return row || null;
}

function requireUser(req, res) {
  const user = authUser(req);
  if (!user) {
    sendJson(res, 401, { error: 'Not authenticated' });
    return null;
  }
  return user;
}

function requireTripAccess(req, res, user, tripId) {
  const trip = q.getTrip.get(tripId);
  if (!trip) {
    sendJson(res, 404, { error: 'Trip not found' });
    return null;
  }
  const member = q.getMember.get(tripId, user.id);
  if (!member) {
    sendJson(res, 403, { error: 'Not a member of this trip' });
    return null;
  }
  return trip;
}

function computeBalances(tripId) {
  const members = q.listMembers.all(tripId);
  const items = q.listItems.all(tripId);
  const splits = q.listSplits.all();
  const splitMap = new Map();
  for (const s of splits) {
    if (!splitMap.has(s.item_id)) splitMap.set(s.item_id, new Set());
    splitMap.get(s.item_id).add(s.user_id);
  }
  const net = new Map(members.map((m) => [m.id, 0]));
  const perItem = [];
  for (const item of items) {
    const participants = splitMap.get(item.id);
    const share = participants && participants.size > 0 ? item.price / participants.size : 0;
    if (net.has(item.paid_by)) net.set(item.paid_by, net.get(item.paid_by) + item.price);
    if (participants) {
      for (const uid of participants) {
        if (net.has(uid)) net.set(uid, net.get(uid) - share);
      }
    }
    perItem.push({
      item_id: item.id,
      title: item.title,
      price: item.price,
      paid_by: item.paid_by_username,
      split_count: participants ? participants.size : 0,
      share_each: Math.round(share * 100) / 100,
    });
  }
  const balances = members.map((m) => ({
    user_id: m.id,
    username: m.username,
    net: Math.round((net.get(m.id) || 0) * 100) / 100,
  }));
  const settlements = simplifyDebts(balances);
  return { balances, settlements, perItem };
}

function simplifyDebts(balances) {
  const debtors = balances.filter((b) => b.net < -0.005).map((b) => ({ ...b, amt: -b.net }));
  const creditors = balances.filter((b) => b.net > 0.005).map((b) => ({ ...b, amt: b.net }));
  const out = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const amount = Math.min(debtors[i].amt, creditors[j].amt);
    out.push({
      from: debtors[i].username,
      to: creditors[j].username,
      amount: Math.round(amount * 100) / 100,
    });
    debtors[i].amt -= amount;
    creditors[j].amt -= amount;
    if (debtors[i].amt < 0.005) i++;
    if (creditors[j].amt < 0.005) j++;
  }
  return out;
}

function computeWorthiness(tripId) {
  const members = q.listMembers.all(tripId);
  const items = q.listItems.all(tripId);
  const activities = items.filter((i) => i.type === 'activity');
  const totalCost = items.reduce((sum, i) => sum + i.price, 0);
  const memberCount = Math.max(members.length, 1);
  const costPerPerson = totalCost / memberCount;
  const activityCount = activities.length;
  const costPerActivity = activityCount > 0 ? totalCost / activityCount : null;
  const accessRatings = items.filter((i) => i.access_rating >= 1 && i.access_rating <= 5);
  const accessScore =
    accessRatings.length > 0
      ? accessRatings.reduce((s, i) => s + i.access_rating, 0) / accessRatings.length
      : WORTHINESS.baseAccess;
  const quantityScore = Math.min(activityCount / WORTHINESS.maxActivities, 1);
  const accessNorm = accessScore / 5;
  const valueScore =
    costPerActivity === null ? 0.5 : Math.max(0, 1 - costPerActivity / (WORTHINESS.costPerActivityRef * 2));
  const w = WORTHINESS.weights;
  const raw = w.quantity * quantityScore + w.access * accessNorm + w.value * valueScore;
  const score = Math.round(Math.max(0, Math.min(1, raw)) * 100);
  return {
    score,
    breakdown: {
      activity_count: activityCount,
      item_count: items.length,
      member_count: memberCount,
      total_cost: Math.round(totalCost * 100) / 100,
      cost_per_person: Math.round(costPerPerson * 100) / 100,
      cost_per_activity: costPerActivity === null ? null : Math.round(costPerActivity * 100) / 100,
      access_score: Math.round(accessScore * 100) / 100,
      quantity_score: Math.round(quantityScore * 100) / 100,
      access_norm: Math.round(accessNorm * 100) / 100,
      value_score: Math.round(valueScore * 100) / 100,
    },
    weights: w,
    note: 'Experimental formula: weighted blend of activity quantity, ease of access, and cost efficiency. Tune WORTHINESS in server.js.',
  };
}

function validateTripInput(body) {
  if (!body.name || typeof body.name !== 'string' || !body.name.trim()) {
    return 'Trip name is required';
  }
  return null;
}

function validateItemInput(body, members) {
  if (!body.title || typeof body.title !== 'string' || !body.title.trim()) return 'Title is required';
  const allowedTypes = ['activity', 'hotel', 'transport', 'food', 'other'];
  if (body.type && !allowedTypes.includes(body.type)) return 'Invalid type';
  const price = Number(body.price || 0);
  if (Number.isNaN(price) || price < 0) return 'Price must be a non-negative number';
  const rating = Number(body.access_rating || 3);
  if (rating < 1 || rating > 5) return 'Access rating must be 1-5';
  const memberIds = new Set(members.map((m) => m.id));
  if (body.paid_by && !memberIds.has(Number(body.paid_by))) return 'Payer must be a trip member';
  if (body.split && (!Array.isArray(body.split) || body.split.some((id) => !memberIds.has(Number(id))))) {
    return 'Split list must contain only trip members';
  }
  return null;
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean);
  const method = req.method;
  const body = method === 'POST' || method === 'PUT' || method === 'PATCH' ? await readBody(req) : {};

  if (parts[0] !== 'api') return false;

  if (parts[1] === 'register' && method === 'POST') {
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (username.length < 3 || username.length > 24) return void sendJson(res, 400, { error: 'Username must be 3-24 characters' });
    if (!/^[a-zA-Z0-9_]+$/.test(username)) return void sendJson(res, 400, { error: 'Username may only contain letters, numbers, underscores' });
    if (password.length < 4) return void sendJson(res, 400, { error: 'Password must be at least 4 characters' });
    if (q.getUserByName.get(username)) return void sendJson(res, 409, { error: 'Username already taken' });
    const salt = crypto.randomBytes(16).toString('hex');
    const info = q.createUser.run(username, salt, hashPassword(password, salt));
    const token = crypto.randomBytes(24).toString('hex');
    q.createSession.run(token, info.lastInsertRowid);
    return void sendJson(res, 201, { token, user: { id: Number(info.lastInsertRowid), username } });
  }

  if (parts[1] === 'login' && method === 'POST') {
    const user = q.getUserByName.get(String(body.username || '').trim());
    if (!user || user.hash !== hashPassword(String(body.password || ''), user.salt)) {
      return void sendJson(res, 401, { error: 'Invalid username or password' });
    }
    const token = crypto.randomBytes(24).toString('hex');
    q.createSession.run(token, user.id);
    return void sendJson(res, 200, { token, user: publicUser(user) });
  }

  if (parts[1] === 'logout' && method === 'POST') {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (token) q.deleteSession.run(token);
    return void sendJson(res, 200, { ok: true });
  }

  const user = requireUser(req, res);
  if (!user) return true;

  if (parts[1] === 'me' && method === 'GET') {
    return void sendJson(res, 200, { user: publicUser(user) });
  }

  if (parts[1] === 'users' && method === 'GET') {
    const rows = db.prepare("SELECT id, username FROM users WHERE username LIKE ? ORDER BY username LIMIT 20").all(`%${String(url.searchParams.get('q') || '')}%`);
    return void sendJson(res, 200, { users: rows.map(publicUser) });
  }

  if (parts[1] === 'trips' && !parts[2] && method === 'GET') {
    return void sendJson(res, 200, { trips: q.listTripsForUser.all(user.id) });
  }

  if (parts[1] === 'trips' && !parts[2] && method === 'POST') {
    const err = validateTripInput(body);
    if (err) return void sendJson(res, 400, { error: err });
    const info = q.createTrip.run(
      String(body.name).trim(),
      String(body.destination || '').trim(),
      String(body.start_date || ''),
      String(body.end_date || ''),
      String(body.description || '').trim(),
      user.id
    );
    const tripId = Number(info.lastInsertRowid);
    q.addMember.run(tripId, user.id, 'owner');
    return void sendJson(res, 201, { trip: q.getTrip.get(tripId) });
  }

  if (parts[1] === 'trips' && parts[2]) {
    const tripId = Number(parts[2]);
    if (!Number.isInteger(tripId)) return void sendJson(res, 400, { error: 'Invalid trip id' });
    const trip = requireTripAccess(req, res, user, tripId);
    if (!trip) return true;

    if (parts.length === 3 && method === 'GET') {
      return void sendJson(res, 200, {
        trip,
        members: q.listMembers.all(tripId),
      });
    }

    if (parts[3] === 'members' && method === 'POST') {
      const target = q.getUserByName.get(String(body.username || '').trim());
      if (!target) return void sendJson(res, 404, { error: 'User not found' });
      q.addMember.run(tripId, target.id, 'member');
      return void sendJson(res, 201, { members: q.listMembers.all(tripId) });
    }

    if (parts[3] === 'members' && parts[4] && method === 'DELETE') {
      const target = q.getUserByName.get(decodeURIComponent(parts[4]));
      if (!target) return void sendJson(res, 404, { error: 'User not found' });
      q.removeMember.run(tripId, target.id);
      return void sendJson(res, 200, { members: q.listMembers.all(tripId) });
    }

    if (parts[3] === 'chat' && method === 'GET') {
      return void sendJson(res, 200, { messages: q.listMessages.all(tripId) });
    }

    if (parts[3] === 'chat' && method === 'POST') {
      const text = String(body.text || '').trim();
      if (!text) return void sendJson(res, 400, { error: 'Message cannot be empty' });
      const info = q.addMessage.run(tripId, user.id, text.slice(0, 2000));
      const msg = db.prepare('SELECT c.id, c.text, c.created_at, u.id AS user_id, u.username FROM chat_messages c JOIN users u ON u.id = c.user_id WHERE c.id = ?').get(info.lastInsertRowid);
      return void sendJson(res, 201, { message: msg });
    }

    if (parts[3] === 'itinerary' && method === 'GET') {
      const items = q.listItems.all(tripId);
      const splits = q.listSplits.all().filter((s) => items.some((i) => i.id === s.item_id));
      const splitMap = {};
      for (const s of splits) {
        if (!splitMap[s.item_id]) splitMap[s.item_id] = [];
        splitMap[s.item_id].push({ user_id: s.user_id, username: s.username });
      }
      return void sendJson(res, 200, { items: items.map((i) => ({ ...i, split: splitMap[i.id] || [] })) });
    }

    if (parts[3] === 'itinerary' && method === 'POST') {
      const members = q.listMembers.all(tripId);
      const err = validateItemInput(body, members);
      if (err) return void sendJson(res, 400, { error: err });
      const paidBy = Number(body.paid_by) || user.id;
      const info = q.addItem.run(
        tripId,
        String(body.type || 'activity'),
        String(body.title).trim(),
        String(body.date || ''),
        String(body.time || ''),
        Number(body.price || 0),
        String(body.currency || 'USD').toUpperCase().slice(0, 3),
        Math.round(Number(body.access_rating || 3)),
        paidBy,
        String(body.notes || '').trim()
      );
      const itemId = Number(info.lastInsertRowid);
      const split = Array.isArray(body.split) && body.split.length > 0 ? body.split.map(Number) : members.map((m) => m.id);
      for (const uid of split) q.addSplit.run(itemId, uid);
      return void sendJson(res, 201, { item: q.getItem.get(itemId) });
    }

    if (parts[3] === 'itinerary' && parts[4] && method === 'DELETE') {
      const itemId = Number(parts[4]);
      const item = q.getItem.get(itemId);
      if (!item || item.trip_id !== tripId) return void sendJson(res, 404, { error: 'Item not found' });
      q.deleteItem.run(itemId);
      return void sendJson(res, 200, { ok: true });
    }

    if (parts[3] === 'expenses' && method === 'GET') {
      return void sendJson(res, 200, computeBalances(tripId));
    }

    if (parts[3] === 'worthiness' && method === 'GET') {
      return void sendJson(res, 200, computeWorthiness(tripId));
    }
  }

  sendJson(res, 404, { error: 'Not found' });
  return true;
}

function serveStatic(req, res, url) {
  let filePath = path.join(PUBLIC_DIR, decodeURIComponent(url.pathname));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  if (url.pathname === '/' || !path.extname(filePath)) filePath = path.join(PUBLIC_DIR, 'index.html');
  fs.readFile(filePath, (err, data) => {
    if (err) {
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, html) => {
        if (e2) {
          res.writeHead(404);
          return res.end('Not found');
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    const handled = await handleApi(req, res, url);
    if (!handled && !res.headersSent) serveStatic(req, res, url);
  } catch (err) {
    sendJson(res, err.message === 'Invalid JSON' || err.message === 'Body too large' ? 400 : 500, { error: err.message || 'Server error' });
  }
});

server.listen(PORT, () => {
  console.log(`Trip planner running at http://localhost:${PORT}`);
});

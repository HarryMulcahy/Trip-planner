const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const dataDir = path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, 'trip-planner.db'));

db.exec(`
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  salt TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS trips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  destination TEXT NOT NULL DEFAULT '',
  start_date TEXT NOT NULL DEFAULT '',
  end_date TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS trip_members (
  trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (trip_id, user_id)
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_chat_trip ON chat_messages(trip_id, id);

CREATE TABLE IF NOT EXISTS itinerary_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'activity',
  title TEXT NOT NULL,
  date TEXT NOT NULL DEFAULT '',
  time TEXT NOT NULL DEFAULT '',
  price REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  access_rating INTEGER NOT NULL DEFAULT 3,
  paid_by INTEGER NOT NULL REFERENCES users(id),
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS item_splits (
  item_id INTEGER NOT NULL REFERENCES itinerary_items(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (item_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_items_trip ON itinerary_items(trip_id, date, id);
`);

const q = {
  createUser: db.prepare('INSERT INTO users (username, salt, hash) VALUES (?, ?, ?)'),
  getUserByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  getUserById: db.prepare('SELECT id, username, created_at FROM users WHERE id = ?'),
  createSession: db.prepare('INSERT INTO sessions (token, user_id) VALUES (?, ?)'),
  getSessionUser: db.prepare(
    'SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?'
  ),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token = ?'),
  createTrip: db.prepare(
    'INSERT INTO trips (name, destination, start_date, end_date, description, created_by) VALUES (?, ?, ?, ?, ?, ?)'
  ),
  addMember: db.prepare('INSERT OR IGNORE INTO trip_members (trip_id, user_id, role) VALUES (?, ?, ?)'),
  getTrip: db.prepare('SELECT * FROM trips WHERE id = ?'),
  getMember: db.prepare('SELECT * FROM trip_members WHERE trip_id = ? AND user_id = ?'),
  listTripsForUser: db.prepare(`
    SELECT t.*,
      (SELECT COUNT(*) FROM trip_members m2 WHERE m2.trip_id = t.id) AS member_count,
      (SELECT COUNT(*) FROM chat_messages c WHERE c.trip_id = t.id) AS message_count,
      (SELECT COALESCE(SUM(price), 0) FROM itinerary_items i WHERE i.trip_id = t.id) AS total_cost
    FROM trips t
    JOIN trip_members m ON m.trip_id = t.id
    WHERE m.user_id = ?
    ORDER BY t.created_at DESC
  `),
  listMembers: db.prepare(`
    SELECT u.id, u.username, m.role, m.joined_at
    FROM trip_members m JOIN users u ON u.id = m.user_id
    WHERE m.trip_id = ?
    ORDER BY m.joined_at
  `),
  removeMember: db.prepare('DELETE FROM trip_members WHERE trip_id = ? AND user_id = ?'),
  addMessage: db.prepare('INSERT INTO chat_messages (trip_id, user_id, text) VALUES (?, ?, ?)'),
  listMessages: db.prepare(`
    SELECT c.id, c.text, c.created_at, u.id AS user_id, u.username
    FROM chat_messages c JOIN users u ON u.id = c.user_id
    WHERE c.trip_id = ? ORDER BY c.id
  `),
  addItem: db.prepare(`
    INSERT INTO itinerary_items (trip_id, type, title, date, time, price, currency, access_rating, paid_by, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  addSplit: db.prepare('INSERT OR IGNORE INTO item_splits (item_id, user_id) VALUES (?, ?)'),
  getItem: db.prepare('SELECT * FROM itinerary_items WHERE id = ?'),
  deleteItem: db.prepare('DELETE FROM itinerary_items WHERE id = ?'),
  listItems: db.prepare(`
    SELECT i.*, u.username AS paid_by_username
    FROM itinerary_items i JOIN users u ON u.id = i.paid_by
    WHERE i.trip_id = ? ORDER BY i.date, i.time, i.id
  `),
  listSplits: db.prepare(`
    SELECT s.item_id, u.id AS user_id, u.username
    FROM item_splits s JOIN users u ON u.id = s.user_id
  `),
};

module.exports = { db, q };

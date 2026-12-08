'use strict';

const crypto = require('node:crypto');
const { Pool } = require('pg');

let pool = null;
let initPromise = null;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS roles (
    id serial PRIMARY KEY,
    name text NOT NULL,
    name_lower text NOT NULL UNIQUE,
    colors text NOT NULL,
    angle integer NOT NULL DEFAULT 100,
    is_owner boolean NOT NULL DEFAULT false,
    sort_order integer NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS users (
    id serial PRIMARY KEY,
    username text NOT NULL,
    username_lower text NOT NULL UNIQUE,
    password_hash text NOT NULL,
    email text,
    role_id integer NOT NULL REFERENCES roles(id),
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash text PRIMARY KEY,
    user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS categories (
    id text PRIMARY KEY,
    section text NOT NULL,
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    icon text NOT NULL DEFAULT 'message',
    tint text NOT NULL DEFAULT 'grey',
    sort_order integer NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS threads (
    id serial PRIMARY KEY,
    category_id text NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title text NOT NULL,
    prefix text NOT NULL DEFAULT '',
    pinned boolean NOT NULL DEFAULT false,
    locked boolean NOT NULL DEFAULT false,
    views integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS posts (
    id serial PRIMARY KEY,
    thread_id integer NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    content text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS post_likes (
    post_id integer NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (post_id, user_id)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS users_email_idx ON users (email)`,
  `CREATE INDEX IF NOT EXISTS threads_category_idx ON threads (category_id)`,
  `CREATE INDEX IF NOT EXISTS posts_thread_idx ON posts (thread_id)`,
  `CREATE INDEX IF NOT EXISTS posts_created_idx ON posts (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id)`
];

/* Ränge mit Farbverlauf – Farben werden als JSON-Array gespeichert. */
const ROLES = [
  { name: 'Projektinhaber', colors: ['#ff1f8e', '#ff8cc8', '#ffffff'], angle: 100, owner: true, sort: 1 },
  { name: 'Administrator', colors: ['#ff3b5c', '#ffa14a', '#ffd166'], angle: 100, owner: false, sort: 2 },
  { name: 'Teammitglied', colors: ['#4da3ff', '#7c5cff', '#c084fc'], angle: 100, owner: false, sort: 3 },
  { name: 'Mitglied', colors: ['#9aa4b2', '#cbd5e1', '#9aa4b2'], angle: 100, owner: false, sort: 4 }
];

/* Konto des Projektinhabers (per Umgebungsvariablen überschreibbar). */
const OWNER = {
  email: String(process.env.OWNER_EMAIL || 'tomgro10@yahoo.com').trim().toLowerCase(),
  password: process.env.OWNER_PASSWORD || 'Tg547466!!',
  username: String(process.env.OWNER_USERNAME || 'Tomgro10').trim()
};

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

async function seedOwner(active) {
  const ownerRole = (await active.query(
    'SELECT id FROM roles WHERE is_owner = true ORDER BY sort_order ASC LIMIT 1'
  )).rows[0];
  if (!ownerRole) return;

  const existing = (await active.query('SELECT id, role_id FROM users WHERE email = $1', [OWNER.email])).rows[0];
  if (existing) {
    if (Number(existing.role_id) !== Number(ownerRole.id)) {
      await active.query('UPDATE users SET role_id = $1 WHERE id = $2', [ownerRole.id, existing.id]);
    }
    return;
  }

  let username = OWNER.username;
  for (let attempt = 2; attempt <= 50; attempt++) {
    const clash = await active.query('SELECT 1 FROM users WHERE username_lower = $1', [username.toLowerCase()]);
    if (!clash.rowCount) break;
    username = `${OWNER.username} ${attempt}`;
  }

  await active.query(
    `INSERT INTO users (username, username_lower, password_hash, email, role_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [username, username.toLowerCase(), hashPassword(OWNER.password), OWNER.email, ownerRole.id]
  );
}

const CATEGORIES = [
  { id: 'news', section: 'KAVERA Roleplay', name: 'Ankündigungen', desc: 'Offizielle News und Updates der Serverleitung.', icon: 'megaphone', tint: 'red', sort: 1 },
  { id: 'rules', section: 'KAVERA Roleplay', name: 'Regelwerk', desc: 'Regeln und Richtlinien für Server und Forum.', icon: 'book', tint: 'gold', sort: 2 },
  { id: 'support', section: 'KAVERA Roleplay', name: 'Support', desc: 'Fragen, Hilfe und technische Probleme.', icon: 'lifebuoy', tint: 'blue', sort: 3 },
  { id: 'suggestions', section: 'KAVERA Roleplay', name: 'Vorschläge & Feedback', desc: 'Ideen und Verbesserungsvorschläge für den Server.', icon: 'lightbulb', tint: 'violet', sort: 4 },
  { id: 'complaints', section: 'Server #1 | DE', name: 'Beschwerden', desc: 'Meldungen über Regelverstöße und Entbannungsanträge.', icon: 'gavel', tint: 'red', sort: 5 },
  { id: 'applications', section: 'Server #1 | DE', name: 'Bewerbungen', desc: 'Bewerbungen als Teammitglied, Leader oder Fraktionsmitglied.', icon: 'file', tint: 'green', sort: 6 },
  { id: 'factions', section: 'Server #1 | DE', name: 'Fraktionen', desc: 'News und Dienstpläne der Fraktionen.', icon: 'shield', tint: 'blue', sort: 7 },
  { id: 'market', section: 'Server #1 | DE', name: 'Marktplatz', desc: 'Fahrzeuge, Immobilien und Dienstleistungen.', icon: 'store', tint: 'orange', sort: 8 },
  { id: 'rp', section: 'Community', name: 'Roleplay-Biografien', desc: 'Charaktervorstellungen und Biografien.', icon: 'users', tint: 'pink', sort: 9 },
  { id: 'media', section: 'Community', name: 'Screenshots & Medien', desc: 'Bilder und Videos aus dem Serveralltag.', icon: 'image', tint: 'violet', sort: 10 },
  { id: 'offtopic', section: 'Community', name: 'Off-Topic', desc: 'Themen abseits des Roleplays.', icon: 'coffee', tint: 'grey', sort: 11 }
];

function createPool() {
  const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!connectionString) return null;

  let ssl = { rejectUnauthorized: false };
  try {
    const host = new URL(connectionString).hostname;
    if (['localhost', '127.0.0.1', '::1'].includes(host) || /[?&]sslmode=disable/.test(connectionString)) {
      ssl = false;
    }
  } catch (err) {
    /* Ungültige URL – pg meldet den Fehler beim Verbinden */
  }

  pool = new Pool({
    connectionString,
    ssl,
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  });
  pool.on('error', err => console.error('[db] Pool-Fehler:', err.message));
  return pool;
}

function getPool() {
  return pool || createPool();
}

function isConfigured() {
  return !!getPool();
}

async function query(text, params) {
  const active = getPool();
  if (!active) {
    const err = new Error('DATABASE_URL ist nicht gesetzt');
    err.code = 'NO_DATABASE';
    throw err;
  }
  return active.query(text, params);
}

async function ensureSchema() {
  if (!isConfigured()) {
    const err = new Error('DATABASE_URL ist nicht gesetzt');
    err.code = 'NO_DATABASE';
    throw err;
  }
  if (!initPromise) {
    initPromise = (async () => {
      const active = getPool();
      for (const statement of SCHEMA) {
        await active.query(statement);
      }
      for (const role of ROLES) {
        await active.query(
          `INSERT INTO roles (name, name_lower, colors, angle, is_owner, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (name_lower) DO NOTHING`,
          [role.name, role.name.toLowerCase(), JSON.stringify(role.colors), role.angle, role.owner, role.sort]
        );
      }
      for (const category of CATEGORIES) {
        await active.query(
          `INSERT INTO categories (id, section, name, description, icon, tint, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (id) DO NOTHING`,
          [category.id, category.section, category.name, category.desc, category.icon, category.tint, category.sort]
        );
      }
      await seedOwner(active);
    })().catch(err => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

/* Für lokale Tests mit pg-mem */
function setPool(nextPool) {
  pool = nextPool;
  initPromise = null;
}

function resetPool() {
  pool = null;
  initPromise = null;
}

module.exports = {
  getPool,
  isConfigured,
  query,
  ensureSchema,
  setPool,
  resetPool,
  CATEGORIES,
  ROLES
};

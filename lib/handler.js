'use strict';

const crypto = require('node:crypto');
const { query, getPool, ensureSchema, isConfigured } = require('./db');

const MAX_BODY = 100_000;
const SESSION_COOKIE = 'kavera_session';
const SESSION_DAYS = 30;
const USERNAME_RE = /^[A-Za-z0-9ÄÖÜäöüß._ -]{3,24}$/;

/* ---------------- HTTP-Helfer ---------------- */

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function readCookies(req) {
  const header = req.headers && req.headers.cookie;
  const cookies = {};
  if (!header) return cookies;
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index > 0) {
      cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    }
  }
  return cookies;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const candidate = crypto.scryptSync(password, parts[1], 64);
  const expected = Buffer.from(parts[2], 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function sessionCookie(req, token, maxAge) {
  const secure = process.env.VERCEL || /https/i.test(req.headers['x-forwarded-proto'] || '') ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

async function readJson(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') {
    try {
      return req.body ? JSON.parse(req.body) : {};
    } catch (err) {
      throw fail(400, 'Ungültige Anfrage.');
    }
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw fail(413, 'Anfrage zu groß.');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw fail(400, 'Ungültige Anfrage.');
  }
}

function checkOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;
  let originHost;
  try {
    originHost = new URL(origin).host;
  } catch (err) {
    throw fail(403, 'Ungültige Herkunft.');
  }
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (host && originHost !== host) {
    throw fail(403, 'Anfrage von fremder Herkunft abgelehnt.');
  }
}

async function currentUser(req) {
  const token = readCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const result = await query(
    `SELECT u.id, u.username, u.role_id, u.created_at,
            r.name AS role_name, r.colors AS role_colors, r.angle AS role_angle, r.is_owner AS role_owner
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     JOIN roles r ON r.id = u.role_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)]
  );
  return result.rows[0] || null;
}

function roleColors(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed.filter(color => /^#[0-9a-fA-F]{3,8}$/.test(String(color))) : [];
  } catch (err) {
    return [];
  }
}

function roleFromRow(row) {
  const colors = roleColors(row.colors);
  return {
    id: row.id,
    name: row.name,
    colors: colors.length >= 2 ? colors : ['#9aa4b2', '#cbd5e1'],
    angle: Number(row.angle) || 100,
    isOwner: !!row.is_owner
  };
}

function decorateRole(row) {
  const colors = roleColors(row.role_colors);
  row.role_colors = colors.length >= 2 ? colors : ['#9aa4b2', '#cbd5e1'];
  row.role_angle = Number(row.role_angle) || 100;
  row.role_owner = !!row.role_owner;
  return row;
}

function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    role: row.role_name || row.role || 'Mitglied',
    roleId: row.role_id,
    roleColors: roleColors(row.role_colors),
    roleAngle: Number(row.role_angle) || 100,
    isOwner: !!row.role_owner,
    created_at: row.created_at
  };
}

function requireOwner(user) {
  if (!user) throw fail(401, 'Bitte melde dich an.');
  if (!user.role_owner) throw fail(403, 'Nur der Projektinhaber darf Ränge verwalten.');
  return user;
}

function parseRoleColors(input) {
  const list = Array.isArray(input) ? input : [];
  const colors = list
    .map(color => String(color).trim())
    .filter(color => /^#[0-9a-fA-F]{3,8}$/.test(color))
    .slice(0, 5);
  if (colors.length < 2) throw fail(400, 'Bitte mindestens zwei Farben für den Verlauf wählen.');
  return colors;
}

async function startSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000);
  await query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [
    hashToken(token),
    userId,
    expires
  ]);
  res.setHeader('Set-Cookie', sessionCookie(req, token, SESSION_DAYS * 86400));
}

function requireUser(user) {
  if (!user) throw fail(401, 'Bitte melde dich an.');
  return user;
}

function parseId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) throw fail(404, 'Nicht gefunden.');
  return id;
}

/* ---------------- Abfragen ---------------- */

async function sidebarPayload() {
  const stats = (await query(
    `SELECT
       (SELECT count(*) FROM threads)::int AS threads,
       (SELECT count(*) FROM posts)::int AS posts,
       (SELECT count(*) FROM users)::int AS members`
  )).rows[0];

  const latest = (await query(
    `SELECT p.id, p.created_at, p.content, t.id AS thread_id, t.title, u.username, c.name AS category
     FROM posts p
     JOIN threads t ON t.id = p.thread_id
     JOIN users u ON u.id = p.user_id
     JOIN categories c ON c.id = t.category_id
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT 6`
  )).rows;

  const newestMember = (await query(
    'SELECT username, created_at FROM users ORDER BY id DESC LIMIT 1'
  )).rows[0] || null;

  return { stats, latest, newestMember };
}

async function homePayload() {
  const categories = (await query(
    'SELECT id, section, name, description, icon, tint FROM categories ORDER BY sort_order ASC, name ASC'
  )).rows;

  const counts = (await query(
    `SELECT c.id,
       COALESCE(t.thread_count, 0)::int AS thread_count,
       COALESCE(p.post_count, 0)::int AS post_count
     FROM categories c
     LEFT JOIN (
       SELECT category_id, count(*) AS thread_count FROM threads GROUP BY category_id
     ) t ON t.category_id = c.id
     LEFT JOIN (
       SELECT t2.category_id, count(*) AS post_count
       FROM posts p2 JOIN threads t2 ON t2.id = p2.thread_id
       GROUP BY t2.category_id
     ) p ON p.category_id = c.id`
  )).rows;
  const countMap = new Map(counts.map(row => [row.id, row]));

  const lastRows = await Promise.all(categories.map(async category => {
    const result = await query(
      `SELECT t.id AS thread_id, t.title, u.username, p.created_at
       FROM posts p
       JOIN threads t ON t.id = p.thread_id
       JOIN users u ON u.id = p.user_id
       WHERE t.category_id = $1
       ORDER BY p.created_at DESC, p.id DESC
       LIMIT 1`,
      [category.id]
    );
    return result.rows[0] || null;
  }));

  const merged = categories.map((category, index) => {
    const count = countMap.get(category.id) || {};
    return {
      ...category,
      threadCount: count.thread_count || 0,
      postCount: count.post_count || 0,
      last: lastRows[index]
    };
  });

  const sidebar = await sidebarPayload();
  return { categories: merged, ...sidebar };
}

/* ---------------- Routen ---------------- */

async function handle(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments[0] !== 'api') {
      send(res, 404, { error: 'Nicht gefunden.' });
      return;
    }
    const parts = segments.slice(1);
    const method = req.method || 'GET';
    const action = url.searchParams.get('action') || '';

    if (method !== 'GET' && method !== 'HEAD') checkOrigin(req);

    if (parts.length === 0 || parts[0] === 'health') {
      send(res, 200, { ok: true, database: isConfigured() });
      return;
    }

    if (!isConfigured()) {
      send(res, 503, { error: 'Die Datenbank ist noch nicht verbunden. Bitte DATABASE_URL setzen.' });
      return;
    }
    await ensureSchema();

    /* --- Konto --- */
    if (parts[0] === 'auth' && action === 'me' && method === 'GET') {
      const user = await currentUser(req);
      send(res, 200, { user: user ? publicUser(user) : null });
      return;
    }

    if (parts[0] === 'auth' && action === 'register' && method === 'POST') {
      const body = await readJson(req);
      const username = String(body.username || '').trim().replace(/\s+/g, ' ');
      const password = String(body.password || '');
      const email = String(body.email || '').trim().toLowerCase();
      if (!USERNAME_RE.test(username)) {
        throw fail(400, 'Der Name muss 3–24 Zeichen lang sein (Buchstaben, Zahlen, Leerzeichen, . _ -).');
      }
      if (password.length < 8 || password.length > 128) {
        throw fail(400, 'Das Passwort muss mindestens 8 Zeichen haben.');
      }
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        throw fail(400, 'Bitte gib eine gültige E-Mail-Adresse ein.');
      }
      const lower = username.toLowerCase();
      const exists = await query('SELECT 1 FROM users WHERE username_lower = $1', [lower]);
      if (exists.rowCount > 0) throw fail(409, 'Dieser Name ist bereits vergeben.');
      if (email) {
        const mailExists = await query('SELECT 1 FROM users WHERE email = $1', [email]);
        if (mailExists.rowCount > 0) throw fail(409, 'Diese E-Mail-Adresse wird bereits verwendet.');
      }

      const memberRole = (await query(
        "SELECT id FROM roles WHERE name_lower = 'mitglied' LIMIT 1"
      )).rows[0] || (await query('SELECT id FROM roles ORDER BY sort_order ASC LIMIT 1')).rows[0];
      if (!memberRole) throw fail(500, 'Es ist kein Rang angelegt.');

      let user;
      try {
        const result = await query(
          `INSERT INTO users (username, username_lower, password_hash, email, role_id)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id`,
          [username, lower, hashPassword(password), email || null, memberRole.id]
        );
        user = publicUser((await query(
          `SELECT u.id, u.username, u.role_id, u.created_at,
                  r.name AS role_name, r.colors AS role_colors, r.angle AS role_angle, r.is_owner AS role_owner
           FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1`,
          [result.rows[0].id]
        )).rows[0]);
      } catch (err) {
        if (err.code === '23505') throw fail(409, 'Dieser Name ist bereits vergeben.');
        throw err;
      }
      await startSession(req, res, user.id);
      await query('DELETE FROM sessions WHERE expires_at < now()');
      send(res, 200, { user });
      return;
    }

    if (parts[0] === 'auth' && action === 'login' && method === 'POST') {
      const body = await readJson(req);
      const identity = String(body.username || '').trim().replace(/\s+/g, ' ').toLowerCase();
      const password = String(body.password || '');
      const result = await query(
        `SELECT u.id, u.username, u.role_id, u.created_at, u.password_hash,
                r.name AS role_name, r.colors AS role_colors, r.angle AS role_angle, r.is_owner AS role_owner
         FROM users u
         JOIN roles r ON r.id = u.role_id
         WHERE u.username_lower = $1 OR u.email = $1`,
        [identity]
      );
      const row = result.rows[0];
      if (!row || !verifyPassword(password, row.password_hash)) {
        throw fail(401, 'Name bzw. E-Mail oder Passwort ist falsch.');
      }
      await startSession(req, res, row.id);
      send(res, 200, { user: publicUser(row) });
      return;
    }

    if (parts[0] === 'auth' && action === 'logout' && method === 'POST') {
      const token = readCookies(req)[SESSION_COOKIE];
      if (token) await query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
      res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
      send(res, 200, { ok: true });
      return;
    }

    /* --- Forum --- */
    /* --- Ränge --- */
    if (parts[0] === 'forum' && action === 'roles' && method === 'GET') {
      const roles = (await query(
        'SELECT id, name, colors, angle, is_owner FROM roles ORDER BY sort_order ASC, id ASC'
      )).rows.map(roleFromRow);
      send(res, 200, { roles });
      return;
    }

    if (parts[0] === 'forum' && action === 'role-save' && method === 'POST') {
      requireOwner(await currentUser(req));
      const body = await readJson(req);
      const name = String(body.name || '').trim().replace(/\s+/g, ' ');
      if (!/^[A-Za-z0-9ÄÖÜäöüß ._-]{2,24}$/.test(name)) {
        throw fail(400, 'Der Rangname muss 2–24 Zeichen lang sein (Buchstaben, Zahlen, Leerzeichen, . _ -).');
      }
      const colors = parseRoleColors(body.colors);
      const angle = Math.max(0, Math.min(360, Math.round(Number(body.angle) || 100)));
      const id = body.id ? parseId(body.id) : 0;
      const lower = name.toLowerCase();

      const clash = await query(
        'SELECT 1 FROM roles WHERE name_lower = $1 AND id <> $2',
        [lower, id]
      );
      if (clash.rowCount) throw fail(409, 'Diesen Rang gibt es bereits.');

      if (id) {
        const existing = await query('SELECT 1 FROM roles WHERE id = $1', [id]);
        if (!existing.rowCount) throw fail(404, 'Dieser Rang existiert nicht.');
        await query(
          'UPDATE roles SET name = $1, name_lower = $2, colors = $3, angle = $4 WHERE id = $5',
          [name, lower, JSON.stringify(colors), angle, id]
        );
      } else {
        const max = (await query('SELECT COALESCE(max(sort_order), 0)::int AS max FROM roles')).rows[0].max;
        await query(
          `INSERT INTO roles (name, name_lower, colors, angle, sort_order)
           VALUES ($1, $2, $3, $4, $5)`,
          [name, lower, JSON.stringify(colors), angle, Number(max) + 1]
        );
      }

      const roles = (await query(
        'SELECT id, name, colors, angle, is_owner FROM roles ORDER BY sort_order ASC, id ASC'
      )).rows.map(roleFromRow);
      send(res, 200, { roles });
      return;
    }

    if (parts[0] === 'forum' && action === 'role-delete' && method === 'POST') {
      requireOwner(await currentUser(req));
      const body = await readJson(req);
      const roleId = parseId(body.id);
      const role = (await query('SELECT id, is_owner FROM roles WHERE id = $1', [roleId])).rows[0];
      if (!role) throw fail(404, 'Dieser Rang existiert nicht.');
      if (role.is_owner) throw fail(400, 'Der Rang des Projektinhabers kann nicht gelöscht werden.');

      const fallback = (await query(
        "SELECT id FROM roles WHERE name_lower = 'mitglied' AND id <> $1 LIMIT 1",
        [roleId]
      )).rows[0] || (await query(
        'SELECT id FROM roles WHERE id <> $1 ORDER BY sort_order ASC LIMIT 1',
        [roleId]
      )).rows[0];
      if (!fallback) throw fail(400, 'Mindestens ein Rang muss bestehen bleiben.');

      await query('UPDATE users SET role_id = $1 WHERE role_id = $2', [fallback.id, roleId]);
      await query('DELETE FROM roles WHERE id = $1', [roleId]);
      send(res, 200, { ok: true });
      return;
    }

    if (parts[0] === 'forum' && action === 'member-role' && method === 'POST') {
      requireOwner(await currentUser(req));
      const body = await readJson(req);
      const userId = parseId(body.userId);
      const roleId = parseId(body.roleId);

      const target = (await query(
        'SELECT u.id, r.is_owner FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1',
        [userId]
      )).rows[0];
      if (!target) throw fail(404, 'Dieses Mitglied existiert nicht.');
      if (target.is_owner) throw fail(400, 'Der Projektinhaber behält seinen Rang.');

      const role = (await query('SELECT id, is_owner FROM roles WHERE id = $1', [roleId])).rows[0];
      if (!role) throw fail(404, 'Dieser Rang existiert nicht.');
      if (role.is_owner) throw fail(400, 'Der Rang des Projektinhabers kann nicht vergeben werden.');

      await query('UPDATE users SET role_id = $1 WHERE id = $2', [roleId, userId]);
      send(res, 200, { ok: true });
      return;
    }

    if (parts[0] === 'forum' && action === 'home' && method === 'GET') {
      send(res, 200, await homePayload());
      return;
    }

    if (parts[0] === 'forum' && action === 'sidebar' && method === 'GET') {
      send(res, 200, await sidebarPayload());
      return;
    }

    if (parts[0] === 'forum' && action === 'categories' && method === 'GET') {
      const categories = (await query(
        'SELECT id, section, name, description, icon, tint FROM categories ORDER BY sort_order ASC, name ASC'
      )).rows;
      send(res, 200, { categories });
      return;
    }

    if (parts[0] === 'forum' && action === 'category' && method === 'GET') {
      const categoryId = String(url.searchParams.get('id') || '');
      const category = (await query(
        'SELECT id, section, name, description, icon, tint FROM categories WHERE id = $1',
        [categoryId]
      )).rows[0];
      if (!category) throw fail(404, 'Dieser Bereich existiert nicht.');

      const threads = (await query(
        `SELECT t.id, t.title, t.prefix, t.pinned, t.locked, t.views, t.created_at, u.username,
           COALESCE(pc.post_count, 0)::int AS post_count,
           pc.last_at,
           lu.username AS last_author
         FROM threads t
         JOIN users u ON u.id = t.user_id
         LEFT JOIN (
           SELECT thread_id, count(*) AS post_count, max(created_at) AS last_at
           FROM posts GROUP BY thread_id
         ) pc ON pc.thread_id = t.id
         LEFT JOIN (
           SELECT thread_id, max(id) AS last_post_id
           FROM posts GROUP BY thread_id
         ) lm ON lm.thread_id = t.id
         LEFT JOIN posts lp ON lp.id = lm.last_post_id
         LEFT JOIN users lu ON lu.id = lp.user_id
         WHERE t.category_id = $1
         ORDER BY t.pinned DESC, COALESCE(pc.last_at, t.created_at) DESC`,
        [category.id]
      )).rows;

      send(res, 200, { category, threads });
      return;
    }

    if (parts[0] === 'forum' && action === 'create-thread' && method === 'POST') {
      const user = requireUser(await currentUser(req));
      const body = await readJson(req);
      const categoryId = String(body.categoryId || '');
      const title = String(body.title || '').trim();
      const prefix = String(body.prefix || '').trim().slice(0, 24);
      const content = String(body.content || '').trim();

      if (title.length < 5 || title.length > 120) throw fail(400, 'Der Titel muss 5–120 Zeichen lang sein.');
      if (content.length < 5 || content.length > 20000) throw fail(400, 'Der Beitrag muss 5–20.000 Zeichen lang sein.');

      const category = await query('SELECT id FROM categories WHERE id = $1', [categoryId]);
      if (!category.rowCount) throw fail(404, 'Dieser Bereich existiert nicht.');

      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        const inserted = await client.query(
          'INSERT INTO threads (category_id, user_id, title, prefix) VALUES ($1, $2, $3, $4) RETURNING id',
          [categoryId, user.id, title, prefix]
        );
        const threadId = inserted.rows[0].id;
        await client.query('INSERT INTO posts (thread_id, user_id, content) VALUES ($1, $2, $3)', [
          threadId,
          user.id,
          content
        ]);
        await client.query('COMMIT');
        send(res, 201, { id: threadId });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      return;
    }

    if (parts[0] === 'forum' && action === 'thread' && method === 'GET') {
      const threadId = parseId(url.searchParams.get('id'));
      const thread = (await query(
        `SELECT t.id, t.title, t.prefix, t.pinned, t.locked, t.views, t.created_at,
                u.username, c.id AS category_id, c.name AS category_name, c.tint AS category_tint
         FROM threads t
         JOIN users u ON u.id = t.user_id
         JOIN categories c ON c.id = t.category_id
         WHERE t.id = $1`,
        [threadId]
      )).rows[0];
      if (!thread) throw fail(404, 'Dieses Thema existiert nicht.');

      const user = await currentUser(req);
      await query('UPDATE threads SET views = views + 1 WHERE id = $1', [threadId]);

      const posts = (await query(
        `SELECT p.id, p.content, p.created_at, u.username,
           r.name AS role, r.colors AS role_colors, r.angle AS role_angle, r.is_owner AS role_owner,
           COALESCE(lc.likes, 0)::int AS likes,
           (ml.user_id IS NOT NULL) AS liked
         FROM posts p
         JOIN users u ON u.id = p.user_id
         JOIN roles r ON r.id = u.role_id
         LEFT JOIN (
           SELECT post_id, count(*) AS likes FROM post_likes GROUP BY post_id
         ) lc ON lc.post_id = p.id
         LEFT JOIN post_likes ml ON ml.post_id = p.id AND ml.user_id = $2
         WHERE p.thread_id = $1
         ORDER BY p.created_at ASC, p.id ASC`,
        [threadId, user ? user.id : 0]
      )).rows.map(decorateRole);

      send(res, 200, { thread: { ...thread, views: thread.views + 1 }, posts });
      return;
    }

    if (parts[0] === 'forum' && action === 'reply' && method === 'POST') {
      const user = requireUser(await currentUser(req));
      const body = await readJson(req);
      const threadId = parseId(body.threadId);
      const content = String(body.content || '').trim();
      if (content.length < 2 || content.length > 20000) throw fail(400, 'Die Antwort muss 2–20.000 Zeichen lang sein.');

      const thread = (await query('SELECT id, locked FROM threads WHERE id = $1', [threadId])).rows[0];
      if (!thread) throw fail(404, 'Dieses Thema existiert nicht.');
      if (thread.locked) throw fail(403, 'Dieses Thema ist geschlossen.');

      const inserted = await query(
        'INSERT INTO posts (thread_id, user_id, content) VALUES ($1, $2, $3) RETURNING id',
        [threadId, user.id, content]
      );
      send(res, 201, { id: inserted.rows[0].id });
      return;
    }

    if (parts[0] === 'forum' && action === 'like' && method === 'POST') {
      const user = requireUser(await currentUser(req));
      const body = await readJson(req);
      const postId = parseId(body.postId);
      const post = await query('SELECT id FROM posts WHERE id = $1', [postId]);
      if (!post.rowCount) throw fail(404, 'Dieser Beitrag existiert nicht.');

      const existing = await query(
        'SELECT 1 FROM post_likes WHERE post_id = $1 AND user_id = $2',
        [postId, user.id]
      );
      let liked;
      if (existing.rowCount > 0) {
        await query('DELETE FROM post_likes WHERE post_id = $1 AND user_id = $2', [postId, user.id]);
        liked = false;
      } else {
        await query(
          'INSERT INTO post_likes (post_id, user_id) VALUES ($1, $2) ON CONFLICT (post_id, user_id) DO NOTHING',
          [postId, user.id]
        );
        liked = true;
      }
      const count = (await query('SELECT count(*)::int AS likes FROM post_likes WHERE post_id = $1', [postId]))
        .rows[0].likes;
      send(res, 200, { liked, likes: count });
      return;
    }

    if (parts[0] === 'forum' && action === 'latest' && method === 'GET') {
      const posts = (await query(
        `SELECT p.id, p.created_at, p.content, t.id AS thread_id, t.title, u.username, c.name AS category
         FROM posts p
         JOIN threads t ON t.id = p.thread_id
         JOIN users u ON u.id = p.user_id
         JOIN categories c ON c.id = t.category_id
         ORDER BY p.created_at DESC, p.id DESC
         LIMIT 30`
      )).rows;
      send(res, 200, { posts });
      return;
    }

    if (parts[0] === 'forum' && action === 'members' && method === 'GET') {
      const members = (await query(
        `SELECT u.id, u.username, u.role_id, u.created_at,
                r.name AS role, r.colors AS role_colors, r.angle AS role_angle, r.is_owner AS role_owner,
                COALESCE(pc.posts, 0)::int AS posts
         FROM users u
         JOIN roles r ON r.id = u.role_id
         LEFT JOIN (
           SELECT user_id, count(*) AS posts FROM posts GROUP BY user_id
         ) pc ON pc.user_id = u.id
         ORDER BY COALESCE(pc.posts, 0) DESC, u.created_at ASC
         LIMIT 100`
      )).rows.map(decorateRole);
      send(res, 200, { members });
      return;
    }

    if (parts[0] === 'forum' && action === 'search' && method === 'GET') {
      const term = String(url.searchParams.get('q') || '').trim();
      if (term.length < 2) {
        send(res, 200, { results: [], query: term });
        return;
      }
      const pattern = `%${term}%`;
      const results = (await query(
        `SELECT t.id, t.title, t.created_at, u.username, c.name AS category
         FROM threads t
         JOIN users u ON u.id = t.user_id
         JOIN categories c ON c.id = t.category_id
         WHERE LOWER(t.title) LIKE LOWER($1)
            OR t.id IN (SELECT p.thread_id FROM posts p WHERE LOWER(p.content) LIKE LOWER($1))
         ORDER BY t.created_at DESC
         LIMIT 30`,
        [pattern]
      )).rows;

      const snippets = (await query(
        `SELECT thread_id, content FROM posts
         WHERE LOWER(content) LIKE LOWER($1)
         ORDER BY id ASC`,
        [pattern]
      )).rows;
      const snippetMap = new Map();
      for (const row of snippets) {
        if (!snippetMap.has(row.thread_id)) snippetMap.set(row.thread_id, row.content);
      }
      for (const result of results) result.snippet = snippetMap.get(result.id) || '';

      send(res, 200, { results, query: term });
      return;
    }

    send(res, 404, { error: 'Nicht gefunden.' });
  } catch (err) {
    if (err && err.code === 'NO_DATABASE') {
      send(res, 503, { error: 'Die Datenbank ist noch nicht verbunden. Bitte DATABASE_URL setzen.' });
      return;
    }
    if (err && err.status) {
      send(res, err.status, { error: err.message });
      return;
    }
    console.error('[api]', err);
    send(res, 500, { error: 'Der Server konnte die Anfrage nicht verarbeiten.' });
  }
}

module.exports = handle;
module.exports.handle = handle;

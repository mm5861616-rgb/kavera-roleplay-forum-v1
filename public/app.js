/* KAVERA Roleplay – Forum (Daten kommen aus der Datenbank) */
(() => {
  'use strict';

  const app = document.getElementById('app');
  const modal = document.getElementById('modal');
  const modalContent = document.getElementById('modalContent');
  const toastEl = document.getElementById('toast');

  const PREFIXES = ['Frage', 'Diskussion', 'Vorschlag', 'Information', 'Bewerbung', 'Verkauf', 'Biografie', 'Screenshot'];

  let me = null;
  let databaseReady = false;
  let sidebarCache = null;
  let afterAuth = null;
  let navToken = 0;

  /* ---------------- Helfer ---------------- */

  const esc = (value = '') => String(value).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  const icon = (name, cls = 'ico') => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;

  const hueOf = name => {
    let h = 0;
    for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) % 360;
    return h;
  };

  const avatar = (name, size = '') => {
    const initials = String(name || '?').trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
    return `<span class="avatar ${size}" style="--h:${hueOf(name)}" aria-hidden="true">${esc(initials)}</span>`;
  };

  const pad = n => String(n).padStart(2, '0');
  const hhmm = date => `${pad(date.getHours())}:${pad(date.getMinutes())}`;

  function fmtTime(value) {
    const ts = new Date(value).getTime();
    if (!Number.isFinite(ts)) return '';
    const diff = Date.now() - ts;
    const min = Math.floor(diff / 60000);
    if (min < 1) return 'gerade eben';
    if (min < 60) return `vor ${min} Min.`;

    const date = new Date(ts);
    const now = new Date();
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (ts >= startToday) return `heute um ${hhmm(date)}`;
    if (ts >= startToday - 86400000) return `gestern um ${hhmm(date)}`;
    if (diff < 7 * 86400000) return `vor ${Math.floor(diff / 86400000)} Tagen`;
    return date.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  function fmtFull(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString('de-DE', {
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
    }) + ' Uhr';
  }

  function fmtMonth(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '–';
    return date.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });
  }

  const ROLE_FALLBACK = ['#9aa4b2', '#cbd5e1'];

  function safeColors(list) {
    const colors = (Array.isArray(list) ? list : []).filter(color => /^#[0-9a-fA-F]{3,8}$/.test(String(color)));
    return colors.length >= 2 ? colors.slice(0, 5) : ROLE_FALLBACK;
  }

  function roleBadge(source) {
    const colors = safeColors(source.roleColors || source.role_colors || source.colors);
    const angle = Number(source.roleAngle || source.role_angle) || 100;
    const name = source.role || source.role_name || source.name || 'Mitglied';
    const style = [
      `--c1:${colors[0]}`, `--c2:${colors[1]}`,
      `--c3:${colors[2] || colors[1]}`, `--c4:${colors[3] || colors[2] || colors[1]}`,
      `--c5:${colors[4] || colors[3] || colors[2] || colors[1]}`, `--angle:${angle}deg`
    ].join(';');
    const animated = colors.length > 2 ? ' has-gradient' : '';
    return `<span class="role${animated}" style="${style}">${esc(name)}</span>`;
  }

  const prefixClass = prefix => ({
    'Ankündigung': 'red', 'Wichtig': 'red', 'Frage': 'blue', 'Hilfe': 'blue',
    'Beschwerde': 'orange', 'Bewerbung': 'green', 'Verkauf': 'gold',
    'Biografie': 'pink', 'Screenshot': 'violet', 'Vorschlag': 'teal',
    'Information': 'blue', 'Diskussion': 'grey'
  }[prefix] || 'grey');

  const prefixBadge = prefix => `<span class="badge badge-${prefixClass(prefix)}">${esc(prefix)}</span>`;

  function inlineText(text) {
    return esc(text)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|\s)\*([^*]+)\*/g, '$1<em>$2</em>');
  }

  function formatContent(text) {
    const html = [];
    const blocks = String(text || '').split(/\n{2,}/);

    for (const block of blocks) {
      const lines = block.split('\n').filter(line => line.trim() !== '');
      if (!lines.length) continue;

      if (lines.every(line => /^>\s?/.test(line))) {
        html.push(`<blockquote>${lines.map(line => inlineText(line.replace(/^>\s?/, ''))).join('<br>')}</blockquote>`);
        continue;
      }

      let paragraph = [];
      let index = 0;
      const flushParagraph = () => {
        if (!paragraph.length) return;
        html.push(`<p>${inlineText(paragraph.join('\n')).replace(/\n/g, '<br>')}</p>`);
        paragraph = [];
      };

      while (index < lines.length) {
        if (/^[-•]\s+/.test(lines[index])) {
          flushParagraph();
          const items = [];
          while (index < lines.length && /^[-•]\s+/.test(lines[index])) {
            items.push(lines[index].replace(/^[-•]\s+/, ''));
            index += 1;
          }
          html.push(`<ul>${items.map(item => `<li>${inlineText(item)}</li>`).join('')}</ul>`);
        } else {
          paragraph.push(lines[index]);
          index += 1;
        }
      }
      flushParagraph();
    }

    return html.join('');
  }

  function highlight(text, query) {
    const safe = esc(text);
    if (!query) return safe;
    const pattern = new RegExp(esc(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig');
    return safe.replace(pattern, match => `<mark>${match}</mark>`);
  }

  /* ---------------- API ---------------- */

  async function api(path, options = {}) {
    const opts = { credentials: 'same-origin', ...options };
    if (opts.body && typeof opts.body !== 'string') {
      opts.body = JSON.stringify(opts.body);
      opts.headers = { ...(opts.headers || {}), 'Content-Type': 'application/json' };
    }
    const response = await fetch('/api' + path, opts);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || 'Die Anfrage ist fehlgeschlagen.');
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async function loadSidebar() {
    if (sidebarCache) return sidebarCache;
    sidebarCache = await api('/forum?action=sidebar');
    return sidebarCache;
  }

  /* ---------------- Bausteine ---------------- */

  function breadcrumbs(items) {
    return `<nav class="breadcrumb" aria-label="Brotkrümelnavigation">
      <a href="#/">Startseite</a>
      ${items.map(item => `<span class="sep">›</span>${item.href
        ? `<a href="${item.href}">${esc(item.label)}</a>`
        : `<span class="current">${esc(item.label)}</span>`}`).join('')}
    </nav>`;
  }

  function hero() {
    return `<section class="hero">
      <div class="hero-media">
        <img src="assets/banner.gif" alt="KAVERA Roleplay – animiertes Banner" width="900" height="318">
      </div>
      <div class="hero-bar">
        <div class="hero-text">
          <span class="hero-kicker">Community-Forum</span>
          <h1>KAVERA Roleplay Forum</h1>
          <p>Ankündigungen, Support, Bewerbungen und Community.</p>
        </div>
        <div class="hero-actions">
          <a class="btn btn-primary" href="#/new/support">${icon('plus', 'ico ico-sm')} Thema erstellen</a>
          <a class="btn btn-ghost" href="#/members">Mitglieder</a>
        </div>
      </div>
    </section>`;
  }

  function statStrip(stats, newestMember) {
    return `<div class="stat-strip">
      <div class="stat-card"><span class="stat-ico">${icon('message')}</span><div><b>${stats.threads}</b><span>Themen</span></div></div>
      <div class="stat-card"><span class="stat-ico">${icon('reply')}</span><div><b>${stats.posts}</b><span>Beiträge</span></div></div>
      <div class="stat-card"><span class="stat-ico">${icon('users')}</span><div><b>${stats.members}</b><span>Mitglieder</span></div></div>
      <div class="stat-card"><span class="stat-ico">${icon('clock')}</span><div><b class="stat-name">${esc(newestMember ? newestMember.username : '–')}</b><span>Neuestes Mitglied</span></div></div>
    </div>`;
  }

  function sidebar(data) {
    const stats = data.stats || { threads: 0, posts: 0, members: 0 };
    const latest = data.latest || [];
    return `<aside class="sidebar">
      <section class="panel widget">
        <header class="panel-head"><h2>Forum-Statistik</h2></header>
        <div class="widget-body">
          <div class="kv"><span>Themen</span><b>${stats.threads}</b></div>
          <div class="kv"><span>Beiträge</span><b>${stats.posts}</b></div>
          <div class="kv"><span>Mitglieder</span><b>${stats.members}</b></div>
          <div class="kv"><span>Neuestes Mitglied</span><b>${esc(data.newestMember ? data.newestMember.username : '–')}</b></div>
        </div>
      </section>

      <section class="panel widget">
        <header class="panel-head"><h2>Neueste Beiträge</h2><a class="panel-link" href="#/latest">Alle</a></header>
        ${latest.length ? `<ul class="latest-list">
          ${latest.map(post => `<li>
            <a class="latest-item" href="#/thread/${post.thread_id}">
              ${avatar(post.username, 'sm')}
              <span class="latest-text">
                <b>${esc(post.title)}</b>
                <span>${esc(post.username)} · ${fmtTime(post.created_at)}</span>
              </span>
            </a>
          </li>`).join('')}
        </ul>` : '<p class="empty-side">Noch keine Beiträge.</p>'}
      </section>

      <section class="panel widget">
        <header class="panel-head"><h2>Mitmachen</h2></header>
        <div class="widget-body">
          <p class="widget-text">Erstelle ein Konto, um Themen zu eröffnen, zu antworten und Beiträge zu liken.</p>
          ${me
            ? `<a class="btn btn-ghost btn-sm sidebar-btn" href="#/new/support">Thema erstellen</a>`
            : `<button type="button" class="btn btn-ghost btn-sm sidebar-btn js-auth">Konto erstellen</button>`}
        </div>
      </section>
    </aside>`;
  }

  function skeleton(title = 'Forum') {
    return `${breadcrumbs([{ label: title }])}
      <div class="skeleton sk-hero"></div>
      <div class="skeleton sk-bar"></div>
      <div class="layout">
        <div class="content-col">${'<div class="skeleton sk-row"></div>'.repeat(4)}</div>
        <div class="skeleton sk-side"></div>
      </div>`;
  }

  function startView(title) {
    const token = ++navToken;
    app.innerHTML = skeleton(title);
    window.scrollTo({ top: 0, behavior: 'auto' });
    return token;
  }

  function finishView(token, html) {
    if (token === navToken) app.innerHTML = html;
  }

  function failView(token, error) {
    if (token !== navToken) return;
    if (error && error.status === 401) {
      openAuth('login', () => router());
      return;
    }
    renderError(error);
  }

  function renderError(error) {
    navToken++;
    app.innerHTML = `${breadcrumbs([{ label: 'Fehler' }])}
      <div class="layout">
        <div class="content-col">
          <section class="panel"><div class="empty-state">
            ${icon('x')}<b>Das hat nicht geklappt</b>
            <p>${esc(error && error.message ? error.message : 'Unbekannter Fehler.')}</p>
            <p style="margin-top:14px"><button type="button" class="btn btn-primary btn-sm" data-retry>Erneut versuchen</button></p>
          </div></section>
        </div>
      </div>`;
  }

  function renderSetup() {
    navToken++;
    app.innerHTML = `<section class="setup">
      <div class="setup-icon">${icon('server')}</div>
      <h1>Datenbank verbinden</h1>
      <p class="setup-lead">Das Forum speichert Konten, Themen und Beiträge in einer PostgreSQL-Datenbank. Bevor es losgeht, muss die Datenbank-URL hinterlegt sein.</p>
      <ol class="setup-steps">
        <li>Bei <b>Vercel</b> das Projekt öffnen und unter <b>Settings → Environment Variables</b> eine Variable <code>DATABASE_URL</code> anlegen.</li>
        <li>Als Wert die Verbindungs-URL deiner PostgreSQL-Datenbank eintragen (z. B. von Neon, Supabase, Vercel Postgres oder Railway).</li>
        <li>Einmal neu deployen (oder lokal den Server neu starten).</li>
      </ol>
      <pre class="setup-code">DATABASE_URL=postgresql://benutzer:passwort@host:5432/datenbank</pre>
      <p class="setup-hint">Die Tabellen und die Forenbereiche werden beim ersten Aufruf automatisch angelegt. Lokal kannst du die URL in <code>.env.local</code> eintragen.</p>
    </section>`;
  }

  /* ---------------- Ansichten ---------------- */

  async function showHome() {
    if (!databaseReady) return renderSetup();
    const token = startView('Forum');
    try {
      const data = await api('/forum?action=home');
      sidebarCache = { stats: data.stats, latest: data.latest, newestMember: data.newestMember };
      const sections = [...new Set(data.categories.map(category => category.section))];

      finishView(token, `
        ${hero()}
        ${statStrip(data.stats, data.newestMember)}
        <div class="layout">
          <div class="content-col">
            ${sections.map(section => categorySection(section, data.categories)).join('')}
          </div>
          ${sidebar(data)}
        </div>`);
    } catch (error) {
      failView(token, error);
    }
  }

  function categorySection(name, categories) {
    const rows = categories.filter(category => category.section === name);
    return `<section class="panel forum-section">
      <header class="panel-head"><h2>${esc(name)}</h2><span class="panel-meta">${rows.length} Bereiche</span></header>
      <div class="forum-rows">${rows.map(categoryRow).join('')}</div>
    </section>`;
  }

  function categoryRow(category) {
    const last = category.last;
    const isNew = last && (Date.now() - new Date(last.created_at).getTime()) < 86400000;
    return `<div class="forum-row" data-href="#/forum/${category.id}" role="link" tabindex="0" aria-label="${esc(category.name)} öffnen">
      <div class="forum-icon tint-${category.tint}">${icon(category.icon)}</div>
      <div class="forum-main">
        <h3 class="forum-title"><a href="#/forum/${category.id}">${esc(category.name)}</a>${isNew ? '<span class="tag-new">Neu</span>' : ''}</h3>
        <p class="forum-desc">${esc(category.description)}</p>
      </div>
      <div class="forum-stat"><b>${category.threadCount}</b><span>Themen</span></div>
      <div class="forum-stat"><b>${category.postCount}</b><span>Beiträge</span></div>
      <div class="forum-last">
        ${last ? `${avatar(last.username, 'sm')}
          <div class="last-info">
            <a href="#/thread/${last.thread_id}">${esc(last.title)}</a>
            <span>${esc(last.username)} · ${fmtTime(last.created_at)}</span>
          </div>` : '<span class="muted">Noch keine Beiträge</span>'}
      </div>
    </div>`;
  }

  async function showForum(categoryId) {
    if (!databaseReady) return renderSetup();
    const token = startView('Bereich');
    try {
      const [data, side] = await Promise.all([
        api(`/forum?action=category&id=${encodeURIComponent(categoryId)}`),
        loadSidebar()
      ]);
      const { category, threads } = data;

      finishView(token, `
        ${breadcrumbs([{ label: 'Forum', href: '#/' }, { label: category.name }])}
        <div class="page-head">
          <div class="page-head-main">
            <span class="forum-icon tint-${category.tint}">${icon(category.icon)}</span>
            <div><h1>${esc(category.name)}</h1><p>${esc(category.description)}</p></div>
          </div>
          <div class="page-head-actions">
            <a class="btn btn-primary" href="#/new/${category.id}">${icon('plus', 'ico ico-sm')} Neues Thema</a>
          </div>
        </div>
        <div class="layout">
          <div class="content-col">
            <section class="panel">
              <header class="panel-head">
                <h2>Themen</h2>
                <span class="panel-meta">${threads.length} Themen</span>
              </header>
              <div class="thread-list-head">
                <span>Thema</span><span class="ta-center">Antworten</span><span class="ta-center ta-views">Aufrufe</span><span>Letzter Beitrag</span>
              </div>
              ${threads.length
                ? threads.map(threadRow).join('')
                : `<div class="empty-state">${icon('message')}<b>Noch keine Themen</b><p>Eröffne das erste Thema in diesem Bereich.</p>
                    <p style="margin-top:14px"><a class="btn btn-primary btn-sm" href="#/new/${category.id}">Thema erstellen</a></p></div>`}
            </section>
          </div>
          ${sidebar(side)}
        </div>`);
    } catch (error) {
      failView(token, error);
    }
  }

  function threadRow(thread) {
    const replies = Math.max(0, thread.post_count - 1);
    return `<div class="thread-row" data-href="#/thread/${thread.id}" role="link" tabindex="0" aria-label="Thema ${esc(thread.title)} öffnen">
      <div class="thread-main">
        <div class="thread-title-line">
          ${thread.pinned ? icon('pin', 'ico ico-sm pin') : ''}
          ${thread.locked ? icon('lock', 'ico ico-sm') : ''}
          ${thread.prefix ? prefixBadge(thread.prefix) : ''}
          <a href="#/thread/${thread.id}">${esc(thread.title)}</a>
        </div>
        <div class="thread-meta">von <b>${esc(thread.username)}</b> · ${fmtTime(thread.created_at)}</div>
      </div>
      <div class="thread-stat"><b>${replies}</b><span>Antworten</span></div>
      <div class="thread-stat views"><b>${thread.views}</b><span>Aufrufe</span></div>
      <div class="thread-last">
        ${avatar(thread.last_author || thread.username, 'sm')}
        <div><b>${esc(thread.last_author || thread.username)}</b><span>${fmtTime(thread.last_at || thread.created_at)}</span></div>
      </div>
    </div>`;
  }

  async function showThread(threadId) {
    if (!databaseReady) return renderSetup();
    const token = startView('Thema');
    try {
      const [data, side] = await Promise.all([
        api(`/forum?action=thread&id=${encodeURIComponent(threadId)}`),
        loadSidebar()
      ]);
      const { thread, posts } = data;

      finishView(token, `
        ${breadcrumbs([
          { label: 'Forum', href: '#/' },
          { label: thread.category_name, href: `#/forum/${thread.category_id}` },
          { label: thread.title }
        ])}
        <article class="panel thread-head">
          <div class="thread-tags">
            ${thread.pinned ? '<span class="badge badge-red">Angepinnt</span>' : ''}
            ${thread.locked ? '<span class="badge badge-grey">Gesperrt</span>' : ''}
            ${thread.prefix ? prefixBadge(thread.prefix) : ''}
          </div>
          <h1>${esc(thread.title)}</h1>
          <div class="thread-head-meta">
            <span>von <b>${esc(thread.username)}</b></span>
            <span>${icon('eye', 'ico ico-sm')} ${thread.views} ${thread.views === 1 ? 'Aufruf' : 'Aufrufe'}</span>
            <span>${icon('message', 'ico ico-sm')} ${posts.length} ${posts.length === 1 ? 'Beitrag' : 'Beiträge'}</span>
            <span>${icon('clock', 'ico ico-sm')} ${fmtFull(thread.created_at)}</span>
          </div>
        </article>
        <div class="layout">
          <div class="content-col">
            <div class="posts">${posts.map((post, index) => postHtml(thread, post, index)).join('')}</div>
            ${replyBox(thread)}
          </div>
          ${sidebar(side)}
        </div>`);
    } catch (error) {
      failView(token, error);
    }
  }

  function postHtml(thread, post, index) {
    const staff = !!post.role_owner || /Administrator|Serverleitung|Supporter|Moderator|Leader/i.test(post.role);
    return `<article class="post ${staff ? 'is-staff' : ''}" id="post-${post.id}">
      <div class="post-author">
        ${avatar(post.username, 'lg')}
        <div>
          <div class="post-author-name">${esc(post.username)}</div>
          ${roleBadge(post)}
        </div>
        <div class="post-author-stats"><span>${fmtMonth(post.created_at)}</span></div>
      </div>
      <div class="post-body">
        <header class="post-head"><span>${fmtFull(post.created_at)}</span><span class="post-num">#${index + 1}</span></header>
        <div class="post-content">${formatContent(post.content)}</div>
        <footer class="post-foot">
          <button type="button" class="post-btn ${post.liked ? 'is-liked' : ''}" data-like="${post.id}" aria-pressed="${post.liked ? 'true' : 'false'}">
            ${icon('heart', 'ico ico-sm')} <span class="like-count">${post.likes}</span>
          </button>
          <button type="button" class="post-btn" data-quote="${post.id}" data-author="${esc(post.username)}">${icon('reply', 'ico ico-sm')} Zitieren</button>
          <span class="post-spacer"></span>
          ${index === 0 ? '<span class="post-op">Themenersteller</span>' : ''}
        </footer>
      </div>
    </article>`;
  }

  function replyBox(thread) {
    if (thread.locked) {
      return `<section class="panel reply-box"><div class="locked-note">${icon('lock')} Dieses Thema ist geschlossen.</div></section>`;
    }
    if (!me) {
      return `<section class="panel reply-box"><div class="reply-guest">
        ${icon('message')} Melde dich an, um zu antworten.
        <button type="button" class="btn btn-primary btn-sm js-auth">Anmelden</button>
      </div></section>`;
    }
    return `<section class="panel reply-box" id="reply">
      <header class="panel-head"><h2>Antworten</h2><span class="panel-meta">als ${esc(me.username)}</span></header>
      <form class="reply-form" id="replyForm" data-thread="${thread.id}">
        <textarea id="replyText" name="content" placeholder="Deine Antwort …" aria-label="Deine Antwort" required></textarea>
        <div class="reply-actions">
          <span class="hint">Bleib fair und beachte die Regeln des Servers.</span>
          <button class="btn btn-primary" type="submit">${icon('send', 'ico ico-sm')} Antwort absenden</button>
        </div>
      </form>
    </section>`;
  }

  async function showNewThread(categoryId) {
    if (!databaseReady) return renderSetup();
    const token = startView('Neues Thema');
    try {
      const { categories } = await api('/forum?action=categories');
      const selected = categories.find(category => category.id === categoryId) || categories[0];

      if (!selected) {
        finishView(token, `<div class="empty-state">Es sind noch keine Forenbereiche angelegt.</div>`);
        return;
      }

      if (!me) {
        finishView(token, `
          ${breadcrumbs([{ label: 'Forum', href: '#/' }, { label: selected.name, href: `#/forum/${selected.id}` }, { label: 'Neues Thema' }])}
          <section class="panel"><div class="empty-state">
            ${icon('lock')}<b>Anmeldung erforderlich</b>
            <p>Du brauchst ein Konto, um ein Thema zu erstellen.</p>
            <p style="margin-top:14px"><button type="button" class="btn btn-primary btn-sm js-auth">Anmelden oder registrieren</button></p>
          </div></section>`);
        return;
      }

      finishView(token, `
        ${breadcrumbs([{ label: 'Forum', href: '#/' }, { label: selected.name, href: `#/forum/${selected.id}` }, { label: 'Neues Thema' }])}
        <div class="page-head">
          <div class="page-head-main">
            <span class="forum-icon tint-${selected.tint}">${icon(selected.icon)}</span>
            <div><h1>Neues Thema</h1><p>Bereich: ${esc(selected.name)}</p></div>
          </div>
        </div>
        <div class="layout">
          <div class="content-col">
            <section class="panel">
              <header class="panel-head"><h2>Thema erstellen</h2></header>
              <form class="form-page" id="newThreadForm">
                <label class="field"><span>Titel</span>
                  <input name="title" maxlength="120" placeholder="Kurze, aussagekräftige Überschrift" required>
                </label>
                <div class="field-row">
                  <label class="field"><span>Bereich</span>
                    <select name="categoryId">
                      ${categories.map(category => `<option value="${category.id}"${category.id === selected.id ? ' selected' : ''}>${esc(category.name)}</option>`).join('')}
                    </select>
                  </label>
                  <label class="field"><span>Präfix</span>
                    <select name="prefix">
                      ${PREFIXES.map(prefix => `<option value="${prefix}"${prefix === 'Frage' ? ' selected' : ''}>${prefix}</option>`).join('')}
                    </select>
                  </label>
                </div>
                <label class="field"><span>Beitrag</span>
                  <textarea name="content" placeholder="Beschreibe dein Anliegen …" required></textarea>
                </label>
                <p class="field-hint">Tipp: Absätze mit einer Leerzeile trennen, Listen mit „- “ beginnen.</p>
                <div class="form-actions">
                  <button class="btn btn-primary" type="submit">${icon('send', 'ico ico-sm')} Thema veröffentlichen</button>
                  <a class="btn btn-ghost" href="#/forum/${selected.id}">Abbrechen</a>
                </div>
              </form>
            </section>
          </div>
          ${sidebar(await loadSidebar())}
        </div>`);
    } catch (error) {
      failView(token, error);
    }
  }

  async function showLatest() {
    if (!databaseReady) return renderSetup();
    const token = startView('Neue Beiträge');
    try {
      const [{ posts }, side] = await Promise.all([api('/forum?action=latest'), loadSidebar()]);
      finishView(token, `
        ${breadcrumbs([{ label: 'Neue Beiträge' }])}
        <div class="page-head">
          <div class="page-head-main">
            <span class="forum-icon tint-red">${icon('clock')}</span>
            <div><h1>Neue Beiträge</h1><p>Die letzten Aktivitäten aus allen Bereichen.</p></div>
          </div>
        </div>
        <div class="layout">
          <div class="content-col">
            <section class="panel">
              <header class="panel-head"><h2>Letzte Aktivität</h2><span class="panel-meta">${posts.length} Beiträge</span></header>
              ${posts.length ? `<div class="result-list">
                ${posts.map(post => `<a class="result-row" href="#/thread/${post.thread_id}">
                  <div class="result-top">${esc(post.category)} · ${fmtTime(post.created_at)}</div>
                  <div class="result-title">${esc(post.title)}</div>
                  <div class="result-snippet">${esc(post.username)}: ${esc(snippet(post.content, 130))}</div>
                </a>`).join('')}
              </div>` : `<div class="empty-state">${icon('message')}<b>Noch keine Beiträge</b><p>Sobald jemand schreibt, erscheint es hier.</p></div>`}
            </section>
          </div>
          ${sidebar(side)}
        </div>`);
    } catch (error) {
      failView(token, error);
    }
  }

  /* ---------------- Ränge ---------------- */

  let roleCache = [];

  const colorValue = value => (/^#[0-9a-fA-F]{6}$/.test(String(value)) ? String(value) : '#ff2e93');

  const colorRow = value => `<span class="color-item"><input type="color" value="${colorValue(value)}" data-color aria-label="Farbe"><button type="button" class="color-remove" data-color-remove aria-label="Farbe entfernen">✕</button></span>`;

  function collectRoleColors() {
    return [...document.querySelectorAll('#colorList [data-color]')].map(input => input.value);
  }

  function updateRolePreview() {
    const preview = document.getElementById('rolePreview');
    if (!preview) return;
    const angleInput = document.querySelector('#roleForm [name="angle"]');
    const angle = angleInput ? Number(angleInput.value) || 100 : 100;
    preview.innerHTML = roleBadge({ role: 'Rangname', roleColors: collectRoleColors(), roleAngle: angle });
  }

  function addColorItem(value) {
    const list = document.getElementById('colorList');
    if (!list || list.children.length >= 5) return;
    list.insertAdjacentHTML('beforeend', colorRow(value));
    updateRolePreview();
  }

  function fillRoleForm(role) {
    const form = document.getElementById('roleForm');
    if (!form) return;
    form.querySelector('[name="roleId"]').value = role ? role.id : '';
    form.querySelector('[name="name"]').value = role ? role.name : '';
    form.querySelector('[name="angle"]').value = role ? role.angle : 100;
    const list = document.getElementById('colorList');
    list.innerHTML = (role ? safeColors(role.colors) : ['#ff1f8e', '#ff8cc8', '#ffffff']).map(colorRow).join('');
    document.getElementById('roleEditorTitle').textContent = role ? `Rang „${role.name}“ bearbeiten` : 'Neuen Rang anlegen';
    const errorBox = document.getElementById('roleError');
    if (errorBox) errorBox.hidden = true;
    updateRolePreview();
  }

  async function showRoles() {
    if (!databaseReady) return renderSetup();
    if (!me || !me.isOwner) {
      toast('Nur der Projektinhaber verwaltet die Ränge.');
      go('#/');
      return;
    }
    const token = startView('Ränge');
    try {
      const [{ roles }, side] = await Promise.all([api('/forum?action=roles'), loadSidebar()]);
      roleCache = roles;

      finishView(token, `
        ${breadcrumbs([{ label: 'Ränge' }])}
        <div class="page-head">
          <div class="page-head-main">
            <span class="forum-icon tint-violet">${icon('shield')}</span>
            <div><h1>Ränge</h1><p>Ränge anlegen, Farbverläufe anpassen und Mitgliedern zuweisen.</p></div>
          </div>
        </div>
        <div class="layout">
          <div class="content-col">
            <section class="panel">
              <header class="panel-head"><h2>Vorhandene Ränge</h2><span class="panel-meta">${roles.length} Ränge</span></header>
              <div class="role-list">
                ${roles.map(role => `<div class="role-row">
                  <div class="role-row-main">${roleBadge(role)}<span class="role-hex">${role.colors.join(' · ')}</span></div>
                  <div class="role-row-actions">
                    <button type="button" class="btn btn-ghost btn-sm" data-role-edit="${role.id}">Bearbeiten</button>
                    ${role.isOwner ? '' : `<button type="button" class="btn btn-ghost btn-sm" data-role-delete="${role.id}">Löschen</button>`}
                  </div>
                </div>`).join('')}
              </div>
            </section>

            <section class="panel" id="roleEditor">
              <header class="panel-head"><h2 id="roleEditorTitle">Neuen Rang anlegen</h2></header>
              <form class="role-form" id="roleForm">
                <input type="hidden" name="roleId" value="">
                <div class="alert" id="roleError" hidden></div>
                <div class="role-form-grid">
                  <label class="field"><span>Name</span><input name="name" maxlength="24" minlength="2" placeholder="z. B. Administrator" required></label>
                  <label class="field"><span>Winkel</span><input name="angle" type="number" min="0" max="360" step="5" value="100"></label>
                </div>
                <div class="field">
                  <span>Farbverlauf (2–5 Farben)</span>
                  <div class="color-list" id="colorList"></div>
                  <button type="button" class="btn btn-ghost btn-sm" data-color-add>Farbe hinzufügen</button>
                </div>
                <div class="role-preview"><span class="field-label">Vorschau</span><span id="rolePreview"></span></div>
                <div class="modal-actions"><button class="btn btn-primary" type="submit" id="roleSubmit">Speichern</button></div>
              </form>
            </section>
          </div>
          ${sidebar(side)}
        </div>`);

      fillRoleForm(null);
    } catch (error) {
      failView(token, error);
    }
  }

  async function submitRole(form) {
    const errorBox = document.getElementById('roleError');
    const submit = document.getElementById('roleSubmit');
    if (errorBox) errorBox.hidden = true;
    if (submit) { submit.disabled = true; submit.textContent = 'Bitte warten …'; }

    try {
      const id = form.querySelector('[name="roleId"]').value;
      const payload = {
        name: form.querySelector('[name="name"]').value.trim(),
        angle: Number(form.querySelector('[name="angle"]').value),
        colors: collectRoleColors()
      };
      if (id) payload.id = Number(id);
      const result = await api('/forum?action=role-save', { method: 'POST', body: payload });
      roleCache = result.roles;
      toast(id ? 'Rang aktualisiert.' : 'Rang angelegt.');
      await showRoles();
    } catch (error) {
      if (errorBox) { errorBox.textContent = error.message; errorBox.hidden = false; }
      if (submit) { submit.disabled = false; submit.textContent = 'Speichern'; }
    }
  }

  async function removeRole(id) {
    const role = roleCache.find(entry => entry.id === id);
    if (!role) return;
    if (!window.confirm(`Rang „${role.name}“ löschen? Mitglieder mit diesem Rang bekommen „Mitglied“.`)) return;
    try {
      await api('/forum?action=role-delete', { method: 'POST', body: { id } });
      toast('Rang gelöscht.');
      await showRoles();
    } catch (error) {
      toast(error.message);
    }
  }

  async function showMembers() {
    if (!databaseReady) return renderSetup();
    const token = startView('Mitglieder');
    try {
      const [{ members }, side] = await Promise.all([api('/forum?action=members'), loadSidebar()]);
      const canManage = !!(me && me.isOwner);
      const allRoles = canManage ? (await api('/forum?action=roles')).roles : [];
      finishView(token, `
        ${breadcrumbs([{ label: 'Mitglieder' }])}
        <div class="page-head">
          <div class="page-head-main">
            <span class="forum-icon tint-blue">${icon('users')}</span>
            <div><h1>Mitglieder</h1><p>Alle registrierten Konten der Community.</p></div>
          </div>
        </div>
        <div class="layout">
          <div class="content-col">
            <section class="panel">
              <header class="panel-head"><h2>Mitgliederliste</h2><span class="panel-meta">${members.length} Mitglieder</span></header>
              ${members.length ? `<div class="member-grid">
                ${members.map(member => `<div class="member-card">
                  ${avatar(member.username)}
                  <div class="member-info">
                    <b>${esc(member.username)}</b>
                    <span>Dabei seit ${fmtMonth(member.created_at)}</span>
                  </div>
                  <div class="member-role">
                    ${roleBadge(member)}
                    ${canManage && !member.role_owner
                      ? `<select class="role-select" data-member-role="${member.id}" aria-label="Rang von ${esc(member.username)}">
                          ${allRoles.filter(role => !role.isOwner).map(role => `<option value="${role.id}"${role.id === member.role_id ? ' selected' : ''}>${esc(role.name)}</option>`).join('')}
                        </select>`
                      : ''}
                  </div>
                  <div class="member-meta"><b>${member.posts}</b><span>Beiträge</span></div>
                </div>`).join('')}
              </div>` : `<div class="empty-state">${icon('users')}<b>Noch keine Mitglieder</b><p>Registriere dich als Erste/r.</p></div>`}
            </section>
          </div>
          ${sidebar(side)}
        </div>`);
    } catch (error) {
      failView(token, error);
    }
  }

  async function showSearch(query) {
    if (!databaseReady) return renderSetup();
    const token = startView('Suche');
    try {
      const data = query ? await api(`/forum?action=search&q=${encodeURIComponent(query)}`) : { results: [], query: '' };
      const side = await loadSidebar();
      finishView(token, `
        ${breadcrumbs([{ label: 'Suche' }])}
        <div class="page-head">
          <div class="page-head-main">
            <span class="forum-icon tint-violet">${icon('search')}</span>
            <div><h1>Suche</h1><p>Durchsuche Titel und Beiträge des Forums.</p></div>
          </div>
        </div>
        <div class="layout">
          <div class="content-col">
            <section class="panel">
              <div class="search-head">
                <form id="pageSearchForm">
                  <label class="field"><span>Suchbegriff</span>
                    <input name="q" value="${esc(query)}" placeholder="z. B. Bewerbung, Garage, Regelwerk" required>
                  </label>
                </form>
              </div>
              <div class="search-count">${query ? `${data.results.length} Treffer für „${esc(query)}“` : 'Bitte gib einen Suchbegriff ein.'}</div>
              ${data.results.length ? `<div class="result-list">
                ${data.results.map(result => `<a class="result-row" href="#/thread/${result.id}">
                  <div class="result-top">${esc(result.category)} · ${fmtTime(result.created_at)}</div>
                  <div class="result-title">${esc(result.title)}</div>
                  <div class="result-snippet">${highlight(snippet(result.snippet || '', 160), query)}</div>
                </a>`).join('')}
              </div>` : (query ? `<div class="empty-state">${icon('search')}<b>Keine Treffer</b><p>Versuche es mit einem anderen Begriff.</p></div>` : '')}
            </section>
          </div>
          ${sidebar(side)}
        </div>`);
    } catch (error) {
      failView(token, error);
    }
  }

  function snippet(text, length) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    return clean.length > length ? `${clean.slice(0, length)}…` : clean;
  }

  /* ---------------- Aktionen ---------------- */

  async function toggleLike(button) {
    if (!me) {
      openAuth('login', () => toggleLike(button));
      return;
    }
    const postId = button.dataset.like;
    button.disabled = true;
    try {
      const result = await api('/forum?action=like', { method: 'POST', body: { postId } });
      button.classList.toggle('is-liked', result.liked);
      button.setAttribute('aria-pressed', result.liked ? 'true' : 'false');
      const count = button.querySelector('.like-count');
      if (count) count.textContent = result.likes;
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
    }
  }

  function quotePost(button) {
    if (!me) {
      openAuth('login', () => router());
      return;
    }
    const post = button.closest('.post');
    const content = post ? post.querySelector('.post-content') : null;
    const textarea = document.getElementById('replyText');
    if (!content || !textarea) return;
    const excerpt = content.textContent.replace(/\s+/g, ' ').trim().slice(0, 220);
    const author = button.dataset.author || 'Beitrag';
    textarea.value = `**${author} schrieb:**\n> ${excerpt}\n\n`;
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    textarea.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function submitReply(form) {
    const threadId = form.dataset.thread;
    const textarea = form.querySelector('textarea');
    const content = textarea.value.trim();
    if (content.length < 2) {
      toast('Bitte schreibe eine Antwort.');
      textarea.focus();
      return;
    }
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await api('/forum?action=reply', { method: 'POST', body: { threadId, content } });
      sidebarCache = null;
      toast('Antwort veröffentlicht.');
      showThread(threadId);
      window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
    } catch (error) {
      toast(error.message);
      button.disabled = false;
    }
  }

  async function submitNewThread(form) {
    const data = {
      title: form.querySelector('[name="title"]').value.trim(),
      categoryId: form.querySelector('[name="categoryId"]').value,
      prefix: form.querySelector('[name="prefix"]').value,
      content: form.querySelector('[name="content"]').value.trim()
    };
    if (data.title.length < 5) {
      toast('Der Titel braucht mindestens 5 Zeichen.');
      return;
    }
    if (data.content.length < 5) {
      toast('Der Beitrag braucht mindestens 5 Zeichen.');
      return;
    }
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const result = await api('/forum?action=create-thread', { method: 'POST', body: data });
      sidebarCache = null;
      toast('Thema erstellt.');
      go(`#/thread/${result.id}`);
    } catch (error) {
      toast(error.message);
      button.disabled = false;
    }
  }

  /* ---------------- Konto ---------------- */

  function openModal(html) {
    modalContent.innerHTML = html;
    modal.hidden = false;
    document.body.classList.add('modal-open');
    const firstInput = modalContent.querySelector('input, textarea, select');
    if (firstInput) setTimeout(() => firstInput.focus(), 40);
  }

  function closeModal() {
    modal.hidden = true;
    modalContent.innerHTML = '';
    document.body.classList.remove('modal-open');
  }

  function openAuth(mode = 'login', callback) {
    afterAuth = typeof callback === 'function' ? callback : null;
    openModal(`
      <div class="modal-head">
        <h2 id="modalTitle">Konto</h2>
        <button type="button" class="modal-close" data-close aria-label="Schließen">✕</button>
      </div>
      <div class="auth-tabs">
        <button type="button" class="auth-tab ${mode === 'login' ? 'is-active' : ''}" data-auth-tab="login">Anmelden</button>
        <button type="button" class="auth-tab ${mode === 'register' ? 'is-active' : ''}" data-auth-tab="register">Registrieren</button>
      </div>
      <form class="modal-body auth-form" id="authForm" data-mode="${mode}">
        <div class="alert" id="authError" hidden></div>
        <label class="field"><span>${mode === 'login' ? 'E-Mail oder Anzeigename' : 'Anzeigename'}</span>
          <input name="username" id="authUsername" maxlength="60" minlength="3" autocomplete="username" placeholder="${mode === 'login' ? 'E-Mail oder Forenname' : 'z. B. Max Mustermann'}" required>
        </label>
        <label class="field" id="authEmailField"${mode === 'register' ? '' : ' hidden'}><span>E-Mail (optional)</span>
          <input name="email" id="authEmail" type="email" autocomplete="email" placeholder="name@beispiel.de">
        </label>
        <label class="field"><span>Passwort</span>
          <input name="password" id="authPassword" type="password" minlength="${mode === 'login' ? 6 : 8}" autocomplete="${mode === 'login' ? 'current-password' : 'new-password'}" placeholder="${mode === 'login' ? 'Dein Passwort' : 'Mindestens 8 Zeichen'}" required>
        </label>
        <p class="auth-hint" id="authHint">${mode === 'login'
          ? 'Melde dich mit E-Mail oder Anzeigenamen und Passwort an.'
          : 'Wähle einen Anzeigenamen und ein Passwort – fertig.'}</p>
        <div class="modal-actions">
          <button class="btn btn-primary" type="submit" id="authSubmit">${mode === 'login' ? 'Anmelden' : 'Konto erstellen'}</button>
        </div>
      </form>
    `);
  }

  function setAuthMode(mode) {
    const form = document.getElementById('authForm');
    if (!form) return;
    form.dataset.mode = mode;
    document.querySelectorAll('[data-auth-tab]').forEach(tab => {
      tab.classList.toggle('is-active', tab.dataset.authTab === mode);
    });
    const submit = document.getElementById('authSubmit');
    const hint = document.getElementById('authHint');
    const name = document.getElementById('authUsername');
    const password = document.getElementById('authPassword');
    const label = name && name.closest('label');
    const errorBox = document.getElementById('authError');
    if (submit) submit.textContent = mode === 'login' ? 'Anmelden' : 'Konto erstellen';
    if (hint) hint.textContent = mode === 'login'
      ? 'Melde dich mit E-Mail oder Anzeigenamen und Passwort an.'
      : 'Wähle einen Anzeigenamen und ein Passwort – fertig.';
    if (name) {
      name.maxLength = mode === 'login' ? 60 : 24;
      name.placeholder = mode === 'login' ? 'E-Mail oder Forenname' : 'z. B. Max Mustermann';
    }
    if (label) {
      const text = label.querySelector('span');
      if (text) text.textContent = mode === 'login' ? 'E-Mail oder Anzeigename' : 'Anzeigename';
    }
    const emailField = document.getElementById('authEmailField');
    if (emailField) emailField.hidden = mode !== 'register';
    if (password) {
      password.autocomplete = mode === 'login' ? 'current-password' : 'new-password';
      password.minLength = mode === 'login' ? 6 : 8;
      password.placeholder = mode === 'login' ? 'Dein Passwort' : 'Mindestens 8 Zeichen';
    }
    if (errorBox) errorBox.hidden = true;
  }

  function openAccount() {
    if (!me) { openAuth('login'); return; }
    openModal(`
      <div class="modal-head">
        <h2 id="modalTitle">Dein Konto</h2>
        <button type="button" class="modal-close" data-close aria-label="Schließen">✕</button>
      </div>
      <div class="modal-body">
        <div class="account-row">
          ${avatar(me.username, 'lg')}
          <div><b>${esc(me.username)}</b><div class="account-tag">${roleBadge(me)}</div><span>dabei seit ${fmtMonth(me.created_at)}</span></div>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" data-logout>Abmelden</button>
          <button type="button" class="btn btn-primary" data-close>Schließen</button>
        </div>
      </div>
    `);
  }

  function syncUserChip() {
    const chip = document.getElementById('userChip');
    const nameEl = document.getElementById('userName');
    const avatarEl = document.getElementById('userAvatar');
    if (!chip || !nameEl || !avatarEl) return;
    const rolesNav = document.getElementById('navRoles');
    if (rolesNav) rolesNav.hidden = !(me && me.isOwner);
    if (me) {
      nameEl.textContent = me.username;
      avatarEl.textContent = me.username.trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
      avatarEl.style.setProperty('--h', hueOf(me.username));
      chip.setAttribute('aria-label', `Konto von ${me.username}`);
    } else {
      nameEl.textContent = 'Anmelden';
      avatarEl.textContent = '?';
      avatarEl.style.setProperty('--h', 330);
      chip.setAttribute('aria-label', 'Anmelden');
    }
  }

  async function submitAuth(form) {
    const mode = form.dataset.mode === 'register' ? 'register' : 'login';
    const username = form.querySelector('[name="username"]').value.trim();
    const password = form.querySelector('[name="password"]').value;
    const emailInput = form.querySelector('[name="email"]');
    const email = emailInput ? emailInput.value.trim() : '';
    const errorBox = document.getElementById('authError');
    const submit = document.getElementById('authSubmit');
    if (errorBox) errorBox.hidden = true;
    if (submit) { submit.disabled = true; submit.textContent = 'Bitte warten …'; }

    try {
      const payload = { username, password };
      if (mode === 'register' && email) payload.email = email;
      const result = await api(`/auth?action=${mode}`, { method: 'POST', body: payload });
      me = result.user;
      sidebarCache = null;
      syncUserChip();
      closeModal();
      toast(mode === 'register' ? `Konto erstellt – willkommen, ${me.username}.` : `Willkommen zurück, ${me.username}.`);
      const callback = afterAuth;
      afterAuth = null;
      if (callback) callback(); else router();
    } catch (error) {
      if (errorBox) {
        errorBox.textContent = error.message;
        errorBox.hidden = false;
      }
      if (submit) {
        submit.disabled = false;
        submit.textContent = mode === 'login' ? 'Anmelden' : 'Konto erstellen';
      }
    }
  }

  async function logout() {
    try {
      await api('/auth?action=logout', { method: 'POST' });
    } catch (error) {
      /* Sitzung ist auch lokal beendet */
    }
    me = null;
    sidebarCache = null;
    closeModal();
    syncUserChip();
    toast('Du bist abgemeldet.');
    router();
  }

  /* ---------------- Toast ---------------- */

  let toastTimer = null;
  function toast(message) {
    toastEl.textContent = message;
    toastEl.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('on'), 3200);
  }

  /* ---------------- Routing ---------------- */

  function router() {
    if (!databaseReady) {
      renderSetup();
      return;
    }
    const raw = location.hash.replace(/^#\/?/, '');
    const parts = raw.split('/');
    const head = parts[0];
    const param = decodeURIComponent(parts.slice(1).join('/'));

    switch (head) {
      case '': showHome(); break;
      case 'forum': showForum(param); break;
      case 'thread': showThread(param); break;
      case 'new': showNewThread(param || 'support'); break;
      case 'members': showMembers(); break;
      case 'roles': showRoles(); break;
      case 'latest': showLatest(); break;
      case 'search': showSearch(param); break;
      default: showHome();
    }

    const navKey = head === 'forum' || head === 'thread' || head === 'new' ? 'forum' : (head || 'home');
    const rolesNav = document.getElementById('navRoles');
    if (rolesNav && rolesNav.hidden && navKey === 'roles') showHome();
    document.querySelectorAll('.nav-link').forEach(link => {
      link.classList.toggle('is-active', link.dataset.nav === navKey);
    });
    syncUserChip();
  }

  const go = hash => { location.hash = hash; };

  /* ---------------- Ereignisse ---------------- */

  document.addEventListener('click', event => {
    const row = event.target.closest('[data-href]');
    if (row && !event.target.closest('a, button')) {
      go(row.dataset.href);
      return;
    }

    if (event.target.closest('[data-close]')) { afterAuth = null; closeModal(); return; }

    const tab = event.target.closest('[data-auth-tab]');
    if (tab) { setAuthMode(tab.dataset.authTab); return; }

    if (event.target.closest('.js-auth')) { openAuth('register'); return; }

    if (event.target.closest('[data-retry]')) { router(); return; }

    if (event.target.closest('[data-logout]')) { logout(); return; }

    const like = event.target.closest('[data-like]');
    if (like) { toggleLike(like); return; }

    const quote = event.target.closest('[data-quote]');
    if (quote) { quotePost(quote); return; }

    const roleEdit = event.target.closest('[data-role-edit]');
    if (roleEdit) {
      const role = roleCache.find(entry => entry.id === Number(roleEdit.dataset.roleEdit));
      if (role) {
        fillRoleForm(role);
        const editor = document.getElementById('roleEditor');
        if (editor) editor.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      return;
    }

    const roleDelete = event.target.closest('[data-role-delete]');
    if (roleDelete) { removeRole(Number(roleDelete.dataset.roleDelete)); return; }

    if (event.target.closest('[data-color-add]')) { addColorItem('#ff2e93'); return; }

    const colorRemove = event.target.closest('[data-color-remove]');
    if (colorRemove) {
      const list = document.getElementById('colorList');
      if (list && list.children.length > 2) {
        colorRemove.closest('.color-item').remove();
        updateRolePreview();
      } else {
        toast('Mindestens zwei Farben sind nötig.');
      }
      return;
    }

    if (event.target.closest('#userChip')) {
      me ? openAccount() : openAuth('login');
    }
  });

  document.addEventListener('keydown', event => {
    if (event.target.closest('[data-href]') && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      go(event.target.closest('[data-href]').dataset.href);
      return;
    }
    if (event.key === 'Escape' && !modal.hidden) { afterAuth = null; closeModal(); return; }
    if (event.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(event.target.tagName)) {
      event.preventDefault();
      const input = document.getElementById('searchInput');
      if (input) input.focus();
    }
  });

  document.addEventListener('submit', async event => {
    const form = event.target;

    if (form.id === 'searchForm' || form.id === 'pageSearchForm') {
      event.preventDefault();
      const query = form.querySelector('[name="q"]').value.trim();
      if (!query) { toast('Bitte gib einen Suchbegriff ein.'); return; }
      const headerInput = document.getElementById('searchInput');
      if (headerInput) headerInput.value = query;
      go(`#/search/${encodeURIComponent(query)}`);
      return;
    }

    if (form.id === 'roleForm') {
      event.preventDefault();
      await submitRole(form);
      return;
    }

    if (form.id === 'authForm') {
      event.preventDefault();
      await submitAuth(form);
      return;
    }

    if (form.id === 'replyForm') {
      event.preventDefault();
      await submitReply(form);
      return;
    }

    if (form.id === 'newThreadForm') {
      event.preventDefault();
      await submitNewThread(form);
    }
  });

  document.addEventListener('input', event => {
    if (event.target.closest('#roleForm')) updateRolePreview();
  });

  document.addEventListener('change', async event => {
    const select = event.target.closest('[data-member-role]');
    if (!select) return;
    try {
      await api('/forum?action=member-role', {
        method: 'POST',
        body: { userId: Number(select.dataset.memberRole), roleId: Number(select.value) }
      });
      toast('Rang aktualisiert.');
      router();
    } catch (error) {
      toast(error.message);
      router();
    }
  });

  window.addEventListener('hashchange', router);

  /* ---------------- Start ---------------- */

  async function boot() {
    try {
      const health = await api('/health');
      databaseReady = !!health.database;
    } catch (error) {
      databaseReady = false;
    }

    if (databaseReady) {
      try {
        const result = await api('/auth?action=me');
        me = result.user;
      } catch (error) {
        me = null;
      }
    }

    syncUserChip();
    router();
  }

  boot();
})();

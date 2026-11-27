'use strict';
/*
  Press Ghana: a small news site with a private editor and public comments.
  No npm packages. Needs Node 22.13 or newer (uses the built-in SQLite).
*/
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SITE_URL = (process.env.SITE_URL || '').replace(/\/+$/, '');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SECRET = process.env.SESSION_SECRET ||
  crypto.createHash('sha256').update('press-ghana:' + ADMIN_PASSWORD).digest('hex');
const SITE_NAME = 'Press Ghana';
const TAGLINE = 'Informing Ghana, Inspiring Change';
const CATS = ['Politics', 'Business', 'Sports', 'Africa', 'Entertainment', 'Development', 'Features'];
const GRAD = {
  Politics: ['#0b1630', '#2a3f86'], Business: ['#064d2b', '#13a063'], Sports: ['#8e0d12', '#e0383f'],
  Africa: ['#5a3a00', '#d49a1a'], Entertainment: ['#4a1a5a', '#a14ab8'], Development: ['#064a5f', '#25a2c4'],
  Features: ['#7a2e00', '#e0701f']
};
const SESSION_DAYS = 14;
const PAGE_SIZE = 12;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'pressghana.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL,
    category TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT 'Press Ghana Desk',
    images TEXT NOT NULL DEFAULT '[]',
    pick INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS posts_created ON posts(created_at DESC);
  CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comments_post ON comments(post_id, created_at);
`);

/* ---------- helpers ---------- */
const e = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const slugify = t => String(t).toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 70).replace(/^-|-$/g, '') || 'story';
function uniqueSlug(title) {
  const base = slugify(title); let s = base, n = 2;
  while (db.prepare('SELECT 1 FROM posts WHERE slug = ?').get(s)) s = base + '-' + n++;
  return s;
}
const FILE_RE = /^[a-f0-9]{32}\.(jpg|png|webp|gif)$/;
function imgs(p) {
  try { return JSON.parse(p.images || '[]').filter(i => i && FILE_RE.test(i.f)).map(i => ({ f: i.f, cap: String(i.cap || '').slice(0, 160) })); }
  catch { return []; }
}
function ago(ts) {
  const m = (Date.now() - ts) / 60000;
  if (m < 1) return 'Just now';
  if (m < 60) return Math.round(m) + ' min ago';
  if (m < 1440) return Math.round(m / 60) + ' hr ago';
  if (m < 10080) return Math.round(m / 1440) + ' days ago';
  return dateShort(ts);
}
const dateShort = ts => new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Accra' });
const dateLong = ts => new Date(ts).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Accra' });
const hmac = s => crypto.createHmac('sha256', SECRET).update(s).digest('hex');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const sha = s => crypto.createHash('sha256').update(String(s)).digest();

/* ---------- sessions and rate limits ---------- */
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
function makeSession() { const exp = Date.now() + SESSION_DAYS * 864e5; return exp + '.' + hmac('s:' + exp); }
function sessionValue(req) {
  const v = parseCookies(req).pg_session; if (!v) return null;
  const [exp, sig] = v.split('.');
  if (!exp || !sig || !safeEq(sig, hmac('s:' + exp)) || Number(exp) < Date.now()) return null;
  return v;
}
const csrfFor = sv => hmac('c:' + sv);
function isHttps(req) { return (req.headers['x-forwarded-proto'] || '').split(',')[0] === 'https' || SITE_URL.startsWith('https://'); }
function setCookie(res, req, value, maxAge) {
  res.setHeader('Set-Cookie', `pg_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`);
}
function clientIp(req) { return String((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'x'); }
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now(); const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr); return false;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some(t => now - t < 3600e3)) hits.delete(k); }, 600e3).unref();

/* ---------- http plumbing ---------- */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readForm(req, limit = 300e3) { return Object.fromEntries(new URLSearchParams((await readBody(req, limit)).toString('utf8'))); }
function send(res, status, body, type = 'text/html; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'", ...extra });
  res.end(body);
}
const redirect = (res, to, extra = {}) => { res.writeHead(303, { Location: to, ...extra }); res.end(); };
function baseUrl(req) { return SITE_URL || `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}`; }
const MIME = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
function sendFile(res, file, cache) {
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, notFoundPage());
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
    res.end(buf);
  });
}
function sniffImage(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'webp';
  if (buf.slice(0, 3).toString() === 'GIF') return 'gif';
  return null;
}

/* ---------- page pieces ---------- */
const glyph = c => e(c.slice(0, 2).toUpperCase());
function art(p) {
  const im = imgs(p)[0], g = GRAD[p.category] || GRAD.Politics;
  return `<div class="art${im ? ' has-img' : ''}" style="--a:${g[0]};--b:${g[1]}">${im ? `<img src="/uploads/${im.f}" alt="" loading="lazy">` : ''}<span class="glyph">${glyph(p.category)}</span></div>`;
}
const tag = c => `<span class="tag" data-c="${e(c)}">${e(c)}</span>`;
const meta = p => `<span class="meta"><span>${e(p.author)}</span><span>${ago(p.created_at)}</span>${p.cc ? `<span>${p.cc} ${p.cc === 1 ? 'comment' : 'comments'}</span>` : ''}</span>`;
const link = p => `/post/${e(p.slug)}`;
const LIST_SQL = 'SELECT p.*, (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS cc FROM posts p';

function sidebar(extraPosts) {
  const picks = db.prepare('SELECT slug,title FROM posts WHERE pick = 1 ORDER BY created_at DESC LIMIT 5').all();
  const list = picks.length ? picks : db.prepare('SELECT slug,title FROM posts ORDER BY created_at DESC LIMIT 5').all();
  const soc = [['SOCIAL_FACEBOOK', 'Facebook', 's-fb', 'Follow'], ['SOCIAL_X', 'X', 's-x', 'Follow'], ['SOCIAL_YOUTUBE', 'YouTube', 's-yt', 'Watch'], ['SOCIAL_WHATSAPP', 'WhatsApp', 's-wa', 'Join']]
    .filter(s => /^https:\/\//.test(process.env[s[0]] || ''))
    .map(s => `<a class="${s[2]}" href="${e(process.env[s[0]])}" target="_blank" rel="noopener">${s[1]} <small>${s[3]}</small></a>`).join('');
  return `<aside>
    ${soc ? `<div class="box"><h4>Stay connected</h4><div class="social">${soc}</div></div>` : ''}
    <div class="box"><h4>Editor's picks</h4><ol class="most">${list.map(p => `<li><a href="/post/${e(p.slug)}">${e(p.title)}</a></li>`).join('') || '<li>No stories yet.</li>'}</ol></div>
    <div class="box"><h4>About ${SITE_NAME}</h4><p>News, analysis, features and development reporting from across Ghana.</p></div>
  </aside>`;
}

function layout(ctx, o) {
  const latest = db.prepare('SELECT slug,title FROM posts ORDER BY created_at DESC LIMIT 6').all();
  const title = o.title ? `${o.title} | ${SITE_NAME}` : `${SITE_NAME} | ${TAGLINE}`;
  const desc = o.desc || 'News, analysis, features and development reporting from across Ghana.';
  const url = o.path ? baseUrl(ctx.req) + o.path : '';
  const nav = ['<a href="/"' + (o.nav === 'home' ? ' aria-current="page"' : '') + '>Home</a>']
    .concat(CATS.map(c => `<a href="/section/${c.toLowerCase()}"${o.nav === c ? ' aria-current="page"' : ''}>${c}</a>`)).join('');
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${e(title)}</title>
<meta name="description" content="${e(desc)}">
${url ? `<link rel="canonical" href="${e(url)}">` : ''}
<meta property="og:site_name" content="${SITE_NAME}"><meta property="og:title" content="${e(o.title || SITE_NAME)}"><meta property="og:description" content="${e(desc)}"><meta property="og:type" content="${o.og || 'website'}">
${url ? `<meta property="og:url" content="${e(url)}">` : ''}${o.image ? `<meta property="og:image" content="${e(baseUrl(ctx.req) + '/uploads/' + o.image)}"><meta name="twitter:card" content="summary_large_image">` : ''}
<link rel="alternate" type="application/rss+xml" title="${SITE_NAME}" href="/feed.xml">
<link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:ital,wght@0,600;0,700;0,800;1,800&family=Inter:wght@400;500;600&display=swap">
<link rel="stylesheet" href="/static/style.css">
</head><body>
<div class="flagbar"></div>
<div class="wrap">
  <div class="topbar"><span>${dateLong(Date.now())} · Accra</span>
    <nav>${ctx.admin ? '<a href="/admin">Dashboard</a><a href="/admin/new">Write a story</a>' : ''}<a href="/feed.xml">RSS</a><button type="button" id="themeBtn" class="linkbtn" aria-label="Switch light or dark theme">Theme</button></nav></div>
  <header class="mast">
    <a class="logo" href="/" aria-label="${SITE_NAME} home"><span class="logo-mark" aria-hidden="true"><i>★</i></span>
      <span class="logo-text"><span class="logo-word"><b>PRESS</b><span>GHANA</span></span><small>...${TAGLINE}</small></span></a>
    ${ctx.admin ? '<a class="btn" href="/admin/new">✎ Write a story</a>' : ''}
  </header>
  <nav class="catnav" aria-label="Sections">${nav}</nav>
  ${latest.length ? `<div class="ticker" aria-label="Latest headlines"><b>Latest</b><div class="track"><div class="roll">${latest.map(p => `<a href="/post/${e(p.slug)}">${e(p.title)}</a>`).join('')}</div></div></div>` : ''}
  ${o.body}
</div>
<footer><div class="wrap fgrid">
  <div><h5>${SITE_NAME}</h5><p>...${TAGLINE}. News, analysis, features and development.</p></div>
  <div><h5>Sections</h5>${CATS.slice(0, 4).map(c => `<a href="/section/${c.toLowerCase()}">${c}</a>`).join('')}</div>
  <div><h5>Newsroom</h5><a href="/feed.xml">RSS feed</a>${ctx.admin ? '<form method="post" action="/admin/logout"><input type="hidden" name="csrf" value="' + ctx.csrf + '"><button class="linkbtn foot" type="submit">Sign out</button></form>' : '<a href="/admin/login">Editor sign in</a>'}</div>
  <div class="fine">© ${new Date().getFullYear()} ${SITE_NAME}. All rights reserved.</div>
</div></footer>
<script src="/static/site.js" defer></script>${o.scripts || ''}
</body></html>`;
}
function notFoundPage() { return `<!doctype html><meta charset="utf-8"><title>Not found</title><body style="font-family:system-ui;padding:2rem"><h1>Page not found</h1><p><a href="/">Back to ${SITE_NAME}</a></p>`; }

function homePage(ctx, { cat, page }) {
  const where = cat ? 'WHERE p.category = ?' : '';
  const args = cat ? [cat] : [];
  const total = db.prepare(`SELECT COUNT(*) n FROM posts p ${where}`).get(...args).n;
  const rows = db.prepare(`${LIST_SQL} ${where} ORDER BY p.created_at DESC LIMIT ? OFFSET ?`).all(...args, 4 + PAGE_SIZE, (page - 1) * PAGE_SIZE + (page > 1 ? 4 : 0));
  const first = page === 1;
  const hero = first ? rows.slice(0, 4) : [];
  const feed = first ? rows.slice(4) : rows;
  let h = '';
  if (first && hero.length) {
    const L = hero[0];
    h += `<section class="hero"><a class="lead" href="${link(L)}">${art(L)}<div class="txt">${tag(L.category)}<h1>${e(L.title)}</h1><p>${e(L.summary)}</p>${meta(L)}</div></a>
      <div class="side">${hero.slice(1).map(p => `<a class="card-s" href="${link(p)}">${art(p)}<div class="t">${tag(p.category)}<h3>${e(p.title)}</h3>${meta(p)}</div></a>`).join('')}</div></section>`;
  }
  const shown = (first ? Math.min(total, 4) : 0) + (first ? 0 : 0);
  const more = total > (first ? 4 + PAGE_SIZE : 4 + page * PAGE_SIZE);
  h += `<div class="main"><section><div class="sec-h"><h2>${cat ? e(cat) : 'Latest news'}</h2></div>
    <div class="feed">${feed.map(p => `<a class="row" href="${link(p)}">${art(p)}<div class="t">${tag(p.category)}<h3>${e(p.title)}</h3><p>${e(p.summary)}</p>${meta(p)}</div></a>`).join('') || (total ? '' : '<div class="empty">No stories here yet.</div>')}</div>
    <div class="pager">${page > 1 ? `<a class="btn ghost" href="${cat ? '/section/' + cat.toLowerCase() : '/'}?page=${page - 1}">← Newer</a>` : '<span></span>'}${more ? `<a class="btn ghost" href="${cat ? '/section/' + cat.toLowerCase() : '/'}?page=${page + 1}">Older →</a>` : ''}</div>
    </section>${sidebar()}</div>`;
  if (first && !cat) {
    const cols = ['Politics', 'Business', 'Sports'].map(c => {
      const l = db.prepare(`${LIST_SQL} WHERE p.category = ? ORDER BY p.created_at DESC LIMIT 3`).all(c);
      return `<div class="col"><div class="sec-h"><h2>${c}</h2></div><ul>${l.map(p => `<li><a href="${link(p)}"><h3>${e(p.title)}</h3>${meta(p)}</a></li>`).join('') || '<li class="empty">Nothing yet</li>'}</ul></div>`;
    }).join('');
    h += `<section class="cols">${cols}</section>`;
  }
  return layout(ctx, { title: cat || '', nav: cat || 'home', path: cat ? '/section/' + cat.toLowerCase() : '/', body: h, desc: cat ? `${cat} news from ${SITE_NAME}.` : '' });
}

function postPage(ctx, p, query) {
  const im = imgs(p);
  const paras = p.body.split(/\n\s*\n/).map(x => `<p>${e(x.trim()).replace(/\n/g, '<br>')}</p>`).join('');
  const comments = db.prepare('SELECT * FROM comments WHERE post_id = ? ORDER BY created_at ASC').all(p.id);
  const err = { name: 'Please enter your name.', text: 'Please write a comment.', links: 'Please keep links out of comments.', fast: 'That was too quick. Please try again.', rate: 'You are commenting too often. Please wait a few minutes.' }[query.cerr];
  const more = db.prepare('SELECT slug,title,category FROM posts WHERE id != ? ORDER BY created_at DESC LIMIT 5').all(p.id);
  const body = `<div class="main"><div class="col-main"><article class="article"><a class="back" href="/">← All stories</a>${tag(p.category)}<h1>${e(p.title)}</h1><p class="lede">${e(p.summary)}</p>
    <div class="meta"><span>By ${e(p.author)}</span><span>${dateLong(p.created_at)}</span></div>
    ${ctx.admin ? `<div class="owner-actions"><a class="btn ghost sm" href="/admin/edit/${p.id}">Edit story</a><form method="post" action="/admin/delete/${p.id}" data-confirm="Delete this story and its comments?"><input type="hidden" name="csrf" value="${ctx.csrf}"><button class="btn danger sm" type="submit">Delete story</button></form></div>` : ''}
    ${im[0] ? `<figure class="cover"><div class="frame"><img src="/uploads/${im[0].f}" alt="${e(im[0].cap || p.title)}"></div>${im[0].cap ? `<figcaption>${e(im[0].cap)}</figcaption>` : ''}</figure>` : ''}
    <div class="body">${paras}</div>
    ${im.length > 1 ? `<div class="gallery">${im.slice(1).map(i => `<figure><div class="frame"><img src="/uploads/${i.f}" alt="${e(i.cap || 'Story photo')}" loading="lazy"></div>${i.cap ? `<figcaption>${e(i.cap)}</figcaption>` : ''}</figure>`).join('')}</div>` : ''}
  </article>
  <section class="comments" id="comments"><h2>Comments${comments.length ? ` (${comments.length})` : ''}</h2>
    <div class="cl">${comments.map(c => `<div class="cm"><div class="av" aria-hidden="true">${e(c.name.trim().charAt(0).toUpperCase() || '?')}</div><div><div class="who"><b>${e(c.name)}</b><span>${ago(c.created_at)}</span></div><p>${e(c.body)}</p>
      ${ctx.admin ? `<form method="post" action="/admin/comment/${c.id}/delete" data-confirm="Delete this comment?"><input type="hidden" name="csrf" value="${ctx.csrf}"><input type="hidden" name="next" value="/post/${e(p.slug)}#comments"><button class="del" type="submit">Delete</button></form>` : ''}</div></div>`).join('') || '<div class="cnote">No comments yet. Be the first to share your view.</div>'}</div>
    <form class="cform" method="post" action="/post/${e(p.slug)}/comment">
      ${err ? `<div class="cerr" role="alert">${e(err)}</div>` : ''}
      <label>Name<input type="text" name="name" maxlength="40" required autocomplete="nickname"></label>
      <label>Comment<textarea name="body" maxlength="1000" required></textarea></label>
      <input type="text" name="website" class="hp" tabindex="-1" autocomplete="off" aria-hidden="true">
      <input type="hidden" name="t" value="${Date.now()}">
      <div class="row2"><span class="hint">Be respectful. Up to 1000 characters.</span><button class="btn sm" type="submit">Post comment</button></div>
    </form></section></div>
    <aside><div class="box"><h4>More stories</h4><ol class="most">${more.map(m => `<li><a href="/post/${e(m.slug)}">${e(m.title)}</a></li>`).join('')}</ol></div></aside></div>`;
  return layout(ctx, { title: p.title, desc: p.summary, image: im[0] && im[0].f, nav: p.category, path: '/post/' + p.slug, og: 'article', body });
}

/* ---------- admin pages ---------- */
function loginPage(ctx, msg) {
  return layout(ctx, { title: 'Editor sign in', body: `<div class="narrow"><h1 class="ph">Editor sign in</h1>
    ${!ADMIN_PASSWORD ? '<div class="cerr">No editor password is set. Set the ADMIN_PASSWORD setting on your server, then restart.</div>' : ''}
    ${msg ? `<div class="cerr" role="alert">${e(msg)}</div>` : ''}
    <form method="post" action="/admin/login" class="cform"><label>Password<input type="password" name="password" required autocomplete="current-password"></label><button class="btn" type="submit">Sign in</button></form></div>` });
}
function dashboard(ctx) {
  const rows = db.prepare(LIST_SQL + ' ORDER BY p.created_at DESC').all();
  return layout(ctx, { title: 'Dashboard', body: `<div class="narrow wide"><div class="dh"><h1 class="ph">Dashboard</h1><a class="btn" href="/admin/new">✎ Write a story</a></div>
    <div class="tbl">${rows.map(p => `<div class="trow"><div><a href="${link(p)}"><b>${e(p.title)}</b></a><div class="meta"><span>${e(p.category)}</span><span>${dateShort(p.created_at)}</span><span>${p.cc} comments</span></div></div>
      <div class="acts"><a class="btn ghost sm" href="/admin/edit/${p.id}">Edit</a><form method="post" action="/admin/delete/${p.id}" data-confirm="Delete this story and its comments?"><input type="hidden" name="csrf" value="${ctx.csrf}"><button class="btn danger sm" type="submit">Delete</button></form></div></div>`).join('') || '<div class="empty">No stories yet.</div>'}</div></div>` });
}
function editor(ctx, p, err) {
  const last = db.prepare('SELECT author FROM posts ORDER BY created_at DESC LIMIT 1').get();
  const v = p || { title: '', summary: '', body: '', category: 'Politics', author: (last && last.author) || '', pick: 0, images: '[]' };
  return layout(ctx, { title: p ? 'Edit story' : 'Write a story', scripts: '<script src="/static/admin.js" defer></script>', body: `<div class="narrow wide"><h1 class="ph">${p ? 'Edit story' : 'Write a story'}</h1>
    ${err ? `<div class="cerr" role="alert">${e(err)}</div>` : ''}
    <form method="post" action="/admin/save" class="cform ed" id="edForm" data-csrf="${ctx.csrf}">
      <input type="hidden" name="csrf" value="${ctx.csrf}">${p ? `<input type="hidden" name="id" value="${p.id}">` : ''}
      <label>Headline<input type="text" name="title" maxlength="140" required value="${e(v.title)}"></label>
      <div class="two"><label>Section<select name="category">${CATS.map(c => `<option${c === v.category ? ' selected' : ''}>${c}</option>`).join('')}</select></label>
      <label>Byline<input type="text" name="author" maxlength="60" value="${e(v.author)}" placeholder="Your name"></label></div>
      <label>Summary<input type="text" name="summary" maxlength="300" value="${e(v.summary)}" placeholder="One or two sentences that tell the story"></label>
      <label>Story<textarea name="body" required class="tall" placeholder="Write your story. Leave a blank line between paragraphs.">${e(v.body)}</textarea></label>
      <div><strong>Photos</strong><p class="hint">The first photo is the cover. Photos are resized before upload.</p>
        <div id="imgList" class="imgs"></div><input type="file" id="imgFile" accept="image/jpeg,image/png,image/webp,image/gif" multiple hidden>
        <button type="button" class="btn ghost sm" id="addImg">+ Add photos</button> <span class="hint" id="imgStatus" role="status"></span>
        <input type="hidden" name="images" id="imagesField" value="${e(JSON.stringify(imgs(v)))}"></div>
      <label class="check"><input type="checkbox" name="pick" value="1"${v.pick ? ' checked' : ''}> Add to Editor's picks</label>
      <div class="row2"><a class="btn ghost" href="/admin">Cancel</a><button class="btn" type="submit" id="saveBtn">${p ? 'Save changes' : 'Publish story'}</button></div>
    </form></div>` });
}

/* ---------- request handling ---------- */
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const sv = sessionValue(req);
  const ctx = { req, admin: !!sv, csrf: sv ? csrfFor(sv) : '' };
  const q = Object.fromEntries(url.searchParams);
  const m = req.method;
  const needAdmin = () => { if (!ctx.admin) { redirect(res, '/admin/login'); return false; } return true; };
  const csrfOk = f => ctx.admin && safeEq(f.csrf || '', ctx.csrf);

  if (m === 'GET' || m === 'HEAD') {
    if (p === '/') return send(res, 200, homePage(ctx, { page: Math.max(1, parseInt(q.page) || 1) }));
    let r;
    if ((r = p.match(/^\/section\/([a-z]+)$/))) {
      const cat = CATS.find(c => c.toLowerCase() === r[1]); if (!cat) return send(res, 404, notFoundPage());
      return send(res, 200, homePage(ctx, { cat, page: Math.max(1, parseInt(q.page) || 1) }));
    }
    if ((r = p.match(/^\/post\/([a-z0-9-]+)$/))) {
      const post = db.prepare('SELECT * FROM posts WHERE slug = ?').get(r[1]);
      return post ? send(res, 200, postPage(ctx, post, q)) : send(res, 404, notFoundPage());
    }
    if (p === '/feed.xml') {
      const base = baseUrl(req), rows = db.prepare('SELECT * FROM posts ORDER BY created_at DESC LIMIT 30').all();
      return send(res, 200, `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${SITE_NAME}</title><link>${e(base)}</link><description>${TAGLINE}</description>${rows.map(x => `<item><title>${e(x.title)}</title><link>${e(base)}/post/${e(x.slug)}</link><guid>${e(base)}/post/${e(x.slug)}</guid><pubDate>${new Date(x.created_at).toUTCString()}</pubDate><description>${e(x.summary)}</description></item>`).join('')}</channel></rss>`, 'application/rss+xml; charset=utf-8');
    }
    if (p === '/robots.txt') return send(res, 200, `User-agent: *\nDisallow: /admin\nSitemap: ${baseUrl(req)}/feed.xml\n`, 'text/plain');
    if ((r = p.match(/^\/static\/([\w.-]+)$/))) return sendFile(res, path.join(PUBLIC_DIR, r[1]), 'public, max-age=300');
    if ((r = p.match(/^\/uploads\/([a-f0-9]{32}\.(?:jpg|png|webp|gif))$/))) return sendFile(res, path.join(UPLOAD_DIR, r[1]), 'public, max-age=31536000, immutable');
    if (p === '/admin/login') return ctx.admin ? redirect(res, '/admin') : send(res, 200, loginPage(ctx, q.e ? 'Wrong password.' : ''));
    if (p === '/admin') return needAdmin() && send(res, 200, dashboard(ctx));
    if (p === '/admin/new') return needAdmin() && send(res, 200, editor(ctx, null, q.e));
    if ((r = p.match(/^\/admin\/edit\/(\d+)$/))) {
      if (!needAdmin()) return;
      const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(Number(r[1]));
      return post ? send(res, 200, editor(ctx, post, q.e)) : send(res, 404, notFoundPage());
    }
    return send(res, 404, notFoundPage());
  }

  if (m !== 'POST') return send(res, 405, 'Method not allowed', 'text/plain');

  if (p === '/admin/login') {
    const f = await readForm(req, 5e3);
    if (limited('login:' + clientIp(req), 8, 600e3)) return send(res, 429, loginPage(ctx, 'Too many attempts. Wait a few minutes.'));
    if (ADMIN_PASSWORD && crypto.timingSafeEqual(sha(f.password || ''), sha(ADMIN_PASSWORD))) {
      setCookie(res, req, makeSession(), SESSION_DAYS * 86400);
      return redirect(res, '/admin', res.getHeader('Set-Cookie') ? { 'Set-Cookie': res.getHeader('Set-Cookie') } : {});
    }
    return redirect(res, '/admin/login?e=1');
  }
  if (p === '/admin/logout') {
    const f = await readForm(req, 2e3); if (!csrfOk(f)) return redirect(res, '/');
    setCookie(res, req, '', 0); return redirect(res, '/', { 'Set-Cookie': res.getHeader('Set-Cookie') });
  }
  let r;
  if ((r = p.match(/^\/post\/([a-z0-9-]+)\/comment$/))) {
    const post = db.prepare('SELECT id,slug FROM posts WHERE slug = ?').get(r[1]); if (!post) return send(res, 404, notFoundPage());
    const f = await readForm(req, 20e3);
    const back = c => redirect(res, `/post/${post.slug}${c ? '?cerr=' + c : ''}#comments`);
    const name = String(f.name || '').replace(/\s+/g, ' ').trim().slice(0, 40), text = String(f.body || '').replace(/\r/g, '').trim().slice(0, 1000);
    if (f.website) return back('');
    const t = Number(f.t); if (!t || Date.now() - t < 3000) return back('fast');
    if (!name) return back('name'); if (!text) return back('text');
    if ((text.match(/https?:\/\/|www\./gi) || []).length > 1) return back('links');
    if (limited('c:' + clientIp(req), 5, 600e3)) return back('rate');
    db.prepare('INSERT INTO comments (post_id,name,body,created_at) VALUES (?,?,?,?)').run(post.id, name, text, Date.now());
    return back('');
  }

  if (!ctx.admin) return redirect(res, '/admin/login');

  if (p === '/admin/upload') {
    if (!safeEq(req.headers['x-csrf'] || '', ctx.csrf)) return send(res, 403, '{"error":"csrf"}', 'application/json');
    const buf = await readBody(req, 12e6), ext = sniffImage(buf);
    if (!ext) return send(res, 400, '{"error":"Use a JPG, PNG, WebP or GIF photo."}', 'application/json');
    const name = crypto.randomBytes(16).toString('hex') + '.' + ext;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
    return send(res, 200, JSON.stringify({ name }), 'application/json');
  }
  if (p === '/admin/save') {
    const f = await readForm(req, 400e3); if (!csrfOk(f)) return send(res, 403, 'Bad request', 'text/plain');
    const title = String(f.title || '').trim().slice(0, 140), body = String(f.body || '').replace(/\r/g, '').trim().slice(0, 60000);
    const back = msg => redirect(res, (f.id ? '/admin/edit/' + Number(f.id) : '/admin/new') + '?e=' + encodeURIComponent(msg));
    if (!title || !body) return back('A headline and story text are required.');
    const category = CATS.includes(f.category) ? f.category : 'Features';
    const author = String(f.author || '').trim().slice(0, 60) || 'Press Ghana Desk';
    const summary = String(f.summary || '').trim().slice(0, 300) || body.split('\n')[0].slice(0, 200);
    let images = []; try { images = JSON.parse(f.images || '[]'); } catch { }
    images = imgs({ images: JSON.stringify(Array.isArray(images) ? images.slice(0, 20) : []) });
    const pick = f.pick ? 1 : 0, now = Date.now();
    if (f.id) {
      const old = db.prepare('SELECT * FROM posts WHERE id = ?').get(Number(f.id)); if (!old) return send(res, 404, notFoundPage());
      db.prepare('UPDATE posts SET title=?,summary=?,body=?,category=?,author=?,images=?,pick=?,updated_at=? WHERE id=?').run(title, summary, body, category, author, JSON.stringify(images), pick, now, old.id);
      const kept = new Set(images.map(i => i.f));
      imgs(old).filter(i => !kept.has(i.f)).forEach(i => fs.rm(path.join(UPLOAD_DIR, i.f), () => { }));
      return redirect(res, '/post/' + old.slug);
    }
    const slug = uniqueSlug(title);
    db.prepare('INSERT INTO posts (slug,title,summary,body,category,author,images,pick,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(slug, title, summary, body, category, author, JSON.stringify(images), pick, now, now);
    return redirect(res, '/post/' + slug);
  }
  if ((r = p.match(/^\/admin\/delete\/(\d+)$/))) {
    const f = await readForm(req, 2e3); if (!csrfOk(f)) return send(res, 403, 'Bad request', 'text/plain');
    const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(Number(r[1]));
    if (post) {
      imgs(post).forEach(i => fs.rm(path.join(UPLOAD_DIR, i.f), () => { }));
      db.prepare('DELETE FROM comments WHERE post_id = ?').run(post.id); db.prepare('DELETE FROM posts WHERE id = ?').run(post.id);
    }
    return redirect(res, '/admin');
  }
  if ((r = p.match(/^\/admin\/comment\/(\d+)\/delete$/))) {
    const f = await readForm(req, 2e3); if (!csrfOk(f)) return send(res, 403, 'Bad request', 'text/plain');
    db.prepare('DELETE FROM comments WHERE id = ?').run(Number(r[1]));
    return redirect(res, /^\/post\/[a-z0-9-]+#comments$/.test(f.next || '') ? f.next : '/admin');
  }
  return send(res, 404, notFoundPage());
}

http.createServer((req, res) => {
  handle(req, res).catch(err => {
    console.error(err);
    if (!res.headersSent) send(res, err.status || 500, err.status === 413 ? 'Too large' : '<!doctype html><meta charset="utf-8"><title>Error</title><p>Something went wrong. Please try again.</p>', err.status === 413 ? 'text/plain' : 'text/html; charset=utf-8');
  });
}).listen(PORT, () => {
  console.log(`${SITE_NAME} running on port ${PORT}. Data folder: ${DATA_DIR}`);
  if (!ADMIN_PASSWORD) console.warn('ADMIN_PASSWORD is not set, so nobody can sign in to write stories.');
  if (!db.prepare('SELECT 1 FROM posts LIMIT 1').get() && process.env.SEED !== '0') {
    const now = Date.now();
    db.prepare('INSERT INTO posts (slug,title,summary,body,category,author,images,pick,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      'welcome-to-press-ghana', 'Welcome to Press Ghana', 'Your newsroom is live. Sign in as editor to write your first story.',
      'This is a sample story. Sign in from the footer link, open Write a story, and publish your own reporting. You can delete this story from the dashboard.\n\nReaders can leave comments under every story, and only you can publish, edit or delete.',
      'Features', 'Press Ghana Desk', '[]', 1, now, now);
  }
});

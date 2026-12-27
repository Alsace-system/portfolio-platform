import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, audit, getSetting, setSetting } from './db.mjs';
import {
  esc, safeUrl, validHandle, slugify, parseCookies, cookieHeader, nowIso, uuid,
  sha256, randomToken, sniffImage, stripImageMetadata, makeZip, RateLimiter,
  problem, json,
} from './util.mjs';
import {
  layout, flash, csrfField, renderPortfolio, renderWorkDetail, reportForm,
  visibilityOptions, publishVisibilityOptions,
  VISIBILITY_LABELS, WORK_VISIBILITY_LABELS,
} from './views.mjs';
import { pkcePair, discordAuthorizeUrl, discordCallback } from './auth.mjs';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const SESSION_MAX_AGE = 30 * 24 * 3600;
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const QUOTA = { works: 100, mediaCount: 500, mediaBytes: 500 * 1024 * 1024 };

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function defaultConfig(env = process.env) {
  const baseUrl = (env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  return {
    dataDir: env.DATA_DIR || './data',
    baseUrl,
    siteName: env.SITE_NAME || 'ポートフォリオ',
    termsVersion: env.TERMS_VERSION || '2026-12-18',
    discordClientId: env.DISCORD_CLIENT_ID || '',
    discordClientSecret: env.DISCORD_CLIENT_SECRET || '',
    discordGuildIds: (env.DISCORD_GUILD_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
    discordRedirectUri: env.DISCORD_REDIRECT_URI || `${baseUrl}/auth/callback/discord`,
    adminDiscordIds: (env.ADMIN_DISCORD_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
    registrationMode: env.REGISTRATION_MODE || 'open',
    inviteCodes: (env.INVITE_CODES || '').split(',').map((s) => s.trim()).filter(Boolean),
    allowDevLogin: env.ALLOW_DEV_LOGIN === '1',
    trustProxy: env.TRUST_PROXY === '1',
  };
}

export function createApp(config) {
  const db = openDb(config.dataDir);
  const limiter = new RateLimiter();
  const secureCookies = config.baseUrl.startsWith('https://');

  // ---------- helpers ----------
  const registrationMode = () => getSetting(db, 'registration_mode', config.registrationMode);
  const clientIp = (req) => (config.trustProxy && req.headers['x-forwarded-for']
    ? String(req.headers['x-forwarded-for']).split(',')[0].trim()
    : req.socket.remoteAddress || 'unknown');

  function ensureCsrf(ctx) {
    if (!ctx.cookies.csrf) {
      ctx.csrf = randomToken(24);
      ctx.setCookies.push(cookieHeader('csrf', ctx.csrf, { maxAge: SESSION_MAX_AGE, secure: secureCookies }));
    } else {
      ctx.csrf = ctx.cookies.csrf;
    }
    return ctx.csrf;
  }

  function send(ctx, status, body, contentType = 'text/html; charset=utf-8', extraHeaders = {}) {
    const headers = { 'content-type': contentType, ...extraHeaders };
    if (ctx.setCookies.length) headers['set-cookie'] = ctx.setCookies;
    ctx.res.writeHead(status, headers);
    ctx.res.end(body);
  }

  function page(ctx, title, body, opts = {}) {
    ensureCsrf(ctx);
    send(ctx, opts.status || 200, layout({
      title, body, user: ctx.user, csrf: ctx.csrf, siteName: config.siteName,
      noindex: opts.noindex, og: opts.og,
    }));
  }

  function redirect(ctx, location) {
    const headers = { location };
    if (ctx.setCookies.length) headers['set-cookie'] = ctx.setCookies;
    ctx.res.writeHead(303, headers);
    ctx.res.end();
  }

  function currentUser(ctx) {
    const token = ctx.cookies.session;
    if (!token) return null;
    const row = db.prepare(`
      SELECT u.*, s.id AS session_id, s.expires_at AS session_expires
      FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`).get(sha256(token));
    if (!row) return null;
    if (new Date(row.session_expires) < new Date()) {
      db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id);
      return null;
    }
    db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(nowIso(), row.session_id);
    return row;
  }

  function startSession(ctx, userId) {
    const token = randomToken(32);
    const expires = new Date(Date.now() + SESSION_MAX_AGE * 1000).toISOString();
    db.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at, user_agent) VALUES (?,?,?,?,?,?)')
      .run(sha256(token), userId, nowIso(), expires, nowIso(), String(ctx.req.headers['user-agent'] || '').slice(0, 300));
    ctx.setCookies.push(cookieHeader('session', token, { maxAge: SESSION_MAX_AGE, secure: secureCookies }));
  }

  function hasConsent(userId) {
    const rows = db.prepare('SELECT document FROM consents WHERE user_id = ? AND version = ?')
      .all(userId, config.termsVersion).map((r) => r.document);
    return rows.includes('terms') && rows.includes('privacy');
  }

  const portfolioOf = (userId) => db.prepare('SELECT * FROM portfolios WHERE user_id = ?').get(userId);
  const worksOf = (portfolioId) => db.prepare(
    'SELECT * FROM works WHERE portfolio_id = ? ORDER BY sort_order ASC, created_at ASC').all(portfolioId);
  const canEdit = (user) => user && user.status === 'active';

  function workToObject(w) {
    return {
      id: w.id, slug: w.slug, title: w.title, summary: w.summary,
      body_blocks: JSON.parse(w.body_blocks || '[]'),
      cover_media_id: w.cover_media_id, tags: JSON.parse(w.tags || '[]'),
      period: w.period, role: w.role, links: JSON.parse(w.links || '[]'),
      sort_order: w.sort_order, visibility: w.visibility,
      moderation_hidden: !!w.moderation_hidden, version: w.version,
      created_at: w.created_at, updated_at: w.updated_at,
    };
  }

  function buildSnapshot(user, portfolio, visibility) {
    return {
      profile: {
        handle: user.handle, display_name: user.display_name,
        headline: portfolio.headline, bio: portfolio.bio, location: portfolio.location,
        links: JSON.parse(portfolio.links || '[]'),
        accent_color: portfolio.accent_color, theme: portfolio.theme,
        skills: JSON.parse(portfolio.skills || '[]'),
        career: JSON.parse(portfolio.career || '[]'),
        show_email: !!portfolio.show_email,
        email: portfolio.show_email ? user.email : null,
        avatar_media_id: portfolio.avatar_media_id,
      },
      works: worksOf(portfolio.id).filter((w) => !w.moderation_hidden).map(workToObject),
      visibility,
      published_at: nowIso(),
    };
  }

  function draftSnapshot(user, portfolio) {
    return buildSnapshot(user, portfolio, portfolio.visibility);
  }

  function publicPortfolio(handle) {
    // Handles are stored lowercase; a shared URL typed or auto-capitalised
    // with capitals (/u/Alice) must still reach the page.
    const normalized = String(handle || '').trim().toLowerCase();
    const row = db.prepare(`
      SELECT u.*, p.id AS portfolio_id, p.published_snapshot, p.visibility AS p_visibility,
             p.moderation_hidden AS p_hidden
      FROM users u JOIN portfolios p ON p.user_id = u.id WHERE u.handle = ?`).get(normalized);
    if (!row || !row.published_snapshot || row.p_hidden) return null;
    if (row.status === 'suspended') return null;
    // eligibility_suspended (left the server): the page stays up until an
    // admin acts on it (hide / suspend). See design.md §6.5.
    let snapshot;
    try { snapshot = JSON.parse(row.published_snapshot); } catch { return null; }
    if (!snapshot || snapshot.visibility === 'draft') return null;
    // Tolerate snapshots written by older versions (missing fields).
    snapshot.profile = { handle: row.handle, display_name: row.display_name, ...(snapshot.profile || {}) };
    snapshot.works = Array.isArray(snapshot.works) ? snapshot.works : [];
    return { user: row, portfolioId: row.portfolio_id, snapshot };
  }

  // Why a public URL is not showing, in words the owner can act on. Shown
  // only to the logged-in owner; everyone else gets a plain 404 so the
  // existence / state of an unpublished page is not leaked.
  function publicNotFound(ctx, handle, kind = 'portfolio') {
    const normalized = String(handle || '').trim().toLowerCase();
    let body = `<h1>ページが見つかりません</h1>
      <p>URLが違うか、このページはまだ公開されていない可能性があります。</p>
      <p><a href="/">トップへ戻る</a></p>`;
    if (ctx.user && ctx.user.handle === normalized) {
      const portfolio = portfolioOf(ctx.user.id);
      let reason;
      if (ctx.user.status === 'suspended') {
        reason = 'アカウントが停止されているため、公開ページは表示されません。';
      } else if (portfolio.moderation_hidden) {
        reason = '運営により公開ページが非表示になっています。お問い合わせください。';
      } else if (!portfolio.published_snapshot) {
        reason = 'あなたのページはまだ公開されていません。編集しただけでは外部からは見えません。ホームで「公開する」を押してください。';
      } else if (kind === 'work') {
        reason = 'この作品は公開ページに出ていません。作品の公開範囲が「下書き」か、公開後に追加・変更してまだ再公開していない可能性があります。';
      } else {
        reason = '公開ページが表示できない状態です。ホームで公開状態を確認してください。';
      }
      body = `<h1>ページが見つかりません</h1>
        <p class="notice error">${esc(reason)}</p>
        <p><a class="btn" href="/app#publish">ホームで公開状態を確認する</a>
        <a class="btn btn-outline" href="/app/works">作品の公開範囲を確認する</a></p>`;
    }
    return page(ctx, 'ページが見つかりません', body, { status: 404, noindex: true });
  }

  // True when the draft (profile or any work) was edited after the last
  // publish, i.e. the public page no longer matches what the owner sees
  // in the editor / preview.
  function hasUnpublishedChanges(portfolio, works) {
    if (!portfolio.published_snapshot || !portfolio.published_at) return false;
    const publishedAt = Date.parse(portfolio.published_at);
    const latest = Math.max(
      Date.parse(portfolio.updated_at || 0) || 0,
      ...works.map((w) => Date.parse(w.updated_at || 0) || 0),
    );
    return latest > publishedAt + 2000;
  }

  // Mark the draft as changed for hasUnpublishedChanges() when an edit does
  // not itself bump a timestamp (reorder, delete).
  function touchDraft(userId) {
    db.prepare('UPDATE portfolios SET updated_at = ? WHERE user_id = ?').run(nowIso(), userId);
  }

  // ---------- login / eligibility ----------
  function handleIdentityLogin(ctx, identity) {
    const existing = db.prepare('SELECT * FROM identities WHERE iss = ? AND sub = ?')
      .get(identity.iss, identity.sub);
    if (existing) {
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(existing.user_id);
      let { status } = user;
      let eligible = user.eligible;
      let guildId = user.eligibility_guild_id;
      let checkedAt = user.eligibility_checked_at;
      if (!identity.membershipUnknown) {
        eligible = identity.member ? 1 : 0;
        guildId = identity.guildId;
        checkedAt = nowIso();
        if (!identity.member && status === 'active') status = 'eligibility_suspended';
        if (identity.member && status === 'eligibility_suspended') status = 'active';
      }
      db.prepare(`UPDATE users SET status = ?, eligible = ?, eligibility_guild_id = ?,
        eligibility_checked_at = ?, email = COALESCE(?, email),
        email_verified = CASE WHEN ? IS NOT NULL THEN ? ELSE email_verified END,
        role = CASE WHEN ? THEN 'admin' ELSE role END, last_login_at = ? WHERE id = ?`)
        .run(status, eligible, guildId, checkedAt, identity.email,
          identity.email, identity.emailVerified ? 1 : 0,
          identity.isAdmin ? 1 : 0, nowIso(), user.id);
      audit(db, user.id, 'login', user.id, { provider: identity.provider, member: identity.member });
      return { user: db.prepare('SELECT * FROM users WHERE id = ?').get(user.id) };
    }

    // New account: membership is mandatory, unknown membership never registers.
    if (identity.membershipUnknown) {
      return { error: 'Discord側の確認が一時的にできませんでした。少し待ってからもう一度お試しください。' };
    }
    if (!identity.member) {
      return { error: 'このサービスを利用できるのは、対象Discordサーバーのメンバーだけです。サーバーに参加してから、もう一度お試しください。' };
    }
    const mode = registrationMode();
    if (mode === 'closed') return { error: '現在、新規登録を受け付けていません。' };
    if (mode === 'invite' && !config.inviteCodes.includes(identity.inviteCode || '')) {
      return { error: '現在は招待制です。有効な招待コードを入力してください。' };
    }
    const userId = uuid();
    db.prepare(`INSERT INTO users (id, email, email_verified, display_name, role, status,
      eligible, eligibility_guild_id, eligibility_checked_at, created_at, last_login_at)
      VALUES (?,?,?,?,?,'onboarding',1,?,?,?,?)`)
      .run(userId, identity.email, identity.emailVerified ? 1 : 0,
        identity.displayName || 'メンバー', identity.isAdmin ? 'admin' : 'owner',
        identity.guildId, nowIso(), nowIso(), nowIso());
    db.prepare('INSERT INTO identities (id, user_id, provider, iss, sub, created_at) VALUES (?,?,?,?,?,?)')
      .run(uuid(), userId, identity.provider, identity.iss, identity.sub, nowIso());
    db.prepare('INSERT INTO portfolios (id, user_id, updated_at) VALUES (?,?,?)')
      .run(uuid(), userId, nowIso());
    audit(db, userId, 'register', userId, { provider: identity.provider });
    return { user: db.prepare('SELECT * FROM users WHERE id = ?').get(userId) };
  }

  function afterLogin(ctx, user) {
    startSession(ctx, user.id);
    if (!user.handle || !hasConsent(user.id)) return redirect(ctx, '/app/onboarding');
    return redirect(ctx, '/app');
  }

  // ---------- validation / domain writes ----------
  function parseLinks(raw, max) {
    const links = (Array.isArray(raw) ? raw : [])
      .map((l) => ({ label: String(l.label || '').slice(0, 80), url: safeUrl(l.url) }))
      .filter((l) => l.url)
      .slice(0, max);
    return links;
  }

  function linksFromForm(form, max) {
    const labels = form.getAll('link_label');
    const urls = form.getAll('link_url');
    return parseLinks(urls.map((url, i) => ({ label: labels[i] || '', url })), max);
  }

  const BLOCK_TYPES = new Set(['heading', 'paragraph', 'list', 'quote', 'link']);
  function parseBlocks(raw) {
    return (Array.isArray(raw) ? raw : [])
      .filter((b) => b && BLOCK_TYPES.has(b.type) && String(b.text || '').trim())
      .slice(0, 100)
      .map((b) => ({
        type: b.type,
        text: String(b.text).slice(0, 5000),
        ...(b.type === 'link' ? { url: safeUrl(b.url) } : {}),
      }))
      .filter((b) => b.type !== 'link' || b.url);
  }

  function blocksFromForm(form) {
    const types = form.getAll('block_type');
    const texts = form.getAll('block_text');
    const urls = form.getAll('block_url');
    return parseBlocks(types.map((type, i) => ({ type, text: texts[i] || '', url: urls[i] || '' })));
  }

  function parseTags(raw) {
    const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[,\n]/);
    return [...new Set(arr.map((t) => String(t).trim().slice(0, 30)).filter(Boolean))].slice(0, 10);
  }

  function parseSkills(raw) {
    const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[,\n]/);
    return [...new Set(arr.map((t) => String(t).trim().slice(0, 40)).filter(Boolean))].slice(0, 30);
  }

  // Career entries: API objects {period, title, description}, or form lines
  // "期間 | タイトル | 説明" (description optional). Title is required.
  function parseCareer(raw) {
    const entries = Array.isArray(raw) ? raw : String(raw || '').split('\n').map((line) => {
      const parts = line.split(/[|｜]/).map((s) => s.trim());
      if (parts.length >= 3) return { period: parts[0], title: parts[1], description: parts.slice(2).join(' | ') };
      if (parts.length === 2) return { period: parts[0], title: parts[1], description: '' };
      return { period: '', title: parts[0] || '', description: '' };
    });
    return entries
      .map((e) => ({
        period: String(e?.period || '').trim().slice(0, 60),
        title: String(e?.title || '').trim().slice(0, 120),
        description: String(e?.description || '').trim().slice(0, 1000),
      }))
      .filter((e) => e.title)
      .slice(0, 30);
  }

  function updateProfile(user, data) {
    const portfolio = portfolioOf(user.id);
    if (data.version !== undefined && Number(data.version) !== portfolio.version) {
      throw new HttpError(409, '他の画面で更新されています。ページを再読み込みしてください。');
    }
    const accent = /^#[0-9a-fA-F]{6}$/.test(data.accent_color || '') ? data.accent_color : portfolio.accent_color;
    const theme = ['simple', 'card', 'minimal'].includes(data.theme) ? data.theme : portfolio.theme;
    let avatarId = data.avatar_media_id || null;
    if (avatarId) {
      const media = db.prepare('SELECT id FROM media WHERE id = ? AND user_id = ?').get(avatarId, user.id);
      if (!media) avatarId = null;
    }
    // skills/career keep their stored value when the caller omits them
    // (e.g. a partial API update), so existing data is never wiped by accident.
    const skills = data.skills === undefined ? JSON.parse(portfolio.skills || '[]') : parseSkills(data.skills);
    const career = data.career === undefined ? JSON.parse(portfolio.career || '[]') : parseCareer(data.career);
    db.prepare(`UPDATE portfolios SET headline = ?, bio = ?, location = ?, links = ?,
      accent_color = ?, theme = ?, show_email = ?, avatar_media_id = ?,
      skills = ?, career = ?,
      version = version + 1, updated_at = ? WHERE id = ?`)
      .run(String(data.headline || '').slice(0, 120), String(data.bio || '').slice(0, 3000),
        String(data.location || '').slice(0, 80), JSON.stringify(parseLinks(data.links, 10)),
        accent, theme, data.show_email ? 1 : 0, avatarId,
        JSON.stringify(skills), JSON.stringify(career), nowIso(), portfolio.id);
    if (data.display_name !== undefined && String(data.display_name).trim()) {
      db.prepare('UPDATE users SET display_name = ? WHERE id = ?')
        .run(String(data.display_name).trim().slice(0, 60), user.id);
    }
    return portfolioOf(user.id);
  }

  function uniqueWorkSlug(portfolioId, desired, excludeId = null) {
    let slug = slugify(desired);
    let candidate = slug;
    let n = 2;
    for (;;) {
      const row = db.prepare('SELECT id FROM works WHERE portfolio_id = ? AND slug = ?').get(portfolioId, candidate);
      if (!row || row.id === excludeId) return candidate;
      candidate = `${slug}-${n++}`;
    }
  }

  function createWork(user, data) {
    const portfolio = portfolioOf(user.id);
    const count = db.prepare('SELECT COUNT(*) AS c FROM works WHERE portfolio_id = ?').get(portfolio.id).c;
    if (count >= QUOTA.works) throw new HttpError(400, `作品は${QUOTA.works}件までです。不要な作品を削除してください。`);
    const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM works WHERE portfolio_id = ?').get(portfolio.id).m;
    const id = uuid();
    const slug = uniqueWorkSlug(portfolio.id, data.slug || data.title);
    db.prepare(`INSERT INTO works (id, portfolio_id, slug, title, summary, body_blocks,
      cover_media_id, tags, period, role, links, sort_order, visibility, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, portfolio.id, slug, String(data.title || '').slice(0, 120),
        String(data.summary || '').slice(0, 500), JSON.stringify(parseBlocks(data.body_blocks)),
        validMediaId(user, data.cover_media_id), JSON.stringify(parseTags(data.tags)),
        String(data.period || '').slice(0, 60), String(data.role || '').slice(0, 120),
        JSON.stringify(parseLinks(data.links, 5)), maxOrder + 1,
        ['draft', 'unlisted', 'public'].includes(data.visibility) ? data.visibility : 'draft',
        nowIso(), nowIso());
    return db.prepare('SELECT * FROM works WHERE id = ?').get(id);
  }

  function validMediaId(user, mediaId) {
    if (!mediaId) return null;
    const media = db.prepare('SELECT id FROM media WHERE id = ? AND user_id = ?').get(mediaId, user.id);
    return media ? media.id : null;
  }

  function ownWork(user, workId) {
    const portfolio = portfolioOf(user.id);
    const work = db.prepare('SELECT * FROM works WHERE id = ? AND portfolio_id = ?').get(workId, portfolio.id);
    if (!work) throw new HttpError(404, '作品が見つかりません。');
    return work;
  }

  function updateWork(user, workId, data) {
    const work = ownWork(user, workId);
    if (data.version !== undefined && Number(data.version) !== work.version) {
      throw new HttpError(409, '他の画面で更新されています。ページを再読み込みしてください。');
    }
    const slug = data.slug ? uniqueWorkSlug(work.portfolio_id, data.slug, work.id) : work.slug;
    db.prepare(`UPDATE works SET slug = ?, title = ?, summary = ?, body_blocks = ?,
      cover_media_id = ?, tags = ?, period = ?, role = ?, links = ?, visibility = ?,
      version = version + 1, updated_at = ? WHERE id = ?`)
      .run(slug, String(data.title || '').slice(0, 120), String(data.summary || '').slice(0, 500),
        JSON.stringify(parseBlocks(data.body_blocks)), validMediaId(user, data.cover_media_id),
        JSON.stringify(parseTags(data.tags)), String(data.period || '').slice(0, 60),
        String(data.role || '').slice(0, 120), JSON.stringify(parseLinks(data.links, 5)),
        ['draft', 'unlisted', 'public'].includes(data.visibility) ? data.visibility : work.visibility,
        nowIso(), work.id);
    return db.prepare('SELECT * FROM works WHERE id = ?').get(work.id);
  }

  function publish(user, visibility) {
    const portfolio = portfolioOf(user.id);
    if (!['unlisted', 'public'].includes(visibility)) throw new HttpError(400, '公開範囲を選んでください。');
    const snapshot = buildSnapshot(user, portfolio, visibility);
    db.prepare(`UPDATE portfolios SET visibility = ?, published_snapshot = ?, published_at = ?,
      version = version + 1, updated_at = ? WHERE id = ?`)
      .run(visibility, JSON.stringify(snapshot), nowIso(), nowIso(), portfolio.id);
    audit(db, user.id, 'publish', portfolio.id, { visibility });
    return snapshot;
  }

  function unpublish(user) {
    const portfolio = portfolioOf(user.id);
    db.prepare(`UPDATE portfolios SET visibility = 'draft', published_snapshot = NULL,
      published_at = NULL, version = version + 1, updated_at = ? WHERE id = ?`)
      .run(nowIso(), portfolio.id);
    audit(db, user.id, 'unpublish', portfolio.id);
  }

  // ---------- request body ----------
  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) { reject(new HttpError(413, '送信サイズが大きすぎます。')); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function parseMultipart(buf, contentType) {
    const match = /boundary=(.+)$/.exec(contentType || '');
    if (!match) throw new HttpError(400, 'アップロード形式が不正です。');
    const boundary = Buffer.from(`--${match[1].trim()}`);
    const fields = new Map();
    const files = [];
    let start = buf.indexOf(boundary);
    while (start !== -1) {
      start += boundary.length;
      if (buf[start] === 0x2d && buf[start + 1] === 0x2d) break; // closing --
      if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
      const headerEnd = buf.indexOf('\r\n\r\n', start);
      if (headerEnd === -1) break;
      const headers = buf.subarray(start, headerEnd).toString('utf8');
      const next = buf.indexOf(boundary, headerEnd + 4);
      if (next === -1) break;
      let dataEnd = next;
      if (buf[dataEnd - 2] === 0x0d && buf[dataEnd - 1] === 0x0a) dataEnd -= 2;
      const data = buf.subarray(headerEnd + 4, dataEnd);
      const nameMatch = /name="([^"]+)"/.exec(headers);
      const fileMatch = /filename="([^"]*)"/.exec(headers);
      if (nameMatch && fileMatch && fileMatch[1]) {
        files.push({ field: nameMatch[1], filename: fileMatch[1], data: Buffer.from(data) });
      } else if (nameMatch) {
        const arr = fields.get(nameMatch[1]) || [];
        arr.push(data.toString('utf8'));
        fields.set(nameMatch[1], arr);
      }
      start = next;
    }
    return { fields, files };
  }

  async function readForm(ctx) {
    const contentType = ctx.req.headers['content-type'] || '';
    if (contentType.includes('multipart/form-data')) {
      const buf = await readBody(ctx.req, MAX_MEDIA_BYTES + 1024 * 1024);
      const { fields, files } = parseMultipart(buf, contentType);
      return {
        get: (k) => (fields.get(k) || [null])[0],
        getAll: (k) => fields.get(k) || [],
        files,
      };
    }
    if (contentType.includes('application/json')) {
      const buf = await readBody(ctx.req, 1024 * 1024);
      let data = {};
      try { data = buf.length ? JSON.parse(buf.toString('utf8')) : {}; } catch { throw new HttpError(400, 'JSONが不正です。'); }
      return { json: data, get: (k) => data[k] ?? null, getAll: (k) => (Array.isArray(data[k]) ? data[k] : []), files: [] };
    }
    const buf = await readBody(ctx.req, 1024 * 1024);
    const params = new URLSearchParams(buf.toString('utf8'));
    return { get: (k) => params.get(k), getAll: (k) => params.getAll(k), files: [] };
  }

  function checkCsrf(ctx, form) {
    const token = ctx.req.headers['x-csrf-token'] || (form ? form.get('_csrf') : null);
    if (!ctx.cookies.csrf || !token || token !== ctx.cookies.csrf) {
      throw new HttpError(403, 'セッションが切れたか、不正な送信です。ページを再読み込みしてください。');
    }
  }

  const isAutosave = (ctx) => ctx.req.headers['x-autosave'] === '1';

  // ---------- pages ----------
  function homePage(ctx) {
    const mode = registrationMode();
    const modeNote = mode === 'closed'
      ? '<p class="notice">現在、新規登録は受け付けていません。公開ページの閲覧はどなたでもできます。</p>'
      : mode === 'invite'
        ? '<p class="notice">現在は招待制です。対象Discordサーバーのメンバーで、招待コードをお持ちの方が登録できます。</p>'
        : '';
    page(ctx, 'トップ', `
      <section class="hero">
        <p class="hero-kicker">PORTFOLIO — 対象Discordサーバーのメンバー向け</p>
        <h1>自分の作品を置くページを、ここで作れます。</h1>
        <p class="lead">プロフィールと作品をフォームに入力して、「公開する」を押すと
        誰でも見られるページになります。HTMLやMarkdownの知識は要りません。
        スマホのブラウザからでも編集できます。<strong>完全無料</strong>で、有料プランはありません。</p>
        ${modeNote}
        <p class="hero-actions"><a class="btn" href="/login">Discordでログインして始める</a>
        <a class="btn btn-outline" href="/help">使い方を見る</a></p>
        <p class="muted">公開ページはどなたでも閲覧できます。ページを作成・編集・公開できるのは、
        対象Discordサーバーのメンバーだけです。</p>
      </section>
      <ol class="features">
        <li class="feature"><span class="feature-no">01</span><h2>編集とプレビュー</h2>
          <p>プロフィール・スキル・経歴・作品をフォームで編集します。編集中の見た目は
          プレビューでその場で確認できます。入力内容は自動で下書き保存されます。</p></li>
        <li class="feature"><span class="feature-no">02</span><h2>下書きと公開は別</h2>
          <p>編集しただけでは外部に見えません。ホームで「公開する」を押した時点の内容が
          公開ページに反映されます。検索に載せるか、リンクを知っている人だけにするかも選べます。</p></li>
        <li class="feature"><span class="feature-no">03</span><h2>データの持ち出しと削除</h2>
          <p>書いた内容とアップロードした画像は、ZIPでまとめてダウンロードできます。
          アカウント削除も設定画面から自分で完結できます。</p></li>
      </ol>`);
  }

  function loginPage(ctx, error = '') {
    const mode = registrationMode();
    const discordConfigured = config.discordClientId && config.discordClientSecret && config.discordGuildIds.length;
    const inviteField = mode === 'invite'
      ? '<label>招待コード（新規登録の場合）<input name="invite_code" autocomplete="off"></label>' : '';
    const discordPart = discordConfigured
      ? `<form method="get" action="/auth/login/discord">${inviteField}
           <button class="btn btn-discord" type="submit">Discordで続ける</button></form>`
      : '<p class="notice error">Discordログインは未設定です。運営者は DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET / DISCORD_GUILD_IDS を設定してください。</p>';
    const devPart = config.allowDevLogin ? `
      <hr><h2>開発用ログイン</h2>
      <p class="muted">ローカル開発専用です。本番では ALLOW_DEV_LOGIN を設定しないでください。</p>
      <form method="post" action="/auth/dev-login">
        ${csrfField(ensureCsrf(ctx))}
        <label>表示名<input name="display_name" required value="開発ユーザー"></label>
        <label>メール<input name="email" type="email" value="dev@example.com"></label>
        ${inviteField}
        <label class="check"><input type="checkbox" name="member" value="1" checked> 対象サーバーのメンバーとして扱う</label>
        <label class="check"><input type="checkbox" name="admin" value="1"> 運営者（admin）として扱う</label>
        <button class="btn btn-outline" type="submit">開発用ログイン</button>
      </form>` : '';
    page(ctx, 'ログイン', `
      <h1>ログイン / 登録</h1>
      ${error ? `<p class="notice error">${esc(error)}</p>` : ''}
      ${flash(ctx.query)}
      <p>利用できるのは対象Discordサーバーのメンバーです。公開ページの閲覧にはログインは不要です。
      料金はかかりません（完全無料）。</p>
      <p class="muted">前回と同じ方法でログインしてください。違う方法だと別のアカウントになります。</p>
      ${discordPart}${devPart}`);
  }

  function onboardingPage(ctx, error = '') {
    const user = ctx.user;
    page(ctx, 'はじめに', `
      <h1>はじめに</h1>
      ${error ? `<p class="notice error">${esc(error)}</p>` : ''}
      <ol class="steps"><li>規約に同意</li><li>ページのURL名を決める</li><li>名前を確認</li><li>作品を追加して公開</li></ol>
      <form method="post" action="/app/onboarding">
        ${csrfField(ensureCsrf(ctx))}
        <label>ページのURL名（半角小文字・数字・-・_、3〜30文字）
          <input name="handle" required pattern="[a-z0-9][a-z0-9_-]{2,29}"
            value="${esc(user.handle || '')}" ${user.handle ? 'readonly' : ''}
            placeholder="例: yamada-taro">
          <span class="muted">公開URLは ${esc(config.baseUrl)}/u/<span id="handle-preview">${esc(user.handle || 'あなたのURL名')}</span> になります。あとから変更できません。</span>
        </label>
        <label>表示名<input name="display_name" required maxlength="60" value="${esc(user.display_name)}"></label>
        <label class="check"><input type="checkbox" name="agree" value="1" required>
          <a href="/terms" target="_blank">利用規約</a>と<a href="/privacy" target="_blank">プライバシーポリシー</a>に同意します
          （版: ${esc(config.termsVersion)}）</label>
        <button class="btn" type="submit">同意して始める</button>
      </form>`);
  }

  function statusNotice(user) {
    if (user.status === 'eligibility_suspended') {
      return `<p class="notice error">対象Discordサーバーへの所属が確認できなかったため、編集と公開操作を止めています。
        データは消えていません。サーバーに再参加してログインし直すと編集を再開できます。
        公開中のページの扱いは運営者が確認して対処します。
        <a href="/app/settings">データの持ち出し・アカウント削除はこちら</a></p>`;
    }
    if (user.status === 'suspended') {
      return `<p class="notice error">このアカウントは運営により停止されています${user.suspended_reason ? `（理由区分: ${esc(user.suspended_reason)}）` : ''}。
        公開ページは表示されません。心当たりがない場合は<a href="/contact">お問い合わせ</a>ください。
        <a href="/app/settings">データの持ち出し・アカウント削除はこちら</a></p>`;
    }
    return '';
  }

  function dashboardPage(ctx) {
    const user = ctx.user;
    const portfolio = portfolioOf(user.id);
    const works = worksOf(portfolio.id);
    const publicUrl = user.handle ? `${config.baseUrl}/u/${user.handle}` : '';
    const isPublished = !!portfolio.published_snapshot && !portfolio.moderation_hidden
      && user.status !== 'suspended';
    const stale = hasUnpublishedChanges(portfolio, works);
    const draftWorks = works.filter((w) => w.visibility === 'draft');
    const unlistedWorks = works.filter((w) => w.visibility === 'unlisted');
    const checklist = [
      ['表示名', !!user.display_name, '/app/profile'],
      ['肩書き', !!portfolio.headline, '/app/profile'],
      ['自己紹介', !!portfolio.bio, '/app/profile'],
      ['アイコン画像', !!portfolio.avatar_media_id, '/app/media'],
      ['スキル・経歴', JSON.parse(portfolio.skills || '[]').length > 0 || JSON.parse(portfolio.career || '[]').length > 0, '/app/profile'],
      ['作品を1つ以上', works.length > 0, '/app/works/new'],
      ['公開中', !!portfolio.published_snapshot, null],
    ];
    // The public URL is only presented as a live link once the page is
    // actually published. Before that it 404s for everyone, which read as
    // "the public page is broken" rather than "not published yet".
    const urlBlock = !publicUrl ? '' : isPublished
      ? `<p>公開URL: <a class="public-url" href="/u/${esc(user.handle)}">${esc(publicUrl)}</a>
          <button class="btn btn-small btn-outline" type="button" data-copy="${esc(publicUrl)}">コピー</button></p>`
      : `<p>あなたのページのURL（予定）: <span class="public-url">${esc(publicUrl)}</span></p>
         <p class="notice error">${portfolio.published_snapshot
           ? '現在このURLは外部から見えない状態です。上の案内をご確認ください。'
           : 'まだ公開されていないため、このURLを開いても外部からは見えません（404になります）。下の「公開」で「公開する」を押してください。'}</p>`;
    const hiddenWorksNote = (draftWorks.length || unlistedWorks.length)
      ? `<p class="notice">公開ページの一覧に出ない作品があります:
          ${draftWorks.length ? `下書き ${draftWorks.length}件（自分だけ）` : ''}${draftWorks.length && unlistedWorks.length ? '、' : ''}${unlistedWorks.length ? `限定公開 ${unlistedWorks.length}件（作品URLを知っている人だけ。一覧には出ません）` : ''}。
          一覧に出したい作品は<a href="/app/works">作品一覧</a>から公開範囲を「公開」に変えて、もう一度公開してください。</p>`
      : '';
    const publishForm = canEdit(user) ? `
      <section class="card" id="publish"><h2>公開</h2>
        <p class="publish-status">現在の状態: <strong>${portfolio.published_snapshot ? esc(VISIBILITY_LABELS[portfolio.visibility]) : '未公開'}</strong>
        ${portfolio.published_at ? `<span class="muted">最終公開 ${esc(portfolio.published_at.slice(0, 16).replace('T', ' '))}</span>` : ''}</p>
        ${stale ? '<p class="notice error">公開したあとに編集した内容が、まだ公開ページに反映されていません。下のボタンでもう一度公開してください。</p>' : ''}
        <p class="muted">「公開する」を押した時点の下書きが公開ページに反映されます。
        その後の編集は、次に公開するまで外部に見えません。作品ごとの公開範囲が「下書き」の作品は一覧に出ません。</p>
        ${hiddenWorksNote}
        <form method="post" action="/app/publish" class="inline-form">
          ${csrfField(ensureCsrf(ctx))}
          <label>公開範囲<select name="visibility">${publishVisibilityOptions(portfolio.visibility === 'draft' ? 'public' : portfolio.visibility)}</select></label>
          <button class="btn" type="submit">${portfolio.published_snapshot ? 'もう一度公開して反映する' : '公開する'}</button>
        </form>
        ${portfolio.published_snapshot ? `<form method="post" action="/app/unpublish" class="inline-form">
          ${csrfField(ensureCsrf(ctx))}
          <button class="btn btn-outline" type="submit" data-confirm="非公開にしますか？公開URLは開けなくなります。">非公開にする</button></form>` : ''}
        ${portfolio.moderation_hidden ? '<p class="notice error">運営により公開ページが非表示になっています。お問い合わせください。</p>' : ''}
      </section>` : '';
    page(ctx, 'ホーム', `
      <h1>こんにちは、${esc(user.display_name)}さん</h1>
      ${flash(ctx.query)}${statusNotice(user)}
      ${urlBlock}
      ${publishForm}
      <section class="card"><h2>編集</h2>
        <p><a class="btn btn-outline" href="/app/profile">プロフィールを編集</a>
        <a class="btn btn-outline" href="/app/works">作品を編集（${works.length}件）</a>
        <a class="btn btn-outline" href="/app/preview">下書きプレビュー</a></p>
        <p class="muted">編集内容は自動で下書き保存されますが、公開ページには「公開する」を押すまで反映されません。</p>
      </section>
      <section class="card"><h2>準備チェック</h2>
        <ul class="checklist">${checklist.map(([label, done, href]) =>
          `<li><span class="check-state${done ? ' done' : ''}">${done ? '済' : '未'}</span>${href && !done ? `<a href="${href}">${esc(label)}</a>` : esc(label)}</li>`).join('')}</ul>
      </section>`);
  }

  function linkRows(links, max) {
    const rows = [...(links || [])];
    while (rows.length < Math.min(3, max)) rows.push({ label: '', url: '' });
    return rows.map((l) => `<div class="link-row">
      <input name="link_label" placeholder="名前（例: X）" value="${esc(l.label || '')}" maxlength="80">
      <input name="link_url" placeholder="https://…" value="${esc(l.url || '')}" inputmode="url">
    </div>`).join('');
  }

  function mediaOptions(user, current) {
    const media = db.prepare('SELECT * FROM media WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
    return `<option value="">（なし）</option>` + media.map((m) =>
      `<option value="${esc(m.id)}"${m.id === current ? ' selected' : ''}>${esc(m.alt_text || m.id.slice(0, 8))}（${Math.round(m.byte_size / 1024)}KB）</option>`).join('');
  }

  function profilePage(ctx) {
    const user = ctx.user;
    const portfolio = portfolioOf(user.id);
    page(ctx, 'プロフィール編集', `
      <h1>プロフィール編集</h1>${flash(ctx.query)}${statusNotice(user)}${publishReminder(user)}
      <div class="edit-layout">
      <form method="post" action="/app/profile" data-autosave>
        ${csrfField(ensureCsrf(ctx))}
        <input type="hidden" name="version" value="${portfolio.version}">
        <label>表示名<input name="display_name" required maxlength="60" value="${esc(user.display_name)}"></label>
        <label>肩書き<input name="headline" maxlength="120" value="${esc(portfolio.headline)}" placeholder="例: イラストレーター / 学生"></label>
        <label>自己紹介<textarea name="bio" rows="6" maxlength="3000" placeholder="どんな活動をしているか書いてみましょう">${esc(portfolio.bio)}</textarea></label>
        <label>所在地（公開されます。詳しく書きすぎないでください）<input name="location" maxlength="80" value="${esc(portfolio.location)}" placeholder="例: 東京"></label>
        <label>アイコン画像<select name="avatar_media_id">${mediaOptions(user, portfolio.avatar_media_id)}</select>
          <span class="muted">画像は<a href="/app/media">画像ページ</a>でアップロードできます。</span></label>
        <label>スキル（カンマ区切り、最大30個）
          <input name="skills" value="${esc(JSON.parse(portfolio.skills || '[]').join(', '))}" placeholder="例: イラスト, 動画編集, HTML"></label>
        <label>経歴・学歴（1行に1つ。「期間 | タイトル | 説明」の形で書いてください。説明は省略できます）
          <textarea name="career" rows="5" placeholder="例: 2024年4月〜 | ○○サークル | ポスター制作を担当&#10;2023年 | ○○コンテスト入賞">${esc(JSON.parse(portfolio.career || '[]').map((e) => [e.period, e.title, e.description].filter(Boolean).join(' | ')).join('\n'))}</textarea></label>
        <fieldset><legend>外部リンク</legend>${linkRows(JSON.parse(portfolio.links || '[]'), 10)}</fieldset>
        <label>アクセント色<input type="color" name="accent_color" value="${esc(portfolio.accent_color)}"></label>
        <label>テーマ<select name="theme">
          ${[['simple', 'シンプル'], ['card', 'カード'], ['minimal', 'ミニマル']].map(([v, l]) =>
            `<option value="${v}"${portfolio.theme === v ? ' selected' : ''}>${l}</option>`).join('')}
        </select></label>
        <label class="check"><input type="checkbox" name="show_email" value="1" ${portfolio.show_email ? 'checked' : ''}>
          メールアドレスを公開ページに表示する（迷惑連絡の対象になり得ます）</label>
        <p class="save-status muted" data-save-status></p>
        <button class="btn" type="submit">保存する</button>
      </form>
      <div class="preview-pane"><h2>プレビュー</h2><iframe src="/app/preview" title="下書きプレビュー" data-preview-frame></iframe></div>
      </div>`);
  }

  // Shown on edit screens: saving a draft never changes the public page.
  function publishReminder(user) {
    if (!canEdit(user)) return '';
    const portfolio = portfolioOf(user.id);
    const works = worksOf(portfolio.id);
    if (!portfolio.published_snapshot) {
      return '<p class="notice">このページはまだ公開されていません。編集が終わったら、<a href="/app#publish">ホームで「公開する」</a>を押してください。押すまでは外部からは見えません。</p>';
    }
    if (hasUnpublishedChanges(portfolio, works)) {
      return '<p class="notice">公開後に編集した内容は、まだ公開ページに反映されていません。<a href="/app#publish">ホームでもう一度公開</a>してください。</p>';
    }
    return '';
  }

  function worksPage(ctx) {
    const user = ctx.user;
    const portfolio = portfolioOf(user.id);
    const works = worksOf(portfolio.id);
    const stateNote = (w) => w.visibility === 'draft'
      ? '下書きのため、公開してもページに出ません。'
      : w.visibility === 'unlisted'
        ? '限定公開のため、ページの一覧には出ません。作品URLを知っている人だけ見られます。'
        : '公開時にページの一覧へ出ます。';
    const rows = works.map((w, i) => `<li class="work-row">
      <div><strong>${esc(w.title || '（無題）')}</strong>
        <span class="tag">${esc(WORK_VISIBILITY_LABELS[w.visibility] || VISIBILITY_LABELS[w.visibility])}</span>
        ${w.moderation_hidden ? '<span class="tag tag-danger">運営により非表示</span>' : ''}
        <span class="work-state">${stateNote(w)}</span>
        <div class="muted mono">/u/${esc(user.handle)}/works/${esc(w.slug)}</div></div>
      <div class="row-actions">
        <form method="post" action="/app/works/${esc(w.id)}/move">${csrfField(ensureCsrf(ctx))}
          <input type="hidden" name="dir" value="up"><button class="btn btn-small btn-outline" ${i === 0 ? 'disabled' : ''} aria-label="上へ">↑</button></form>
        <form method="post" action="/app/works/${esc(w.id)}/move">${csrfField(ensureCsrf(ctx))}
          <input type="hidden" name="dir" value="down"><button class="btn btn-small btn-outline" ${i === works.length - 1 ? 'disabled' : ''} aria-label="下へ">↓</button></form>
        <a class="btn btn-small" href="/app/works/${esc(w.id)}">編集</a>
      </div></li>`).join('');
    page(ctx, '作品', `
      <h1>作品・実績</h1>${flash(ctx.query)}${statusNotice(user)}${publishReminder(user)}
      ${works.length ? `<ul class="work-list">${rows}</ul>`
        : '<p class="notice">まだ作品がありません。最初の作品を追加してみましょう（例: 制作物、参加イベント、受賞歴）。</p>'}
      <p><a class="btn" href="/app/works/new">＋ 作品を追加</a></p>
      <p class="muted">並び順や内容の変更は、ホームで「公開する」を押すまで公開ページに反映されません。</p>`);
  }

  function blockRows(blocks) {
    const rows = blocks && blocks.length ? blocks : [{ type: 'paragraph', text: '' }];
    return rows.map((b) => `<div class="block-row">
      <select name="block_type" aria-label="ブロックの種類">
        ${[['paragraph', '段落'], ['heading', '見出し'], ['list', '箇条書き（1行に1つ）'], ['quote', '引用'], ['link', 'リンクボタン']]
          .map(([v, l]) => `<option value="${v}"${b.type === v ? ' selected' : ''}>${l}</option>`).join('')}
      </select>
      <textarea name="block_text" rows="3" maxlength="5000" placeholder="本文を書く">${esc(b.text || '')}</textarea>
      <input name="block_url" placeholder="リンクボタンのURL（https://…）" value="${esc(b.url || '')}" inputmode="url">
      <div class="row-actions">
        <button type="button" class="btn btn-small btn-outline" data-block-move="up">↑</button>
        <button type="button" class="btn btn-small btn-outline" data-block-move="down">↓</button>
        <button type="button" class="btn btn-small btn-outline" data-block-remove>削除</button>
      </div>
    </div>`).join('');
  }

  function workEditPage(ctx, work) {
    const user = ctx.user;
    const isNew = !work;
    const w = work || { title: '', summary: '', slug: '', tags: '[]', period: '', role: '', links: '[]', body_blocks: '[]', visibility: 'draft', cover_media_id: null, version: 1 };
    page(ctx, isNew ? '作品を追加' : '作品を編集', `
      <h1>${isNew ? '作品を追加' : '作品を編集'}</h1>${flash(ctx.query)}
      <div class="edit-layout">
      <form method="post" action="${isNew ? '/app/works/new' : `/app/works/${esc(w.id)}`}" ${isNew ? '' : 'data-autosave'}>
        ${csrfField(ensureCsrf(ctx))}
        ${isNew ? '' : `<input type="hidden" name="version" value="${w.version}">`}
        <label>タイトル<input name="title" required maxlength="120" value="${esc(w.title)}" placeholder="例: ○○のポスター制作"></label>
        <label>概要（1〜2行）<textarea name="summary" rows="2" maxlength="500">${esc(w.summary)}</textarea></label>
        <label>URL名（空欄なら自動）<input name="slug" value="${esc(w.slug)}" pattern="[a-z0-9][a-z0-9-]*" placeholder="例: poster-2026"></label>
        <label>カバー画像<select name="cover_media_id">${mediaOptions(user, w.cover_media_id)}</select>
          <span class="muted">画像は<a href="/app/media">画像ページ</a>でアップロードできます。</span></label>
        <label>タグ（カンマ区切り）<input name="tags" value="${esc(JSON.parse(w.tags || '[]').join(', '))}" placeholder="例: デザイン, 2026"></label>
        <label>期間<input name="period" maxlength="60" value="${esc(w.period)}" placeholder="例: 2026年4月〜6月"></label>
        <label>担当・役割<input name="role" maxlength="120" value="${esc(w.role)}" placeholder="例: デザイン担当"></label>
        <fieldset><legend>本文ブロック</legend>
          <div data-blocks>${blockRows(JSON.parse(w.body_blocks || '[]'))}</div>
          <button type="button" class="btn btn-outline btn-small" data-block-add>＋ ブロックを追加</button>
        </fieldset>
        <fieldset><legend>関連リンク</legend>${linkRows(JSON.parse(w.links || '[]'), 5)}</fieldset>
        <label>この作品の公開範囲<select name="visibility">${visibilityOptions(w.visibility, WORK_VISIBILITY_LABELS)}</select>
          <span class="muted">「下書き」の作品は、ページを公開しても出ません。「限定公開」は作品URLを知っている人だけが見られ、一覧には出ません。
          一覧に出したい場合は「公開」にしてください。変更はホームで公開するまで外部に反映されません。</span></label>
        <p class="save-status muted" data-save-status></p>
        <button class="btn" type="submit">保存する</button>
        <a class="btn btn-outline" href="/app/works">一覧へ戻る</a>
      </form>
      <div class="preview-pane"><h2>プレビュー</h2><iframe src="/app/preview" title="下書きプレビュー" data-preview-frame></iframe></div>
      </div>
      ${isNew ? '' : `<form method="post" action="/app/works/${esc(w.id)}/delete" class="danger-zone">
        ${csrfField(ensureCsrf(ctx))}
        <button class="btn btn-danger" type="submit" data-confirm="この作品を削除しますか？">この作品を削除</button></form>`}`);
  }

  function mediaPage(ctx) {
    const user = ctx.user;
    const media = db.prepare('SELECT * FROM media WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
    const total = media.reduce((sum, m) => sum + m.byte_size, 0);
    page(ctx, '画像', `
      <h1>画像</h1>${flash(ctx.query)}${statusNotice(user)}
      <p class="muted">使用量: ${media.length}枚 / ${(total / 1024 / 1024).toFixed(1)}MB（上限 ${QUOTA.mediaCount}枚・${QUOTA.mediaBytes / 1024 / 1024}MB）。
      JPEG / PNG / WebP / GIF、1枚10MBまで。位置情報などのEXIFは自動で取り除かれます。</p>
      <form method="post" action="/app/media" enctype="multipart/form-data" class="card">
        ${csrfField(ensureCsrf(ctx))}
        <label>画像ファイル<input type="file" name="file" accept="image/jpeg,image/png,image/webp,image/gif" required></label>
        <label>代替テキスト（画像が見えない人への説明）<input name="alt_text" maxlength="200" placeholder="例: 制作したポスターの写真"></label>
        <button class="btn" type="submit">アップロード</button>
      </form>
      <div class="media-grid">${media.map((m) => `<figure class="media-item">
        <img src="/media/${esc(m.id)}" alt="${esc(m.alt_text)}" loading="lazy">
        <figcaption>${esc(m.alt_text || '（代替テキストなし）')}<br>
        <span class="muted">${Math.round(m.byte_size / 1024)}KB</span></figcaption>
        <form method="post" action="/app/media/${esc(m.id)}/delete">
          ${csrfField(ensureCsrf(ctx))}
          <button class="btn btn-small btn-outline" type="submit" data-confirm="この画像を削除しますか？">削除</button>
        </form></figure>`).join('') || '<p class="muted">まだ画像がありません。</p>'}</div>`);
  }

  function settingsPage(ctx) {
    const user = ctx.user;
    const sessions = db.prepare('SELECT * FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC').all(user.id);
    const identities = db.prepare('SELECT * FROM identities WHERE user_id = ?').all(user.id);
    page(ctx, 'アカウント設定', `
      <h1>アカウント設定</h1>${flash(ctx.query)}${statusNotice(user)}
      <section class="card"><h2>アカウント</h2>
        <p>表示名: ${esc(user.display_name)}<br>
        URL名: ${esc(user.handle || '未設定')}<br>
        メール: ${esc(user.email || '未取得')}${user.email ? (user.email_verified ? '（確認済み）' : '（未確認）') : ''}<br>
        ログイン方法: ${identities.map((i) => esc(i.provider)).join(', ')}</p>
      </section>
      <section class="card"><h2>ログイン中のセッション</h2>
        <ul>${sessions.map((s) => `<li>${esc(s.created_at.slice(0, 16).replace('T', ' '))} 開始
          ${s.id === user.session_id ? '（この端末）' : ''}
          <span class="muted">${esc((s.user_agent || '').slice(0, 60))}</span>
          ${s.id === user.session_id ? '' : `<form method="post" action="/app/sessions/${esc(s.id)}/revoke" class="inline-form">
            ${csrfField(ensureCsrf(ctx))}<button class="btn btn-small btn-outline" type="submit">失効</button></form>`}
        </li>`).join('')}</ul>
        <form method="post" action="/auth/logout">${csrfField(ensureCsrf(ctx))}
          <button class="btn btn-outline" type="submit">ログアウト</button></form>
      </section>
      <section class="card"><h2>データの持ち出し</h2>
        <p>プロフィール・作品・画像をZIPでダウンロードできます。</p>
        <p><a class="btn btn-outline" href="/app/export">エクスポート（ZIP）</a></p>
      </section>
      <section class="card danger-zone"><h2>アカウント削除</h2>
        <p>ポートフォリオ・作品・画像・セッションを削除します。元に戻せません。
        先にエクスポートで持ち出すことをおすすめします。</p>
        <form method="post" action="/app/delete-account">
          ${csrfField(ensureCsrf(ctx))}
          <label>確認のためURL名「${esc(user.handle || '')}」を入力
            <input name="confirm_handle" required></label>
          <button class="btn btn-danger" type="submit" data-confirm="アカウントを完全に削除しますか？">アカウントを削除する</button>
        </form>
      </section>`);
  }

  function staticPage(ctx, kind) {
    const pages = {
      terms: ['利用規約', `
        <h1>利用規約</h1><p class="muted">版: ${esc(config.termsVersion)}</p>
        <h2>サービスについて</h2>
        <p>本サービスは、対象Discordサーバーのメンバーが自分のポートフォリオを作成・公開できる、
        完全無料のプラットフォームです。公開ページはどなたでも閲覧できます。</p>
        <h2>利用条件</h2>
        <ul><li>アカウントを作成・編集・公開できるのは、対象Discordサーバーのメンバーです。</li>
        <li>サーバーを離脱した場合、編集・公開操作は停止されます。公開中ページの扱いは運営者が確認して対処します。
        データの持ち出しとアカウント削除は離脱後も可能です。</li>
        <li>料金はかかりません。有料プランはありません。</li></ul>
        <h2>禁止事項</h2>
        <ul><li>他者の権利（著作権・肖像権等）を侵害するコンテンツの掲載</li>
        <li>なりすまし、スパム、違法・不適切なコンテンツの掲載</li>
        <li>サービスの濫用（大量登録、自動化による負荷等）</li></ul>
        <p>違反が確認された場合、運営者は事前の通知なくコンテンツの非表示やアカウント停止を行うことがあります。
        コンテンツの権利は投稿者に帰属します。運営者は事前審査を行わず、通報・申立に基づく事後対応を基本とします。</p>
        <h2>免責・変更</h2>
        <p>本サービスは現状有姿で提供されます。規約の重要な変更時は再同意を求めます。</p>`],
      privacy: ['プライバシーポリシー', `
        <h1>プライバシーポリシー</h1><p class="muted">版: ${esc(config.termsVersion)}</p>
        <h2>取得する情報</h2>
        <ul><li>Discordログイン時に取得する識別子、表示名、メールアドレス</li>
        <li>対象Discordサーバーへの所属有無と確認日時（ロールや全所属サーバー一覧は取得・保存しません）</li>
        <li>入力されたポートフォリオ内容・画像、アクセスログ・監査ログ（IPアドレスを含みます）</li></ul>
        <h2>利用目的</h2>
        <p>サービスの提供、利用条件の確認、不正利用の防止、通報対応のために利用します。
        閲覧解析・広告トラッカーは使用しません。メールアドレスは本人が表示を有効にした場合のみ公開されます。</p>
        <h2>削除・持ち出し</h2>
        <p>アカウント削除でデータは削除されます。バックアップ内のコピーは保持期間の経過で消去されます。
        エクスポート機能でいつでもデータを持ち出せます。</p>`],
      help: ['ヘルプ', `
        <h1>ヘルプ</h1>
        <h2>使い方</h2>
        <ol><li>対象Discordサーバーのメンバーであることを確認して、Discordでログインします。</li>
        <li>規約に同意し、ページのURL名と表示名を決めます。</li>
        <li>プロフィールと作品を編集します。編集中は公開されません。</li>
        <li>プレビューで確認して、ホームの「公開する」を押すと公開されます。</li></ol>
        <h2>よくある質問</h2>
        <h3>料金はかかりますか？</h3><p>かかりません。完全無料です。</p>
        <h3>誰がページを見られますか？</h3>
        <p>公開範囲によります。「公開」は検索にも載り誰でも見られます。「リンクを知っている人のみ」は
        URLを知っている人だけ、「下書き」は自分だけです。</p>
        <h3>サーバーを離脱したらどうなりますか？</h3>
        <p>編集・公開操作が止まります。データは消えず、持ち出しと削除は可能です。
        公開中ページの扱いは運営者が確認して対処します。再参加してログインすれば編集を再開できます。</p>
        <h3>ログインできない・別アカウントになった</h3>
        <p>前回と同じDiscordアカウントでログインしてください。対象サーバーのメンバーでない場合は登録できません。</p>`],
      contact: ['お問い合わせ', `
        <h1>お問い合わせ</h1>
        <p>運営への連絡、権利侵害（著作権等）の申立、アカウント停止への異議申立は、
        対象Discordサーバー内で運営者へご連絡ください。</p>
        <p>公開ページに関する通報は、各公開ページ下部の「このページを通報する」からも送信できます。</p>
        <p class="muted">申立の際は、対象URL、権利の内容、連絡先をお知らせください。
        確認のうえ、非表示等の対応と投稿者への通知を行います。</p>`],
    };
    const [title, body] = pages[kind];
    page(ctx, title, body);
  }

  function adminPage(ctx) {
    const counts = {
      users: db.prepare('SELECT COUNT(*) AS c FROM users').get().c,
      published: db.prepare('SELECT COUNT(*) AS c FROM portfolios WHERE published_snapshot IS NOT NULL').get().c,
      openReports: db.prepare("SELECT COUNT(*) AS c FROM reports WHERE status = 'open'").get().c,
      departed: db.prepare("SELECT COUNT(*) AS c FROM users WHERE status = 'eligibility_suspended'").get().c,
    };
    const departed = db.prepare(`
      SELECT u.*, p.moderation_hidden, p.published_snapshot IS NOT NULL AS is_published
      FROM users u LEFT JOIN portfolios p ON p.user_id = u.id
      WHERE u.status = 'eligibility_suspended' ORDER BY u.eligibility_checked_at DESC`).all();
    const mode = registrationMode();
    page(ctx, '運営', `
      <h1>運営ダッシュボード</h1>${flash(ctx.query)}
      <ul class="stats">
        <li>登録者 <strong>${counts.users}</strong></li>
        <li>公開中 <strong>${counts.published}</strong></li>
        <li>未対応通報 <strong>${counts.openReports}</strong></li>
        <li>離脱者（要対処） <strong>${counts.departed}</strong></li>
      </ul>
      <p><a class="btn btn-outline" href="/admin/reports">通報キュー</a>
      <a class="btn btn-outline" href="/admin/users">ユーザー管理</a></p>
      <section class="card"><h2>登録制御</h2>
        <form method="post" action="/admin/registration" class="inline-form">
          ${csrfField(ensureCsrf(ctx))}
          <select name="mode">
            <option value="open"${mode === 'open' ? ' selected' : ''}>対象サーバー所属者へ開放</option>
            <option value="invite"${mode === 'invite' ? ' selected' : ''}>招待制</option>
            <option value="closed"${mode === 'closed' ? ' selected' : ''}>登録一時停止</option>
          </select>
          <button class="btn" type="submit">変更</button>
        </form>
        <p class="muted">所属確認はどのモードでも必須です。</p>
      </section>
      <section class="card"><h2>離脱者の対処</h2>
        <p class="muted">対象サーバーを離脱した利用者です。編集・公開は止まっていますが、
        公開ページは管理者が対処するまで表示されます。非表示にするか、停止するか、そのままにするか判断してください。</p>
        ${departed.length ? `<ul class="work-list">${departed.map((u) => `<li class="work-row">
          <div><strong>${esc(u.display_name)}</strong> <span class="muted">@${esc(u.handle || '未設定')}</span><br>
          <span class="muted">離脱検知: ${esc((u.eligibility_checked_at || '').slice(0, 16).replace('T', ' '))} /
          公開ページ: ${u.is_published ? (u.moderation_hidden ? '非表示済み' : '表示中') : '未公開'}</span></div>
          <div class="row-actions">${adminUserActions(ctx, u)}</div></li>`).join('')}</ul>`
        : '<p class="muted">離脱者はいません。</p>'}
      </section>`);
  }

  function adminUserActions(ctx, u) {
    const csrf = ensureCsrf(ctx);
    const hideForm = u.moderation_hidden
      ? `<form method="post" action="/admin/users/${esc(u.id)}/unhide">${csrfField(csrf)}<button class="btn btn-small btn-outline">非表示を解除</button></form>`
      : `<form method="post" action="/admin/users/${esc(u.id)}/hide">${csrfField(csrf)}<button class="btn btn-small btn-outline">ページを非表示</button></form>`;
    const suspendForm = u.status === 'suspended'
      ? `<form method="post" action="/admin/users/${esc(u.id)}/unsuspend">${csrfField(csrf)}<button class="btn btn-small btn-outline">停止を解除</button></form>`
      : `<form method="post" action="/admin/users/${esc(u.id)}/suspend">${csrfField(csrf)}
           <input type="hidden" name="reason" value="運営判断"><button class="btn btn-small btn-danger">アカウント停止</button></form>`;
    return hideForm + suspendForm;
  }

  function adminUsersPage(ctx) {
    const q = ctx.query.get('q') || '';
    const users = db.prepare(`
      SELECT u.*, p.moderation_hidden FROM users u LEFT JOIN portfolios p ON p.user_id = u.id
      WHERE u.handle LIKE ? OR u.display_name LIKE ? ORDER BY u.created_at DESC LIMIT 100`)
      .all(`%${q}%`, `%${q}%`);
    page(ctx, 'ユーザー管理', `
      <h1>ユーザー管理</h1>${flash(ctx.query)}
      <form method="get" action="/admin/users" class="inline-form">
        <input name="q" value="${esc(q)}" placeholder="ハンドル・表示名で検索">
        <button class="btn btn-outline" type="submit">検索</button></form>
      <ul class="work-list">${users.map((u) => `<li class="work-row">
        <div><strong>${esc(u.display_name)}</strong> <span class="muted">@${esc(u.handle || '未設定')}</span>
        <span class="tag">${esc(u.status)}</span>${u.role === 'admin' ? '<span class="tag">admin</span>' : ''}
        ${u.moderation_hidden ? '<span class="tag tag-danger">非表示中</span>' : ''}
        <div class="muted">${esc(u.email || '')} / 登録 ${esc(u.created_at.slice(0, 10))}</div></div>
        <div class="row-actions">${adminUserActions(ctx, u)}</div></li>`).join('') || '<li>該当なし</li>'}</ul>`);
  }

  function adminReportsPage(ctx) {
    const reports = db.prepare('SELECT * FROM reports ORDER BY created_at DESC LIMIT 100').all();
    page(ctx, '通報キュー', `
      <h1>通報キュー</h1>${flash(ctx.query)}
      ${reports.length ? `<ul class="work-list">${reports.map((r) => `<li class="work-row">
        <div><strong>${esc(r.category)}</strong> <span class="tag">${esc(r.status)}</span>
        <span class="muted">${esc(r.created_at.slice(0, 16).replace('T', ' '))}</span><br>
        対象: ${r.target_handle ? `<a href="/u/${esc(r.target_handle)}">/u/${esc(r.target_handle)}</a>` : esc(r.target_id)}
        ${r.detail ? `<br>${esc(r.detail)}` : ''}
        ${r.reporter_contact ? `<br><span class="muted">連絡先: ${esc(r.reporter_contact)}</span>` : ''}
        ${r.resolution ? `<br><span class="muted">対応: ${esc(r.resolution)}</span>` : ''}</div>
        <div class="row-actions">
          ${['resolved', 'rejected'].includes(r.status) ? '' : `
          <form method="post" action="/admin/reports/${esc(r.id)}">${csrfField(ensureCsrf(ctx))}
            <input type="hidden" name="action" value="resolve"><button class="btn btn-small">対応済みにする</button></form>
          <form method="post" action="/admin/reports/${esc(r.id)}">${csrfField(ensureCsrf(ctx))}
            <input type="hidden" name="action" value="hide"><button class="btn btn-small btn-outline">対象を非表示にして対応済み</button></form>
          <form method="post" action="/admin/reports/${esc(r.id)}">${csrfField(ensureCsrf(ctx))}
            <input type="hidden" name="action" value="reject"><button class="btn btn-small btn-outline">問題なし</button></form>`}
        </div></li>`).join('')}</ul>` : '<p class="muted">通報はありません。</p>'}`);
  }

  // ---------- route guards ----------
  function requireLogin(ctx) {
    if (!ctx.user) { redirect(ctx, '/login?notice=' + encodeURIComponent('ログインが必要です。')); return false; }
    return true;
  }
  function requireOnboarded(ctx) {
    if (!requireLogin(ctx)) return false;
    if (!ctx.user.handle || !hasConsent(ctx.user.id)) { redirect(ctx, '/app/onboarding'); return false; }
    return true;
  }
  function requireEditable(ctx) {
    if (!requireOnboarded(ctx)) return false;
    if (!canEdit(ctx.user)) { redirect(ctx, '/app?error=' + encodeURIComponent('現在は編集できません。ホームの案内をご確認ください。')); return false; }
    return true;
  }
  function requireAdmin(ctx) {
    if (!requireLogin(ctx)) return false;
    if (ctx.user.role !== 'admin') throw new HttpError(403, '運営者のみアクセスできます。');
    return true;
  }

  async function handle(ctx) {
    const { req, url } = ctx;
    const method = req.method;
    const pathname = url.pathname;
    const seg = pathname.split('/').filter(Boolean).map(decodeURIComponent);
    ctx.user = currentUser(ctx);

    // static / health
    if (method === 'GET' && (pathname === '/style.css' || pathname === '/app.js')) {
      const file = path.join(PUBLIC_DIR, pathname.slice(1));
      const type = pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
      return send(ctx, 200, fs.readFileSync(file), type, { 'cache-control': 'public, max-age=3600' });
    }
    if (method === 'GET' && pathname === '/healthz') return send(ctx, 200, 'ok', 'text/plain');
    if (method === 'GET' && pathname === '/readyz') {
      db.prepare('SELECT 1').get();
      return send(ctx, 200, 'ok', 'text/plain');
    }
    if (method === 'GET' && pathname === '/robots.txt') {
      return send(ctx, 200, `User-agent: *\nAllow: /\nDisallow: /app\nDisallow: /admin\nSitemap: ${config.baseUrl}/sitemap.xml\n`, 'text/plain');
    }
    if (method === 'GET' && pathname === '/.well-known/security.txt') {
      return send(ctx, 200, `Contact: ${config.baseUrl}/contact\nPreferred-Languages: ja\n`, 'text/plain');
    }
    if (method === 'GET' && pathname === '/sitemap.xml') {
      const rows = db.prepare(`
        SELECT u.handle, p.published_snapshot FROM users u JOIN portfolios p ON p.user_id = u.id
        WHERE p.published_snapshot IS NOT NULL AND p.moderation_hidden = 0 AND u.status != 'suspended'`).all();
      const urls = [`${config.baseUrl}/`];
      for (const row of rows) {
        const snap = JSON.parse(row.published_snapshot);
        if (snap.visibility !== 'public') continue;
        urls.push(`${config.baseUrl}/u/${row.handle}`);
        for (const w of snap.works) {
          if (w.visibility === 'public') urls.push(`${config.baseUrl}/u/${row.handle}/works/${w.slug}`);
        }
      }
      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `<url><loc>${esc(u)}</loc></url>`).join('\n')}\n</urlset>`;
      return send(ctx, 200, xml, 'application/xml; charset=utf-8');
    }

    // public pages
    if (method === 'GET' && pathname === '/') return homePage(ctx);
    if (method === 'GET' && pathname === '/login') {
      if (ctx.user) return redirect(ctx, '/app');
      return loginPage(ctx);
    }
    if (method === 'GET' && ['/terms', '/privacy', '/help', '/contact'].includes(pathname)) {
      return staticPage(ctx, pathname.slice(1));
    }
    if (method === 'GET' && seg[0] === 'u' && seg.length === 2) {
      const found = publicPortfolio(seg[1]);
      if (!found) return publicNotFound(ctx, seg[1]);
      const snap = found.snapshot;
      ensureCsrf(ctx);
      return page(ctx, snap.profile.display_name,
        renderPortfolio(snap, { activeTag: ctx.query.get('tag') || '' }) + reportForm(ctx.csrf, 'portfolio', found.portfolioId, seg[1]),
        { noindex: snap.visibility !== 'public',
          og: { title: snap.profile.display_name, description: snap.profile.headline || snap.profile.bio?.slice(0, 120),
                image: snap.profile.avatar_media_id ? `${config.baseUrl}/media/${snap.profile.avatar_media_id}` : null } });
    }
    if (method === 'GET' && seg[0] === 'u' && seg[2] === 'works' && seg.length === 4) {
      const found = publicPortfolio(seg[1]);
      if (!found) return publicNotFound(ctx, seg[1]);
      const work = found.snapshot.works.find((w) => w.slug === seg[3] && w.visibility !== 'draft');
      if (!work) return publicNotFound(ctx, seg[1], 'work');
      ensureCsrf(ctx);
      return page(ctx, work.title, renderWorkDetail(found.snapshot, work) + reportForm(ctx.csrf, 'work', work.id, seg[1]),
        { noindex: found.snapshot.visibility !== 'public' || work.visibility !== 'public',
          og: { title: work.title, description: work.summary,
                image: work.cover_media_id ? `${config.baseUrl}/media/${work.cover_media_id}` : null } });
    }
    if (method === 'GET' && seg[0] === 'media' && seg.length === 2) {
      const media = db.prepare('SELECT * FROM media WHERE id = ?').get(seg[1]);
      if (!media) throw new HttpError(404, '画像が見つかりません。');
      const inPublished = db.prepare(
        "SELECT 1 FROM portfolios WHERE published_snapshot LIKE ? AND moderation_hidden = 0 LIMIT 1")
        .get(`%${media.id}%`);
      const isOwner = ctx.user && (ctx.user.id === media.user_id || ctx.user.role === 'admin');
      if (!inPublished && !isOwner) throw new HttpError(404, '画像が見つかりません。');
      const filePath = path.join(config.dataDir, 'media', media.storage_key);
      if (!fs.existsSync(filePath)) throw new HttpError(404, '画像が見つかりません。');
      return send(ctx, 200, fs.readFileSync(filePath), media.mime,
        { 'cache-control': inPublished ? 'public, max-age=86400' : 'private, no-store' });
    }
    if (method === 'POST' && pathname === '/report') {
      if (!limiter.check(`report:${clientIp(req)}`, 10, 3600_000)) throw new HttpError(429, '通報が多すぎます。時間をおいてください。');
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      createReport(form.get('target_type'), form.get('target_id'), form.get('target_handle'),
        form.get('category'), form.get('detail'), form.get('reporter_contact'));
      const handle = form.get('target_handle');
      return redirect(ctx, handle ? `/u/${encodeURIComponent(handle)}?notice=${encodeURIComponent('通報を受け付けました。ありがとうございます。')}` : '/?notice=' + encodeURIComponent('通報を受け付けました。'));
    }

    // auth
    if (method === 'GET' && pathname === '/auth/login/discord') {
      if (!limiter.check(`auth:${clientIp(req)}`, 30, 600_000)) throw new HttpError(429, '試行が多すぎます。');
      if (!config.discordClientId || !config.discordClientSecret || !config.discordGuildIds.length) {
        return loginPage(ctx, 'Discordログインは未設定です。');
      }
      const state = randomToken(24);
      const nonce = randomToken(24);
      const { verifier, challenge } = pkcePair();
      db.prepare('DELETE FROM auth_states WHERE created_at < ?').run(new Date(Date.now() - 600_000).toISOString());
      db.prepare('INSERT INTO auth_states (state, provider, nonce, code_verifier, invite_code, created_at) VALUES (?,?,?,?,?,?)')
        .run(state, 'discord', nonce, verifier, ctx.query.get('invite_code') || null, nowIso());
      const authorizeUrl = await discordAuthorizeUrl({
        clientId: config.discordClientId, redirectUri: config.discordRedirectUri, state, nonce, challenge,
      });
      return redirect(ctx, authorizeUrl);
    }
    if (method === 'GET' && pathname === '/auth/callback/discord') {
      const state = ctx.query.get('state');
      const code = ctx.query.get('code');
      const iss = ctx.query.get('iss');
      if (iss && iss !== 'https://discord.com') throw new HttpError(400, 'ログインに失敗しました。');
      const saved = state && db.prepare('SELECT * FROM auth_states WHERE state = ?').get(state);
      if (!saved || !code) return loginPage(ctx, 'ログインの有効期限が切れました。もう一度お試しください。');
      db.prepare('DELETE FROM auth_states WHERE state = ?').run(state);
      let identity;
      try {
        identity = await discordCallback({
          code, clientId: config.discordClientId, clientSecret: config.discordClientSecret,
          redirectUri: config.discordRedirectUri, codeVerifier: saved.code_verifier,
          nonce: saved.nonce, guildIds: config.discordGuildIds,
        });
      } catch (err) {
        console.error('discord callback failed:', err.message);
        return loginPage(ctx, 'Discordログインに失敗しました。もう一度お試しください。');
      }
      const result = handleIdentityLogin(ctx, {
        ...identity, provider: 'discord', inviteCode: saved.invite_code,
        isAdmin: config.adminDiscordIds.includes(identity.sub),
      });
      if (result.error) return loginPage(ctx, result.error);
      return afterLogin(ctx, result.user);
    }
    if (method === 'POST' && pathname === '/auth/dev-login') {
      if (!config.allowDevLogin) throw new HttpError(404, '見つかりません。');
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      const email = String(form.get('email') || 'dev@example.com').trim().toLowerCase();
      const result = handleIdentityLogin(ctx, {
        provider: 'dev', iss: 'dev', sub: email, email, emailVerified: true,
        displayName: String(form.get('display_name') || '開発ユーザー').slice(0, 60),
        member: form.get('member') === '1', guildId: 'dev-guild', membershipUnknown: false,
        inviteCode: form.get('invite_code'), isAdmin: form.get('admin') === '1',
      });
      if (result.error) return loginPage(ctx, result.error);
      return afterLogin(ctx, result.user);
    }
    if (method === 'POST' && pathname === '/auth/logout') {
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      if (ctx.user) db.prepare('DELETE FROM sessions WHERE id = ?').run(ctx.user.session_id);
      ctx.setCookies.push(cookieHeader('session', '', { maxAge: 0, secure: secureCookies }));
      return redirect(ctx, '/');
    }

    // JSON API
    if (seg[0] === 'api') return handleApi(ctx, seg);

    // app (logged in)
    if (seg[0] === 'app') return handleApp(ctx, seg);
    if (seg[0] === 'admin') return handleAdmin(ctx, seg);

    throw new HttpError(404, 'ページが見つかりません。');
  }

  function createReport(targetType, targetId, targetHandle, category, detail, contact) {
    if (!['portfolio', 'work', 'user'].includes(targetType) || !targetId) throw new HttpError(400, '通報対象が不正です。');
    if (!['spam', 'inappropriate', 'copyright', 'impersonation', 'other'].includes(category)) throw new HttpError(400, '理由を選んでください。');
    const id = uuid();
    db.prepare(`INSERT INTO reports (id, target_type, target_id, target_handle, category, detail, reporter_contact, created_at)
      VALUES (?,?,?,?,?,?,?,?)`)
      .run(id, targetType, String(targetId).slice(0, 100), targetHandle ? String(targetHandle).slice(0, 60) : null,
        category, String(detail || '').slice(0, 2000), contact ? String(contact).slice(0, 200) : null, nowIso());
    return id;
  }

  async function handleApp(ctx, seg) {
    const { req, url } = ctx;
    const method = req.method;
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/app/onboarding') {
      if (!requireLogin(ctx)) return;
      if (ctx.user.handle && hasConsent(ctx.user.id)) return redirect(ctx, '/app');
      return onboardingPage(ctx);
    }
    if (method === 'POST' && pathname === '/app/onboarding') {
      if (!requireLogin(ctx)) return;
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      const user = ctx.user;
      const handle = String(form.get('handle') || '').trim().toLowerCase();
      const displayName = String(form.get('display_name') || '').trim();
      if (form.get('agree') !== '1') return onboardingPage(ctx, '規約への同意が必要です。');
      if (!displayName) return onboardingPage(ctx, '表示名を入力してください。');
      if (!user.handle) {
        if (!validHandle(handle)) return onboardingPage(ctx, 'URL名は半角小文字・数字・-・_ の3〜30文字で、予約語は使えません。');
        const taken = db.prepare('SELECT id FROM users WHERE handle = ?').get(handle);
        const history = db.prepare('SELECT * FROM handle_history WHERE handle = ? AND reusable_at > ?').get(handle, nowIso());
        if (taken || history) return onboardingPage(ctx, 'このURL名は使われています。別の名前を試してください。');
        db.prepare('UPDATE users SET handle = ? WHERE id = ?').run(handle, user.id);
      }
      db.prepare("UPDATE users SET display_name = ?, status = CASE WHEN status = 'onboarding' THEN 'active' ELSE status END WHERE id = ?")
        .run(displayName.slice(0, 60), user.id);
      for (const doc of ['terms', 'privacy']) {
        db.prepare('INSERT INTO consents (id, user_id, document, version, agreed_at) VALUES (?,?,?,?,?)')
          .run(uuid(), user.id, doc, config.termsVersion, nowIso());
      }
      audit(db, user.id, 'consent', user.id, { version: config.termsVersion });
      return redirect(ctx, '/app?notice=' + encodeURIComponent('ようこそ！プロフィールと作品を編集して公開してみましょう。'));
    }

    if (method === 'GET' && pathname === '/app') {
      if (!requireOnboarded(ctx)) return;
      return dashboardPage(ctx);
    }
    if (method === 'GET' && pathname === '/app/preview') {
      if (!requireOnboarded(ctx)) return;
      const portfolio = portfolioOf(ctx.user.id);
      const publishCta = canEdit(ctx.user)
        ? '<p><a class="btn" href="/app#publish">ホームでこの内容を公開する</a></p>' : '';
      return page(ctx, 'プレビュー', renderPortfolio(draftSnapshot(ctx.user, portfolio), { preview: true, activeTag: ctx.query.get('tag') || '' }) + publishCta, { noindex: true });
    }
    if (method === 'POST' && (pathname === '/app/publish' || pathname === '/app/unpublish')) {
      if (!requireEditable(ctx)) return;
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      if (pathname === '/app/publish') {
        const visibility = form.get('visibility');
        // A stale form offering "draft" must not silently unpublish the
        // page when the owner pressed 公開する. Unpublishing is /app/unpublish.
        if (!['public', 'unlisted'].includes(visibility)) {
          return redirect(ctx, '/app?error=' + encodeURIComponent('公開範囲を選んでください。非公開にしたい場合は「非公開にする」ボタンを押してください。'));
        }
        publish(ctx.user, visibility);
        return redirect(ctx, '/app?published=1');
      }
      unpublish(ctx.user);
      return redirect(ctx, '/app?notice=' + encodeURIComponent('非公開にしました。'));
    }
    if (method === 'GET' && pathname === '/app/profile') {
      if (!requireEditable(ctx)) return;
      return profilePage(ctx);
    }
    if (method === 'POST' && pathname === '/app/profile') {
      if (!requireEditable(ctx)) return;
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      const portfolio = updateProfile(ctx.user, {
        display_name: form.get('display_name'), headline: form.get('headline'), bio: form.get('bio'),
        location: form.get('location'), links: linksFromForm(form, 10),
        accent_color: form.get('accent_color'), theme: form.get('theme'),
        show_email: form.get('show_email') === '1', avatar_media_id: form.get('avatar_media_id') || null,
        skills: form.get('skills') ?? undefined, career: form.get('career') ?? undefined,
        version: form.get('version'),
      });
      if (isAutosave(ctx)) return json(ctx.res, 200, { ok: true, version: portfolio.version, saved_at: nowIso() });
      return redirect(ctx, '/app/profile?saved=1');
    }
    if (method === 'GET' && pathname === '/app/works') {
      if (!requireOnboarded(ctx)) return;
      return worksPage(ctx);
    }
    if (method === 'GET' && pathname === '/app/works/new') {
      if (!requireEditable(ctx)) return;
      return workEditPage(ctx, null);
    }
    if (method === 'POST' && pathname === '/app/works/new') {
      if (!requireEditable(ctx)) return;
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      const work = createWork(ctx.user, workDataFromForm(form));
      return redirect(ctx, `/app/works/${work.id}?saved=1`);
    }
    if (seg[1] === 'works' && seg[2] && seg.length === 3) {
      if (method === 'GET') {
        if (!requireEditable(ctx)) return;
        return workEditPage(ctx, ownWork(ctx.user, seg[2]));
      }
      if (method === 'POST') {
        if (!requireEditable(ctx)) return;
        const form = await readForm(ctx);
        checkCsrf(ctx, form);
        const work = updateWork(ctx.user, seg[2], { ...workDataFromForm(form), version: form.get('version') });
        if (isAutosave(ctx)) return json(ctx.res, 200, { ok: true, version: work.version, saved_at: nowIso() });
        return redirect(ctx, `/app/works/${work.id}?saved=1`);
      }
    }
    if (method === 'POST' && seg[1] === 'works' && seg[3] === 'delete') {
      if (!requireEditable(ctx)) return;
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      const work = ownWork(ctx.user, seg[2]);
      db.prepare('DELETE FROM works WHERE id = ?').run(work.id);
      touchDraft(ctx.user.id);
      return redirect(ctx, '/app/works?notice=' + encodeURIComponent('作品を削除しました。公開ページへは次回公開時に反映されます。'));
    }
    if (method === 'POST' && seg[1] === 'works' && seg[3] === 'move') {
      if (!requireEditable(ctx)) return;
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      const portfolio = portfolioOf(ctx.user.id);
      const works = worksOf(portfolio.id);
      const idx = works.findIndex((w) => w.id === seg[2]);
      const swap = form.get('dir') === 'up' ? idx - 1 : idx + 1;
      if (idx >= 0 && swap >= 0 && swap < works.length) {
        db.prepare('UPDATE works SET sort_order = ?, updated_at = ? WHERE id = ?').run(works[swap].sort_order, nowIso(), works[idx].id);
        db.prepare('UPDATE works SET sort_order = ?, updated_at = ? WHERE id = ?').run(works[idx].sort_order, nowIso(), works[swap].id);
      }
      return redirect(ctx, '/app/works');
    }
    if (method === 'GET' && pathname === '/app/media') {
      if (!requireOnboarded(ctx)) return;
      return mediaPage(ctx);
    }
    if (method === 'POST' && pathname === '/app/media') {
      if (!requireEditable(ctx)) return;
      if (!limiter.check(`upload:${ctx.user.id}`, 60, 3600_000)) throw new HttpError(429, 'アップロードが多すぎます。');
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      saveMedia(ctx.user, form);
      return redirect(ctx, '/app/media?saved=1');
    }
    if (method === 'POST' && seg[1] === 'media' && seg[3] === 'delete') {
      if (!requireEditable(ctx)) return;
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      deleteMedia(ctx.user, seg[2]);
      return redirect(ctx, '/app/media?notice=' + encodeURIComponent('画像を削除しました。'));
    }
    if (method === 'GET' && pathname === '/app/settings') {
      if (!requireLogin(ctx)) return;
      return settingsPage(ctx);
    }
    if (method === 'POST' && seg[1] === 'sessions' && seg[3] === 'revoke') {
      if (!requireLogin(ctx)) return;
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').run(seg[2], ctx.user.id);
      return redirect(ctx, '/app/settings?saved=1');
    }
    if (method === 'GET' && pathname === '/app/export') {
      if (!requireLogin(ctx)) return;
      const zip = buildExport(ctx.user);
      audit(db, ctx.user.id, 'export', ctx.user.id);
      return send(ctx, 200, zip, 'application/zip',
        { 'content-disposition': `attachment; filename="portfolio-export-${ctx.user.handle || 'data'}.zip"` });
    }
    if (method === 'POST' && pathname === '/app/delete-account') {
      if (!requireLogin(ctx)) return;
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      if (!ctx.user.handle || form.get('confirm_handle') !== ctx.user.handle) {
        return redirect(ctx, '/app/settings?error=' + encodeURIComponent('確認用のURL名が一致しません。'));
      }
      deleteAccount(ctx.user);
      ctx.setCookies.push(cookieHeader('session', '', { maxAge: 0, secure: secureCookies }));
      return redirect(ctx, '/?notice=' + encodeURIComponent('アカウントを削除しました。ご利用ありがとうございました。'));
    }
    throw new HttpError(404, 'ページが見つかりません。');
  }

  function workDataFromForm(form) {
    return {
      title: form.get('title'), summary: form.get('summary'), slug: form.get('slug') || undefined,
      cover_media_id: form.get('cover_media_id') || null, tags: form.get('tags'),
      period: form.get('period'), role: form.get('role'),
      body_blocks: blocksFromForm(form), links: linksFromForm(form, 5),
      visibility: form.get('visibility'),
    };
  }

  function saveMedia(user, form) {
    const file = (form.files || []).find((f) => f.field === 'file');
    if (!file || !file.data.length) throw new HttpError(400, '画像ファイルを選んでください。');
    if (file.data.length > MAX_MEDIA_BYTES) throw new HttpError(400, '画像は1枚10MBまでです。');
    const sniffed = sniffImage(file.data);
    if (!sniffed) throw new HttpError(400, 'JPEG / PNG / WebP / GIF の画像だけアップロードできます。');
    const usage = db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(byte_size),0) AS bytes FROM media WHERE user_id = ?').get(user.id);
    if (usage.c >= QUOTA.mediaCount) throw new HttpError(400, `画像は${QUOTA.mediaCount}枚までです。不要な画像を削除してください。`);
    const data = stripImageMetadata(file.data, sniffed.mime);
    if (usage.bytes + data.length > QUOTA.mediaBytes) throw new HttpError(400, '画像の総容量上限に達しています。不要な画像を削除してください。');
    const id = uuid();
    const storageKey = `${user.id}-${id}.${sniffed.ext}`;
    fs.writeFileSync(path.join(config.dataDir, 'media', storageKey), data);
    db.prepare('INSERT INTO media (id, user_id, storage_key, mime, alt_text, byte_size, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, user.id, storageKey, sniffed.mime, String(form.get('alt_text') || '').slice(0, 200), data.length, nowIso());
    return db.prepare('SELECT * FROM media WHERE id = ?').get(id);
  }

  function deleteMedia(user, mediaId) {
    const media = db.prepare('SELECT * FROM media WHERE id = ? AND user_id = ?').get(mediaId, user.id);
    if (!media) throw new HttpError(404, '画像が見つかりません。');
    db.prepare('DELETE FROM media WHERE id = ?').run(media.id);
    db.prepare('UPDATE portfolios SET avatar_media_id = NULL WHERE avatar_media_id = ?').run(media.id);
    db.prepare('UPDATE works SET cover_media_id = NULL WHERE cover_media_id = ?').run(media.id);
    touchDraft(user.id);
    try { fs.unlinkSync(path.join(config.dataDir, 'media', media.storage_key)); } catch { /* already gone */ }
  }

  function buildExport(user) {
    const portfolio = portfolioOf(user.id);
    const works = worksOf(portfolio.id).map(workToObject);
    const media = db.prepare('SELECT * FROM media WHERE user_id = ?').all(user.id);
    const data = {
      exported_at: nowIso(),
      user: { handle: user.handle, display_name: user.display_name, email: user.email },
      portfolio: {
        headline: portfolio.headline, bio: portfolio.bio, location: portfolio.location,
        links: JSON.parse(portfolio.links || '[]'), accent_color: portfolio.accent_color,
        theme: portfolio.theme, visibility: portfolio.visibility,
        avatar_media_id: portfolio.avatar_media_id,
        skills: JSON.parse(portfolio.skills || '[]'),
        career: JSON.parse(portfolio.career || '[]'),
      },
      works,
      media: media.map((m) => ({ id: m.id, mime: m.mime, alt_text: m.alt_text, byte_size: m.byte_size, file: `media/${m.storage_key}` })),
    };
    const files = [{ name: 'data.json', data: Buffer.from(JSON.stringify(data, null, 2), 'utf8') }];
    for (const m of media) {
      const filePath = path.join(config.dataDir, 'media', m.storage_key);
      if (fs.existsSync(filePath)) files.push({ name: `media/${m.storage_key}`, data: fs.readFileSync(filePath) });
    }
    return makeZip(files);
  }

  function deleteAccount(user) {
    const portfolio = portfolioOf(user.id);
    const media = db.prepare('SELECT * FROM media WHERE user_id = ?').all(user.id);
    for (const m of media) {
      try { fs.unlinkSync(path.join(config.dataDir, 'media', m.storage_key)); } catch { /* ignore */ }
    }
    if (user.handle) {
      db.prepare('INSERT INTO handle_history (handle, user_id, released_at, reusable_at) VALUES (?,?,?,?) ON CONFLICT(handle) DO UPDATE SET reusable_at = excluded.reusable_at')
        .run(user.handle, user.id, nowIso(), new Date(Date.now() + 90 * 24 * 3600_000).toISOString());
    }
    audit(db, user.id, 'delete_account', user.id);
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      db.prepare('DELETE FROM consents WHERE user_id = ?').run(user.id);
      db.prepare('DELETE FROM media WHERE user_id = ?').run(user.id);
      if (portfolio) {
        db.prepare('DELETE FROM works WHERE portfolio_id = ?').run(portfolio.id);
        db.prepare('DELETE FROM portfolios WHERE id = ?').run(portfolio.id);
      }
      db.prepare('DELETE FROM identities WHERE user_id = ?').run(user.id);
      db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  async function handleAdmin(ctx, seg) {
    const { req, url } = ctx;
    if (!requireAdmin(ctx)) return;
    if (req.method === 'GET' && url.pathname === '/admin') return adminPage(ctx);
    if (req.method === 'GET' && url.pathname === '/admin/users') return adminUsersPage(ctx);
    if (req.method === 'GET' && url.pathname === '/admin/reports') return adminReportsPage(ctx);
    if (req.method === 'POST' && url.pathname === '/admin/registration') {
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      setRegistrationMode(ctx.user, form.get('mode'));
      return redirect(ctx, '/admin?saved=1');
    }
    if (req.method === 'POST' && seg[1] === 'users' && seg[3]) {
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      adminUserAction(ctx.user, seg[2], seg[3], form.get('reason'));
      return redirect(ctx, ctx.req.headers.referer && ctx.req.headers.referer.includes('/admin')
        ? new URL(ctx.req.headers.referer).pathname + '?saved=1' : '/admin/users?saved=1');
    }
    if (req.method === 'POST' && seg[1] === 'reports' && seg[2]) {
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      handleReport(ctx.user, seg[2], form.get('action'));
      return redirect(ctx, '/admin/reports?saved=1');
    }
    throw new HttpError(404, 'ページが見つかりません。');
  }

  function setRegistrationMode(actor, mode) {
    if (!['open', 'invite', 'closed'].includes(mode)) throw new HttpError(400, '登録モードが不正です。');
    setSetting(db, 'registration_mode', mode);
    audit(db, actor.id, 'registration_mode', null, { mode });
  }

  function adminUserAction(actor, userId, action, reason) {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!target) throw new HttpError(404, 'ユーザーが見つかりません。');
    if (action === 'suspend') {
      db.prepare("UPDATE users SET status = 'suspended', suspended_reason = ? WHERE id = ?")
        .run(String(reason || '運営判断').slice(0, 100), userId);
    } else if (action === 'unsuspend') {
      const next = target.eligible === 0 ? 'eligibility_suspended' : 'active';
      db.prepare('UPDATE users SET status = ?, suspended_reason = NULL WHERE id = ?').run(next, userId);
    } else if (action === 'hide' || action === 'unhide') {
      db.prepare('UPDATE portfolios SET moderation_hidden = ? WHERE user_id = ?')
        .run(action === 'hide' ? 1 : 0, userId);
    } else {
      throw new HttpError(400, '操作が不正です。');
    }
    audit(db, actor.id, `admin_${action}`, userId, { reason: reason || null });
  }

  function handleReport(actor, reportId, action) {
    const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(reportId);
    if (!report) throw new HttpError(404, '通報が見つかりません。');
    let status = 'resolved';
    let resolution = '対応済み';
    if (action === 'reject') { status = 'rejected'; resolution = '問題なし'; }
    if (action === 'hide') {
      resolution = '対象を非表示';
      if (report.target_type === 'portfolio') {
        db.prepare('UPDATE portfolios SET moderation_hidden = 1 WHERE id = ?').run(report.target_id);
      } else if (report.target_type === 'work') {
        db.prepare('UPDATE works SET moderation_hidden = 1 WHERE id = ?').run(report.target_id);
      }
    }
    db.prepare('UPDATE reports SET status = ?, handled_by = ?, resolution = ?, handled_at = ? WHERE id = ?')
      .run(status, actor.id, resolution, nowIso(), reportId);
    audit(db, actor.id, 'report_handle', reportId, { action });
  }

  async function handleApi(ctx, seg) {
    const { req, url } = ctx;
    const method = req.method;
    const pathname = url.pathname;
    ensureCsrf(ctx);
    const apiJson = (status, data) => {
      if (ctx.setCookies.length) ctx.res.setHeader('set-cookie', ctx.setCookies);
      return json(ctx.res, status, data);
    };
    const requireApiUser = () => {
      if (!ctx.user) throw new HttpError(401, 'ログインが必要です。');
      return ctx.user;
    };
    const requireApiEditable = () => {
      const user = requireApiUser();
      if (!canEdit(user)) throw new HttpError(403, '現在は編集できません。');
      return user;
    };

    if (method === 'GET' && pathname === '/api/v1/auth/providers') {
      return apiJson(200, {
        providers: config.discordClientId ? [{ id: 'discord', label: 'Discord' }] : [],
        registration_mode: registrationMode(),
        eligibility: '対象Discordサーバーのメンバーのみ登録・編集・公開できます。閲覧はどなたでもできます。完全無料です。',
      });
    }
    if (method === 'GET' && seg[2] === 'public' && seg[3] === 'portfolios' && seg[4] && !seg[5]) {
      const found = publicPortfolio(seg[4]);
      if (!found) throw new HttpError(404, 'ページが見つかりません。');
      ctx.res.setHeader('cache-control', 'public, max-age=60');
      return apiJson(200, found.snapshot);
    }
    if (method === 'GET' && seg[2] === 'public' && seg[3] === 'portfolios' && seg[5] === 'works' && seg[6]) {
      const found = publicPortfolio(seg[4]);
      const work = found?.snapshot.works.find((w) => w.slug === seg[6] && w.visibility !== 'draft');
      if (!work) throw new HttpError(404, 'ページが見つかりません。');
      return apiJson(200, work);
    }
    if (method === 'POST' && pathname === '/api/v1/public/reports') {
      if (!limiter.check(`report:${clientIp(req)}`, 10, 3600_000)) throw new HttpError(429, '通報が多すぎます。');
      const form = await readForm(ctx);
      checkCsrf(ctx, form);
      const data = form.json || {};
      const id = createReport(data.target_type, data.target_id, data.target_handle, data.category, data.detail, data.reporter_contact);
      return apiJson(201, { id, status: 'open' });
    }

    if (seg[2] === 'admin') {
      const user = requireApiUser();
      if (user.role !== 'admin') throw new HttpError(403, '運営者のみアクセスできます。');
      if (method === 'GET' && pathname === '/api/v1/admin/users') {
        const q = ctx.query.get('q') || '';
        const users = db.prepare(`SELECT u.id, u.handle, u.display_name, u.email, u.role, u.status,
          u.eligible, u.created_at, p.moderation_hidden FROM users u
          LEFT JOIN portfolios p ON p.user_id = u.id
          WHERE u.handle LIKE ? OR u.display_name LIKE ? ORDER BY u.created_at DESC LIMIT 100`)
          .all(`%${q}%`, `%${q}%`);
        return apiJson(200, { users });
      }
      if (method === 'POST' && seg[3] === 'users' && ['suspend', 'unsuspend'].includes(seg[5])) {
        const form = await readForm(ctx);
        checkCsrf(ctx, form);
        adminUserAction(user, seg[4], seg[5], form.json?.reason);
        return apiJson(200, { ok: true });
      }
      if (method === 'GET' && pathname === '/api/v1/admin/reports') {
        return apiJson(200, { reports: db.prepare('SELECT * FROM reports ORDER BY created_at DESC LIMIT 100').all() });
      }
      if (method === 'PATCH' && seg[3] === 'reports' && seg[4]) {
        const form = await readForm(ctx);
        checkCsrf(ctx, form);
        handleReport(user, seg[4], form.json?.action || 'resolve');
        return apiJson(200, { ok: true });
      }
      if (method === 'PUT' && pathname === '/api/v1/admin/registration') {
        const form = await readForm(ctx);
        checkCsrf(ctx, form);
        setRegistrationMode(user, form.json?.mode);
        return apiJson(200, { mode: registrationMode() });
      }
      throw new HttpError(404, '見つかりません。');
    }

    if (seg[2] === 'me') {
      if (method === 'GET' && pathname === '/api/v1/me') {
        const user = requireApiUser();
        const portfolio = portfolioOf(user.id);
        return apiJson(200, {
          user: {
            id: user.id, handle: user.handle, display_name: user.display_name,
            email: user.email, email_verified: !!user.email_verified,
            role: user.role, status: user.status, eligible: user.eligible === null ? null : !!user.eligible,
          },
          portfolio: {
            headline: portfolio.headline, bio: portfolio.bio, location: portfolio.location,
            links: JSON.parse(portfolio.links || '[]'), accent_color: portfolio.accent_color,
            theme: portfolio.theme, visibility: portfolio.visibility,
            skills: JSON.parse(portfolio.skills || '[]'),
            career: JSON.parse(portfolio.career || '[]'),
            published: !!portfolio.published_snapshot, version: portfolio.version,
          },
        });
      }
      if (method === 'PUT' && pathname === '/api/v1/me/portfolio') {
        const user = requireApiEditable();
        const form = await readForm(ctx);
        checkCsrf(ctx, form);
        const portfolio = updateProfile(user, form.json || {});
        return apiJson(200, { ok: true, version: portfolio.version });
      }
      if (method === 'POST' && pathname === '/api/v1/me/portfolio/publish') {
        const user = requireApiEditable();
        const form = await readForm(ctx);
        checkCsrf(ctx, form);
        const snapshot = publish(user, form.json?.visibility || 'public');
        return apiJson(200, { ok: true, visibility: snapshot.visibility, published_at: snapshot.published_at });
      }
      if (method === 'POST' && pathname === '/api/v1/me/portfolio/unpublish') {
        const user = requireApiEditable();
        const form = await readForm(ctx);
        checkCsrf(ctx, form);
        unpublish(user);
        return apiJson(200, { ok: true });
      }
      if (method === 'GET' && pathname === '/api/v1/me/works') {
        const user = requireApiUser();
        return apiJson(200, { works: worksOf(portfolioOf(user.id).id).map(workToObject) });
      }
      if (method === 'POST' && pathname === '/api/v1/me/works') {
        const user = requireApiEditable();
        const form = await readForm(ctx);
        checkCsrf(ctx, form);
        return apiJson(201, workToObject(createWork(user, form.json || {})));
      }
      if (seg[3] === 'works' && seg[4]) {
        if (method === 'GET') {
          const user = requireApiUser();
          return apiJson(200, workToObject(ownWork(user, seg[4])));
        }
        if (method === 'PUT') {
          const user = requireApiEditable();
          const form = await readForm(ctx);
          checkCsrf(ctx, form);
          return apiJson(200, workToObject(updateWork(user, seg[4], form.json || {})));
        }
        if (method === 'DELETE') {
          const user = requireApiEditable();
          const form = await readForm(ctx);
          checkCsrf(ctx, form);
          const work = ownWork(user, seg[4]);
          db.prepare('DELETE FROM works WHERE id = ?').run(work.id);
          touchDraft(user.id);
          return apiJson(200, { ok: true });
        }
      }
      if (method === 'POST' && pathname === '/api/v1/me/media') {
        const user = requireApiEditable();
        if (!limiter.check(`upload:${user.id}`, 60, 3600_000)) throw new HttpError(429, 'アップロードが多すぎます。');
        const form = await readForm(ctx);
        checkCsrf(ctx, form);
        const media = saveMedia(user, form);
        return apiJson(201, { id: media.id, mime: media.mime, byte_size: media.byte_size, url: `/media/${media.id}` });
      }
      if (method === 'DELETE' && seg[3] === 'media' && seg[4]) {
        const user = requireApiEditable();
        const form = await readForm(ctx);
        checkCsrf(ctx, form);
        deleteMedia(user, seg[4]);
        return apiJson(200, { ok: true });
      }
    }
    throw new HttpError(404, '見つかりません。');
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, config.baseUrl);
    const ctx = {
      req, res, url, query: url.searchParams,
      cookies: parseCookies(req), setCookies: [], user: null, csrf: '',
    };
    try {
      await handle(ctx);
    } catch (err) {
      if (res.headersSent) { res.end(); return; }
      const status = err instanceof HttpError ? err.status : 500;
      if (status >= 500) console.error(err);
      const message = status >= 500 ? 'サーバーで問題が発生しました。時間をおいてお試しください。' : err.message;
      if (url.pathname.startsWith('/api/')) {
        if (ctx.setCookies.length) res.setHeader('set-cookie', ctx.setCookies);
        problem(res, status, message, message);
      } else {
        ensureCsrf(ctx);
        send(ctx, status, layout({
          title: 'エラー', user: ctx.user, csrf: ctx.csrf, siteName: config.siteName,
          body: `<h1>${status === 404 ? 'ページが見つかりません' : 'エラー'}</h1><p>${esc(message)}</p><p><a href="/">トップへ戻る</a></p>`,
        }));
      }
    }
  });

  return { server, db };
}

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp, defaultConfig } from '../src/app.mjs';
import { stripImageMetadata, sniffImage } from '../src/util.mjs';

let server;
let db;
let base;
let dataDir;

class Client {
  constructor() { this.cookies = new Map(); }
  async request(method, pathname, { form, json: jsonBody, headers = {}, rawBody } = {}) {
    const finalHeaders = { ...headers };
    if (this.cookies.size) {
      finalHeaders.cookie = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    let body;
    if (form) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(form)) {
        if (Array.isArray(v)) v.forEach((item) => params.append(k, item));
        else if (v !== undefined && v !== null) params.append(k, v);
      }
      if (!params.has('_csrf') && this.cookies.has('csrf')) params.append('_csrf', this.cookies.get('csrf'));
      body = params;
      finalHeaders['content-type'] = 'application/x-www-form-urlencoded';
    } else if (jsonBody !== undefined) {
      body = JSON.stringify(jsonBody);
      finalHeaders['content-type'] = 'application/json';
      if (this.cookies.has('csrf') && !finalHeaders['x-csrf-token']) {
        finalHeaders['x-csrf-token'] = this.cookies.get('csrf');
      }
    } else if (rawBody) {
      body = rawBody;
    }
    const res = await fetch(`${base}${pathname}`, { method, headers: finalHeaders, body, redirect: 'manual' });
    for (const setCookie of res.headers.getSetCookie?.() || []) {
      const [pair] = setCookie.split(';');
      const idx = pair.indexOf('=');
      const name = pair.slice(0, idx);
      const value = pair.slice(idx + 1);
      if (value) this.cookies.set(name, value);
      else this.cookies.delete(name);
    }
    return res;
  }
  get(pathname, opts) { return this.request('GET', pathname, opts); }
  postForm(pathname, form) { return this.request('POST', pathname, { form }); }
  async text(res) { return res.text(); }
}

async function devLogin(client, { email, name = 'テストユーザー', member = true, admin = false, invite } = {}) {
  await client.get('/login');
  return client.postForm('/auth/dev-login', {
    display_name: name, email,
    ...(member ? { member: '1' } : {}),
    ...(admin ? { admin: '1' } : {}),
    ...(invite ? { invite_code: invite } : {}),
  });
}

async function onboard(client, handle, name = 'テストユーザー') {
  return client.postForm('/app/onboarding', { handle, display_name: name, agree: '1' });
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-test-'));
  const config = {
    ...defaultConfig({}),
    dataDir,
    baseUrl: 'http://localhost',
    allowDevLogin: true,
    inviteCodes: ['secret-invite'],
  };
  ({ server, db } = createApp(config));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('health, home and login pages render', async () => {
  const client = new Client();
  assert.equal((await client.get('/healthz')).status, 200);
  const home = await client.text(await client.get('/'));
  assert.match(home, /完全無料/);
  assert.match(home, /どなたでも閲覧できます/);
  const login = await client.text(await client.get('/login'));
  assert.match(login, /開発用ログイン/);
});

test('non-member cannot register; member can onboard', async () => {
  const client = new Client();
  const rejected = await devLogin(client, { email: 'alice@example.com', member: false });
  assert.equal(rejected.status, 200);
  assert.match(await client.text(rejected), /対象Discordサーバーのメンバーだけ/);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM users').get().c, 0);

  const ok = await devLogin(client, { email: 'alice@example.com', name: 'アリス' });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/app/onboarding');

  const reserved = await onboard(client, 'admin', 'アリス');
  assert.match(await client.text(reserved), /予約語|使われています/);
  const done = await onboard(client, 'alice', 'アリス');
  assert.equal(done.status, 303);
  const dashboard = await client.text(await client.get('/app'));
  assert.match(dashboard, /こんにちは、アリスさん/);
});

test('draft is not public; publish snapshot isolates later edits', async () => {
  const client = new Client();
  await devLogin(client, { email: 'alice@example.com', name: 'アリス' });

  let res = await client.request('PUT', '/api/v1/me/portfolio', {
    json: { headline: 'イラストレーター', bio: '自己紹介です', links: [{ label: 'X', url: 'https://example.com/x' }] },
  });
  assert.equal(res.status, 200);
  res = await client.request('POST', '/api/v1/me/works', {
    json: {
      title: 'ポスター制作', summary: '概要', tags: ['デザイン'], visibility: 'public',
      body_blocks: [
        { type: 'heading', text: '見出し' },
        { type: 'paragraph', text: '<script>alert(1)</script>' },
        { type: 'list', text: '項目1\n項目2' },
      ],
      links: [{ label: '詳細', url: 'https://example.com/work' }],
    },
  });
  assert.equal(res.status, 201);
  const work = await res.json();

  const anon = new Client();
  assert.equal((await anon.get('/u/alice')).status, 404);
  assert.equal((await anon.get('/api/v1/public/portfolios/alice')).status, 404);

  res = await client.request('POST', '/api/v1/me/portfolio/publish', { json: { visibility: 'public' } });
  assert.equal(res.status, 200);

  const publicPage = await anon.text(await anon.get('/u/alice'));
  assert.match(publicPage, /アリス/);
  assert.match(publicPage, /ポスター制作/);
  const workPage = await anon.text(await anon.get(`/u/alice/works/${work.slug}`));
  assert.match(workPage, /&lt;script&gt;/);
  assert.doesNotMatch(workPage, /<script>alert/);
  assert.match(workPage, /rel="nofollow ugc noopener"/);
  const sitemap = await anon.text(await anon.get('/sitemap.xml'));
  assert.match(sitemap, /\/u\/alice/);

  // Editing the draft must not change the published snapshot.
  res = await client.request('PUT', '/api/v1/me/portfolio', { json: { headline: '変更後の肩書き', bio: 'x' } });
  assert.equal(res.status, 200);
  const stillOld = await anon.text(await anon.get('/u/alice'));
  assert.match(stillOld, /イラストレーター/);
  assert.doesNotMatch(stillOld, /変更後の肩書き/);

  // Unlisted: reachable by URL, noindex, absent from sitemap.
  res = await client.request('POST', '/api/v1/me/portfolio/publish', { json: { visibility: 'unlisted' } });
  assert.equal(res.status, 200);
  const unlisted = await anon.text(await anon.get('/u/alice'));
  assert.match(unlisted, /変更後の肩書き/);
  assert.match(unlisted, /noindex/);
  assert.doesNotMatch(await anon.text(await anon.get('/sitemap.xml')), /\/u\/alice/);

  await client.request('POST', '/api/v1/me/portfolio/publish', { json: { visibility: 'public' } });
});

test('authz and CSRF are enforced', async () => {
  const anon = new Client();
  await anon.get('/');
  const res = await anon.get('/api/v1/me');
  assert.equal(res.status, 401);
  assert.match(res.headers.get('content-type'), /problem\+json/);

  const bob = new Client();
  await devLogin(bob, { email: 'bob@example.com', name: 'ボブ' });
  await onboard(bob, 'bob', 'ボブ');
  const aliceWorks = db.prepare("SELECT w.id FROM works w JOIN portfolios p ON p.id = w.portfolio_id JOIN users u ON u.id = p.user_id WHERE u.handle = 'alice'").get();
  assert.equal((await bob.get(`/api/v1/me/works/${aliceWorks.id}`)).status, 404);

  // Missing CSRF token on a mutation is rejected.
  const noCsrf = await bob.request('POST', '/api/v1/me/works', {
    json: { title: 'x' }, headers: { 'x-csrf-token': 'wrong' },
  });
  assert.equal(noCsrf.status, 403);
});

test('media upload validates type and strips PNG text chunks', async () => {
  const client = new Client();
  await devLogin(client, { email: 'alice@example.com', name: 'アリス' });
  await client.get('/app/media');

  const badForm = new FormData();
  badForm.append('_csrf', client.cookies.get('csrf'));
  badForm.append('file', new Blob(['not an image'], { type: 'image/png' }), 'x.png');
  const bad = await client.request('POST', '/app/media', { rawBody: badForm });
  assert.equal(bad.status, 400);

  // Minimal PNG: signature + tEXt chunk (secret) + IEND.
  const chunk = (type, data) => {
    const buf = Buffer.alloc(12 + data.length);
    buf.writeUInt32BE(data.length, 0);
    buf.write(type, 4, 'ascii');
    data.copy(buf, 8);
    return buf;
  };
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('tEXt', Buffer.from('Comment\0secret-location')),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  assert.equal(sniffImage(png).mime, 'image/png');
  assert.ok(!stripImageMetadata(png, 'image/png').includes('secret-location'));

  const form = new FormData();
  form.append('_csrf', client.cookies.get('csrf'));
  form.append('alt_text', 'テスト画像');
  form.append('file', new Blob([png], { type: 'image/png' }), 'test.png');
  const res = await client.request('POST', '/app/media', { rawBody: form });
  assert.equal(res.status, 303);

  const media = db.prepare('SELECT * FROM media').get();
  assert.ok(media);
  // Draft media is not public before publishing it.
  const anon = new Client();
  assert.equal((await anon.get(`/media/${media.id}`)).status, 404);
  const own = await client.get(`/media/${media.id}`);
  assert.equal(own.status, 200);
  const bytes = Buffer.from(await own.arrayBuffer());
  assert.ok(!bytes.includes('secret-location'));
});

test('report, admin moderation and registration control', async () => {
  const anon = new Client();
  await anon.get('/u/alice');
  const reportRes = await anon.postForm('/report', {
    target_type: 'portfolio',
    target_id: db.prepare("SELECT p.id FROM portfolios p JOIN users u ON u.id = p.user_id WHERE u.handle='alice'").get().id,
    target_handle: 'alice', category: 'spam', detail: 'テスト通報',
  });
  assert.equal(reportRes.status, 303);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM reports WHERE status='open'").get().c, 1);

  const admin = new Client();
  await devLogin(admin, { email: 'admin@example.com', name: '運営', admin: true });
  await onboard(admin, 'admin-user', '運営');
  const queue = await admin.text(await admin.get('/admin/reports'));
  assert.match(queue, /テスト通報/);

  const reportId = db.prepare('SELECT id FROM reports').get().id;
  const handled = await admin.request('PATCH', `/api/v1/admin/reports/${reportId}`, { json: { action: 'resolve' } });
  assert.equal(handled.status, 200);
  assert.equal(db.prepare('SELECT status FROM reports WHERE id = ?').get(reportId).status, 'resolved');

  // Closing registration blocks new users but not existing logins.
  await admin.request('PUT', '/api/v1/admin/registration', { json: { mode: 'closed' } });
  const newcomer = new Client();
  const blocked = await devLogin(newcomer, { email: 'new@example.com' });
  assert.match(await newcomer.text(blocked), /新規登録を受け付けていません/);
  const aliceAgain = new Client();
  const relogin = await devLogin(aliceAgain, { email: 'alice@example.com', name: 'アリス' });
  assert.equal(relogin.status, 303);
  await admin.request('PUT', '/api/v1/admin/registration', { json: { mode: 'open' } });

  // Invite mode requires a valid code.
  await admin.request('PUT', '/api/v1/admin/registration', { json: { mode: 'invite' } });
  const invited = new Client();
  assert.match(await invited.text(await devLogin(invited, { email: 'inv@example.com' })), /招待制/);
  const invitedOk = await devLogin(invited, { email: 'inv@example.com', invite: 'secret-invite' });
  assert.equal(invitedOk.status, 303);
  await admin.request('PUT', '/api/v1/admin/registration', { json: { mode: 'open' } });
});

test('departed member: editing stops, page stays until admin acts, rejoin restores', async () => {
  // Alice leaves the server.
  const alice = new Client();
  const login = await devLogin(alice, { email: 'alice@example.com', name: 'アリス', member: false });
  assert.equal(login.status, 303);
  const dashboard = await alice.text(await alice.get('/app'));
  assert.match(dashboard, /所属が確認できなかったため、編集と公開操作を止めています/);
  assert.match(dashboard, /公開中のページの扱いは運営者が確認して対処します/);

  const editAttempt = await alice.get('/app/profile');
  assert.equal(editAttempt.status, 303); // redirected away from the editor
  const apiAttempt = await alice.request('PUT', '/api/v1/me/portfolio', { json: { headline: 'x' } });
  assert.equal(apiAttempt.status, 403);

  // Public page remains visible until an admin acts.
  const anon = new Client();
  assert.equal((await anon.get('/u/alice')).status, 200);

  // Admin sees the departed user and hides the page.
  const admin = new Client();
  await devLogin(admin, { email: 'admin@example.com', name: '運営', admin: true });
  const adminHome = await admin.text(await admin.get('/admin'));
  assert.match(adminHome, /離脱者の対処/);
  assert.match(adminHome, /アリス/);
  const aliceId = db.prepare("SELECT id FROM users WHERE handle = 'alice'").get().id;
  await admin.get('/admin');
  await admin.postForm(`/admin/users/${aliceId}/hide`, {});
  assert.equal((await anon.get('/u/alice')).status, 404);

  // Export and account settings remain available while departed.
  const zipRes = await alice.get('/app/export');
  assert.equal(zipRes.status, 200);
  const zip = Buffer.from(await zipRes.arrayBuffer());
  assert.equal(zip.subarray(0, 2).toString(), 'PK');
  assert.ok(zip.includes('data.json'));

  // Rejoining restores editing; admin unhides the page.
  const rejoined = new Client();
  await devLogin(rejoined, { email: 'alice@example.com', name: 'アリス', member: true });
  assert.equal((await rejoined.get('/app/profile')).status, 200);
  await admin.postForm(`/admin/users/${aliceId}/unhide`, {});
  assert.equal((await anon.get('/u/alice')).status, 200);
});

test('skills, career and tag filter (FR-E10 / FR-P03 / FR-P04)', async () => {
  const alice = new Client();
  await devLogin(alice, { email: 'alice@example.com', name: 'アリス', member: true });
  // API objects form; duplicates and blank career titles are dropped.
  let res = await alice.request('PUT', '/api/v1/me/portfolio', {
    json: {
      headline: 'イラストレーター', bio: '自己紹介です',
      skills: ['イラスト', '動画編集', 'イラスト', ''],
      career: [
        { period: '2024年4月〜', title: '○○サークル', description: 'ポスター制作を担当' },
        { period: '2023年', title: '', description: 'タイトルなしは除外' },
      ],
    },
  });
  assert.equal(res.status, 200);
  const me = await (await alice.get('/api/v1/me')).json();
  assert.deepEqual(me.portfolio.skills, ['イラスト', '動画編集']);
  assert.equal(me.portfolio.career.length, 1);

  // A partial update that omits skills/career must not wipe them.
  res = await alice.request('PUT', '/api/v1/me/portfolio', { json: { headline: 'イラストレーター', bio: '自己紹介です' } });
  assert.equal(res.status, 200);
  const me2 = await (await alice.get('/api/v1/me')).json();
  assert.deepEqual(me2.portfolio.skills, ['イラスト', '動画編集']);

  // Second work with a different tag, then publish.
  res = await alice.request('POST', '/api/v1/me/works', {
    json: { title: '動画作品', summary: '概要', tags: ['動画'], visibility: 'public', body_blocks: [] },
  });
  assert.equal(res.status, 201);
  await alice.request('POST', '/api/v1/me/portfolio/publish', { json: { visibility: 'public' } });

  const anon = new Client();
  const page = await anon.text(await anon.get('/u/alice'));
  assert.match(page, /<h2>スキル<\/h2>/);
  assert.match(page, /動画編集/);
  assert.match(page, /<h2>経歴<\/h2>/);
  assert.match(page, /○○サークル/);
  assert.match(page, /ポスター制作/);
  assert.match(page, /ポスター制作/);
  assert.match(page, /動画作品/);

  const filtered = await anon.text(await anon.get('/u/alice?tag=' + encodeURIComponent('動画')));
  assert.match(filtered, /動画作品/);
  assert.doesNotMatch(filtered, /<h3>ポスター制作<\/h3>/);
  const noMatch = await anon.text(await anon.get('/u/alice?tag=' + encodeURIComponent('存在しない')));
  assert.match(noMatch, /作品はありません/);

  // Public API snapshot carries skills/career too.
  const snap = await (await anon.get('/api/v1/public/portfolios/alice')).json();
  assert.deepEqual(snap.profile.skills, ['イラスト', '動画編集']);
  assert.equal(snap.profile.career[0].title, '○○サークル');
});

test('GUI publish flow: no dead public link, no draft trap, owner-facing 404', async () => {
  const carol = new Client();
  await devLogin(carol, { email: 'carol@example.com', name: 'キャロル' });
  await onboard(carol, 'carol', 'キャロル');

  // Before publishing, the dashboard must not present the (404ing) public
  // URL as a live link, and must say why it does not open yet.
  const dashBefore = await carol.text(await carol.get('/app'));
  assert.doesNotMatch(dashBefore, /<a[^>]*href="\/u\/carol"/);
  assert.match(dashBefore, /まだ公開されていないため/);
  // The publish form must not offer "draft" (pressing 公開する with draft
  // selected used to unpublish the page).
  const publishSelect = dashBefore.match(/<select name="visibility">([\s\S]*?)<\/select>/)[1];
  assert.doesNotMatch(publishSelect, /value="draft"/);
  assert.match(publishSelect, /value="public"/);

  // The owner opening their own unpublished URL gets an explanation and a
  // way to fix it; an anonymous visitor still gets a plain 404.
  const owner404 = await carol.get('/u/carol');
  assert.equal(owner404.status, 404);
  assert.match(await carol.text(owner404), /まだ公開されていません/);
  const anon = new Client();
  const anon404 = await anon.get('/u/carol');
  assert.equal(anon404.status, 404);
  assert.doesNotMatch(await anon.text(anon404), /まだ公開されていません/);

  // A draft work is called out on the dashboard instead of silently
  // missing from the published page.
  await carol.request('POST', '/api/v1/me/works', {
    json: { title: '下書き作品', visibility: 'draft', body_blocks: [] },
  });
  await carol.request('POST', '/api/v1/me/works', {
    json: { title: '公開作品', visibility: 'public', body_blocks: [] },
  });
  // Japanese titles get readable work URLs, not random strings.
  const slugs = db.prepare("SELECT w.slug FROM works w JOIN portfolios p ON p.id = w.portfolio_id JOIN users u ON u.id = p.user_id WHERE u.handle = 'carol' ORDER BY w.created_at").all().map((r) => r.slug);
  assert.deepEqual(slugs, ['work', 'work-2']);
  const dashWithDraft = await carol.text(await carol.get('/app'));
  assert.match(dashWithDraft, /一覧に出ない作品があります/);
  assert.match(dashWithDraft, /下書き 1件/);

  // Publish through the GUI form, then the page is reachable by anyone,
  // including with a capitalised handle in the shared URL.
  const published = await carol.postForm('/app/publish', { visibility: 'public' });
  assert.equal(published.status, 303);
  const dashAfter = await carol.text(await carol.get('/app'));
  assert.match(dashAfter, /<a[^>]*href="\/u\/carol"/);
  const publicPage = await anon.text(await anon.get('/u/carol'));
  assert.match(publicPage, /公開作品/);
  assert.doesNotMatch(publicPage, /下書き作品/);
  assert.equal((await anon.get('/u/Carol')).status, 200);
  assert.equal((await anon.get('/u/CAROL')).status, 200);

  // Posting "draft" to the publish endpoint (stale form) must not
  // unpublish the page.
  await carol.postForm('/app/publish', { visibility: 'draft' });
  assert.equal((await anon.get('/u/carol')).status, 200);

  // Editing after publishing surfaces an "unpublished changes" warning.
  await carol.request('PUT', '/api/v1/me/portfolio', { json: { headline: '新しい肩書き' } });
  // updated_at has second-level resolution in practice; force the gap the
  // staleness check looks for instead of sleeping in the test.
  db.prepare("UPDATE portfolios SET published_at = '2000-01-01T00:00:00.000Z' WHERE user_id = (SELECT id FROM users WHERE handle = 'carol')").run();
  const dashStale = await carol.text(await carol.get('/app'));
  assert.match(dashStale, /まだ公開ページに反映されていません/);
  const profilePage = await carol.text(await carol.get('/app/profile'));
  assert.match(profilePage, /まだ公開ページに反映されていません/);
});

test('account deletion removes data and reserves the handle', async () => {
  const bob = new Client();
  await devLogin(bob, { email: 'bob@example.com', name: 'ボブ' });
  await bob.get('/app/settings');
  const res = await bob.postForm('/app/delete-account', { confirm_handle: 'bob' });
  assert.equal(res.status, 303);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM users WHERE handle = 'bob'").get().c, 0);

  const reuse = new Client();
  await devLogin(reuse, { email: 'bob2@example.com', name: 'ボブ2' });
  const attempt = await onboard(reuse, 'bob', 'ボブ2');
  assert.match(await reuse.text(attempt), /使われています/);
});

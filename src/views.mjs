import { esc, safeUrl } from './util.mjs';

export function layout({ title, body, user = null, csrf = '', noindex = false, og = null, siteName = 'ポートフォリオ' }) {
  const nav = user
    ? `<a href="/app">ホーム</a><a href="/app/works">作品</a><a href="/app/profile">プロフィール</a><a href="/app/media">画像</a><a href="/app/settings">設定</a>${user.role === 'admin' ? '<a href="/admin">運営</a>' : ''}`
    : `<a href="/help">ヘルプ</a><a href="/login" class="btn btn-small">ログイン</a>`;
  const bottomNav = user
    ? `<nav class="bottom-nav"><a href="/app">ホーム</a><a href="/app/works">作品</a><a href="/app/profile">プロフィール</a><a href="/app/settings">設定</a></nav>`
    : '';
  const ogTags = og
    ? `<meta property="og:title" content="${esc(og.title)}"><meta property="og:description" content="${esc(og.description || '')}"><meta property="og:type" content="profile">${og.image ? `<meta property="og:image" content="${esc(og.image)}">` : ''}<meta name="description" content="${esc(og.description || '')}">`
    : `<meta name="description" content="非技術者でもGUIで作れる、完全無料のポートフォリオプラットフォーム">`;
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} | ${esc(siteName)}</title>
${noindex ? '<meta name="robots" content="noindex,nofollow">' : ''}
${ogTags}
<meta name="csrf-token" content="${esc(csrf)}">
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header class="site-header">
  <a class="logo" href="/">${esc(siteName)}</a>
  <nav class="main-nav">${nav}</nav>
</header>
<main class="container">${body}</main>
<footer class="site-footer">
  <a href="/terms">利用規約</a><a href="/privacy">プライバシーポリシー</a><a href="/help">ヘルプ</a><a href="/contact">お問い合わせ</a>
  <span class="muted">完全無料でご利用いただけます</span>
</footer>
${bottomNav}
<script src="/app.js" defer></script>
</body>
</html>`;
}

export function flash(query) {
  if (query.get('saved')) return '<p class="notice ok">保存しました。</p>';
  if (query.get('published')) return '<p class="notice ok">公開しました。</p>';
  if (query.get('error')) return `<p class="notice error">${esc(query.get('error'))}</p>`;
  if (query.get('notice')) return `<p class="notice">${esc(query.get('notice'))}</p>`;
  return '';
}

export function csrfField(csrf) {
  return `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
}

export function renderBlocks(blocks) {
  return (blocks || []).map((b) => {
    const text = esc(b.text || '');
    switch (b.type) {
      case 'heading': return `<h3>${text}</h3>`;
      case 'quote': return `<blockquote>${text.replaceAll('\n', '<br>')}</blockquote>`;
      case 'list': return `<ul>${String(b.text || '').split('\n').filter(Boolean).map((li) => `<li>${esc(li)}</li>`).join('')}</ul>`;
      case 'link': {
        const url = safeUrl(b.url);
        return url ? `<p><a class="btn btn-outline" href="${esc(url)}" rel="nofollow ugc noopener" target="_blank">${text || esc(url)}</a></p>` : '';
      }
      default: return `<p>${text.replaceAll('\n', '<br>')}</p>`;
    }
  }).join('\n');
}

export function renderLinks(links) {
  const items = (links || []).filter((l) => safeUrl(l.url));
  if (!items.length) return '';
  return `<ul class="link-list">${items.map((l) =>
    `<li><a href="${esc(safeUrl(l.url))}" rel="nofollow ugc noopener" target="_blank">${esc(l.label || l.url)}</a></li>`).join('')}</ul>`;
}

function workCard(handle, work) {
  const cover = work.cover_media_id
    ? `<img class="work-cover" src="/media/${esc(work.cover_media_id)}" alt="${esc(work.title)}" loading="lazy">`
    : '<div class="work-cover work-cover-empty" aria-hidden="true"></div>';
  const tags = (work.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('');
  return `<article class="work-card">
    <a href="/u/${esc(handle)}/works/${esc(work.slug)}">${cover}
    <h3>${esc(work.title || '（無題）')}</h3></a>
    ${work.summary ? `<p>${esc(work.summary)}</p>` : ''}
    ${tags ? `<p class="tags">${tags}</p>` : ''}
  </article>`;
}

/** Render a portfolio snapshot (published) or a draft-shaped object (preview). */
export function renderPortfolio(snapshot, { preview = false, activeTag = '' } = {}) {
  const p = snapshot.profile;
  const accent = /^#[0-9a-fA-F]{6}$/.test(p.accent_color || '') ? p.accent_color : '#2563eb';
  const listed = snapshot.works.filter((w) =>
    preview ? true : (snapshot.visibility === 'public' ? w.visibility === 'public' : w.visibility !== 'draft'));
  // Tag filter (FR-P03): only tags actually present on listed works are offered,
  // and an unknown tag simply yields an empty list with a way back.
  const allTags = [...new Set(listed.flatMap((w) => w.tags || []))];
  const tag = allTags.includes(activeTag) ? activeTag : (activeTag || '');
  const shown = tag ? listed.filter((w) => (w.tags || []).includes(tag)) : listed;
  const basePath = preview ? '/app/preview' : `/u/${encodeURIComponent(p.handle || '')}`;
  const tagFilter = allTags.length ? `<nav class="tag-filter" aria-label="タグで絞り込む">
    <a class="tag${tag ? '' : ' tag-active'}" href="${basePath}">すべて</a>
    ${allTags.map((t) => `<a class="tag${t === tag ? ' tag-active' : ''}" href="${basePath}?tag=${encodeURIComponent(t)}">${esc(t)}</a>`).join('')}
  </nav>` : '';
  const skills = Array.isArray(p.skills) ? p.skills.filter(Boolean) : [];
  const skillsHtml = skills.length
    ? `<h2>スキル</h2><p class="tags">${skills.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</p>` : '';
  const career = Array.isArray(p.career) ? p.career.filter((e) => e && e.title) : [];
  const careerHtml = career.length ? `<h2>経歴</h2><ol class="career-list">${career.map((e) => `<li>
    ${e.period ? `<span class="career-period">${esc(e.period)}</span>` : ''}
    <strong>${esc(e.title)}</strong>
    ${e.description ? `<p>${esc(e.description).replaceAll('\n', '<br>')}</p>` : ''}
  </li>`).join('')}</ol>` : '';
  const avatar = p.avatar_media_id
    ? `<img class="avatar" src="/media/${esc(p.avatar_media_id)}" alt="${esc(p.display_name)}">`
    : `<div class="avatar avatar-empty" aria-hidden="true">${esc((p.display_name || '?').slice(0, 1))}</div>`;
  return `<section class="portfolio theme-${esc(p.theme || 'simple')}" style="--accent:${accent}">
    ${preview ? '<p class="notice">これは下書きプレビューです。公開ページにはまだ反映されていません。</p>' : ''}
    <div class="profile-head">${avatar}
      <div><h1>${esc(p.display_name)}</h1>
      ${p.headline ? `<p class="headline">${esc(p.headline)}</p>` : ''}
      ${p.location ? `<p class="muted">${esc(p.location)}</p>` : ''}
      ${p.show_email && p.email ? `<p><a href="mailto:${esc(p.email)}">${esc(p.email)}</a></p>` : ''}
      </div>
    </div>
    ${p.bio ? `<div class="bio">${esc(p.bio).replaceAll('\n', '<br>')}</div>` : ''}
    ${renderLinks(p.links)}
    ${skillsHtml}
    ${careerHtml}
    <h2>作品・実績</h2>
    ${tagFilter}
    ${shown.length
      ? `<div class="work-grid">${shown.map((w) => workCard(p.handle, w)).join('')}</div>`
      : `<p class="muted">${tag ? `タグ「${esc(tag)}」の作品はありません。` : '公開中の作品はまだありません。'}</p>`}
  </section>`;
}

export function renderWorkDetail(snapshot, work) {
  const p = snapshot.profile;
  const accent = /^#[0-9a-fA-F]{6}$/.test(p.accent_color || '') ? p.accent_color : '#2563eb';
  const cover = work.cover_media_id
    ? `<img class="work-cover-large" src="/media/${esc(work.cover_media_id)}" alt="${esc(work.title)}">` : '';
  const meta = [work.period, work.role].filter(Boolean).map(esc).join(' / ');
  const tags = (work.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('');
  return `<article class="portfolio" style="--accent:${accent}">
    <p><a href="/u/${esc(p.handle)}">← ${esc(p.display_name)} のページへ戻る</a></p>
    <h1>${esc(work.title || '（無題）')}</h1>
    ${meta ? `<p class="muted">${meta}</p>` : ''}
    ${tags ? `<p class="tags">${tags}</p>` : ''}
    ${cover}
    ${work.summary ? `<p class="lead">${esc(work.summary)}</p>` : ''}
    <div class="work-body">${renderBlocks(work.body_blocks)}</div>
    ${renderLinks(work.links)}
  </article>`;
}

export function reportForm(csrf, targetType, targetId, handle) {
  return `<details class="report-box">
  <summary>このページを通報する</summary>
  <form method="post" action="/report">
    ${csrfField(csrf)}
    <input type="hidden" name="target_type" value="${esc(targetType)}">
    <input type="hidden" name="target_id" value="${esc(targetId)}">
    <input type="hidden" name="target_handle" value="${esc(handle)}">
    <label>理由
      <select name="category" required>
        <option value="spam">スパム・宣伝</option>
        <option value="inappropriate">不適切なコンテンツ</option>
        <option value="copyright">著作権・権利侵害</option>
        <option value="impersonation">なりすまし</option>
        <option value="other">その他</option>
      </select>
    </label>
    <label>詳細（任意）<textarea name="detail" rows="3" maxlength="2000"></textarea></label>
    <label>連絡先メール（任意）<input type="email" name="reporter_contact"></label>
    <button class="btn btn-outline" type="submit">通報を送信</button>
  </form>
</details>`;
}

export const VISIBILITY_LABELS = {
  draft: '下書き（自分だけ）',
  unlisted: 'リンクを知っている人のみ',
  public: '公開（検索にも載る）',
};

export function visibilityOptions(current) {
  return Object.entries(VISIBILITY_LABELS)
    .map(([v, label]) => `<option value="${v}"${v === current ? ' selected' : ''}>${label}</option>`).join('');
}

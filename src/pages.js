import { APP_NAME, APP_VERSION, PROMPT_VERSION } from './constants.js';
import { publicConfig } from './config.js';
import { escapeHtml as h } from './http-utils.js';

const NAV_ITEMS = [
  { key: 'overview', href: '/', label: 'Overview' },
  { key: 'queue', href: '/queue', label: 'Review' },
  { key: 'activity', href: '/activity', label: 'Activity' },
  { key: 'setup', href: '/setup', label: 'Setup' },
];

const BADGE_LABELS = {
  flagged: 'Flagged',
  uncertain: 'Uncertain',
  safe: 'Safe',
  error: 'Analysis error',
  locked: 'Locked',
  kept: 'Kept',
  lock_queued: 'Moving to Locked',
  lock_failed: 'Move failed',
};

function brandMark() {
  return `<svg class="brand-mark" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
    <path d="M16 3.5 26 7v8.2c0 6.1-4 10.5-10 13.3-6-2.8-10-7.2-10-13.3V7l10-3.5Z" fill="currentColor" opacity=".16"/>
    <path d="M16 3.5 26 7v8.2c0 6.1-4 10.5-10 13.3-6-2.8-10-7.2-10-13.3V7l10-3.5Z" fill="none" stroke="currentColor" stroke-width="1.8"/>
    <path d="m11 16 3.4 3.4L21.5 12" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;
}

function formatDay(iso) {
  if (!iso) {
    return 'Date unknown';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return 'Date unknown';
  }
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

function formatDateTime(iso) {
  if (!iso) {
    return '—';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }
  return `${new Intl.DateTimeFormat('en-CA', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(date)} UTC`;
}

function confidencePercent(confidence) {
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) {
    return null;
  }
  return `${Math.round(confidence * 100)}%`;
}

function displayCategories(asset) {
  return (asset.categories ?? [])
    .map((category) => category.replaceAll('_', ' '))
    .filter(Boolean);
}

function badge(label, kind) {
  return `<span class="badge badge-${kind}">${h(label)}</span>`;
}

function verdictBadge(asset) {
  if (asset.analysis_status === 'flagged') {
    return badge('Flagged', 'flag');
  }
  if (asset.analysis_status === 'uncertain') {
    return badge('Uncertain', 'uncertain');
  }
  if (asset.analysis_status === 'error') {
    return badge('Analysis error', 'error');
  }
  if (asset.analysis_status === 'safe') {
    return badge('Safe', 'safe');
  }
  return badge('Pending', 'neutral');
}

function reviewBadge(asset) {
  if (asset.review_status === 'locked') {
    return badge('Locked', 'locked');
  }
  if (asset.review_status === 'kept') {
    return badge('Kept', 'kept');
  }
  if (asset.review_status === 'lock_failed') {
    return badge('Move failed', 'error');
  }
  if (asset.review_status === 'lock_queued') {
    return badge('Moving to Locked', 'locked');
  }
  return verdictBadge(asset);
}

function nav(active, counts) {
  return NAV_ITEMS.map((item) => {
    const current = item.key === active ? ' aria-current="page"' : '';
    const count = item.key === 'queue' && counts.pendingReview > 0 ? counts.pendingReview : '';
    return `<a class="nav-link${item.key === active ? ' is-active' : ''}" href="${item.href}"${current}>${item.label}<span class="nav-badge" data-badge="pendingReview"${count ? '' : ' hidden'}>${count ? h(count) : ''}</span></a>`;
  }).join('');
}

function layout({
  title,
  active,
  counts,
  content,
  page = '',
  showNav = true,
  footerNote = '',
}) {
  const pageTitle = `${h(title)} · ${APP_NAME}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="robots" content="noindex, nofollow">
  <title>${pageTitle}</title>
  <link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/static/styles.css">
</head>
<body data-page="${h(page)}" data-poll-status="${showNav ? 'true' : 'false'}" data-initial-pending="${counts?.pendingReview ?? 0}">
  <a class="skip-link" href="#main">Skip to content</a>
  ${showNav ? `<header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="/" aria-label="${APP_NAME} overview">${brandMark()}<span>${APP_NAME}</span></a>
      <nav class="main-nav" aria-label="Primary">${nav(active, counts)}</nav>
      <form class="logout-form" method="post" action="/logout">
        <button class="btn btn-ghost btn-small" type="submit">Sign out</button>
      </form>
    </div>
  </header>` : ''}
  <main id="main" class="page-shell" tabindex="-1">
    ${showNav ? '<noscript><div class="alert alert-warning" role="status">JavaScript is required for scan controls and review actions.</div></noscript>' : ''}
    ${content}
  </main>
  <footer class="site-footer">
    <span>${APP_NAME} ${APP_VERSION} · Local review, explicit approval</span>
    <span>${footerNote}</span>
  </footer>
  <div id="toast" class="toast" role="status" aria-live="polite" hidden></div>
  ${showNav ? '<script src="/static/app.js" defer></script>' : ''}
</body>
</html>`;
}

export function loginPage({ error = '', password = '' } = {}) {
  return layout({
    title: 'Sign in',
    active: null,
    counts: { pendingReview: 0 },
    page: 'login',
    showNav: false,
    content: `<section class="login-shell" aria-labelledby="login-title">
      <div class="login-brand">${brandMark()}<span>${APP_NAME}</span></div>
      <div class="login-card panel">
        <p class="eyebrow">Private review queue</p>
        <h1 id="login-title">Sign in to your review desk</h1>
        <p class="lede">This screen can reveal flagged media and move it in Immich. Keep it on your own network.</p>
        ${error ? `<div class="alert alert-error" role="alert">${h(error)}</div>` : ''}
        <form method="post" action="/login" class="stack-form">
          <label for="password">App password</label>
          <input id="password" name="password" type="password" autocomplete="current-password" required autofocus value="${h(password)}">
          <button class="btn btn-primary btn-wide" type="submit">Sign in</button>
        </form>
        <p class="fine-print">Set the password with <code>APP_PASSWORD</code> in your container settings.</p>
      </div>
    </section>`,
  });
}

function scanStateLabel(state) {
  return {
    queued: 'Queued',
    running: 'Running',
    paused: 'Paused',
    failed: 'Needs retry',
    completed: 'Completed',
    cancelled: 'Cancelled',
  }[state] ?? 'Not started';
}

function scanStateKind(state) {
  if (state === 'running' || state === 'queued') {
    return 'running';
  }
  if (state === 'paused') {
    return 'paused';
  }
  if (state === 'failed') {
    return 'error';
  }
  if (state === 'completed') {
    return 'completed';
  }
  return 'neutral';
}

function scanCounters(scan) {
  return `<dl class="scan-stats">
    <div><dt>Found</dt><dd data-scan="discovered">${scan.discovered}</dd></div>
    <div><dt>Analyzed</dt><dd data-scan="analyzed">${scan.analyzed}</dd></div>
    <div><dt>Flagged</dt><dd data-scan="flagged">${scan.flagged}</dd></div>
    <div><dt>Uncertain</dt><dd data-scan="uncertain">${scan.uncertain}</dd></div>
    <div><dt>Errors</dt><dd data-scan="errors">${scan.errors}</dd></div>
  </dl>`;
}

function scanControls(currentScan) {
  if (!currentScan) {
    return `<button class="btn btn-primary" type="button" data-action="scan-start">Start scan</button>
      <button class="btn btn-secondary" type="button" data-action="scan-force" title="Re-analyze non-final items already in the review queue">Rescan all</button>`;
  }
  if (currentScan.state === 'queued' || currentScan.state === 'running') {
    return `<button class="btn btn-secondary" type="button" data-action="scan-pause">Pause</button>
      <button class="btn btn-ghost" type="button" data-action="scan-cancel">Cancel</button>`;
  }
  if (currentScan.state === 'paused') {
    return `<button class="btn btn-primary" type="button" data-action="scan-resume">Resume scan</button>
      <button class="btn btn-ghost" type="button" data-action="scan-cancel">Cancel</button>`;
  }
  if (currentScan.state === 'failed') {
    return `<button class="btn btn-primary" type="button" data-action="scan-resume">Retry scan</button>
      <button class="btn btn-ghost" type="button" data-action="scan-cancel">Cancel</button>`;
  }
  return '';
}

function scanPanel({ counts, currentScan, latestScan }) {
  if (currentScan) {
    const label = scanStateLabel(currentScan.state);
    let description = '';
    if (currentScan.phase === 'enumerate') {
      description = 'Finding your images and videos in Immich. Analysis starts once the list is complete.';
    } else if (currentScan.state === 'paused') {
      description = 'Paused with its place saved. Resume to continue where it stopped.';
    } else if (currentScan.state === 'failed') {
      description = 'The scan stopped before finishing. Retry continues from the saved point.';
    } else {
      description = 'Analyzing Immich images and sampled video frames one at a time. You can review finished items while this runs.';
    }
    const progress = currentScan.phase === 'analyze'
      ? `<progress id="scan-progress" max="${Math.max(Number(currentScan.discovered), 1)}" value="${Math.min(Number(currentScan.analyzed), Math.max(Number(currentScan.discovered), 1))}">${currentScan.analyzed} of ${currentScan.discovered}</progress>`
      : '<progress id="scan-progress">Discovering images and videos</progress>';
    return `<section class="panel scan-panel" aria-labelledby="scan-heading">
      <div class="scan-head">
        <div>
          <p class="eyebrow">Scan status</p>
          <h2 id="scan-heading">Scan #${h(currentScan.id)} <span class="scan-state scan-state-${scanStateKind(currentScan.state)}">${h(label)}</span></h2>
          <p class="muted">${h(description)}</p>
        </div>
        <div class="action-row">${scanControls(currentScan)}</div>
      </div>
      ${progress}
      ${scanCounters(currentScan)}
      ${currentScan.error ? `<div class="alert alert-error" role="alert"><strong>Scan stopped:</strong> ${h(currentScan.error)}</div>` : ''}
    </section>`;
  }

  let summary = 'No scans yet. VaultSweep has not sent any media to your model.';
  if (latestScan?.state === 'completed') {
    summary = `Last scan completed ${formatDateTime(latestScan.finished_at)}. ${latestScan.analyzed} items finished with ${latestScan.errors} error${latestScan.errors === 1 ? '' : 's'}.`;
  } else if (latestScan?.state === 'cancelled') {
    summary = `Last scan was cancelled ${formatDateTime(latestScan.finished_at)}. ${latestScan.analyzed} items were analyzed before it stopped.`;
  }
  const waiting = counts.awaitingAnalysis > 0
    ? `<div class="alert alert-info">${counts.awaitingAnalysis} item${counts.awaitingAnalysis === 1 ? ' is' : 's are'} waiting for analysis. Start a scan to continue.</div>`
    : '';
  return `<section class="panel scan-panel" aria-labelledby="scan-heading">
    <div class="scan-head">
      <div>
        <p class="eyebrow">Scan status</p>
        <h2 id="scan-heading">Ready when you are <span class="scan-state scan-state-neutral">Idle</span></h2>
        <p class="muted">${h(summary)}</p>
      </div>
      <div class="action-row">${scanControls(null)}</div>
    </div>
    ${waiting}
  </section>`;
}

function statCard({ href, label, value, hint = '', stat = '', primary = false }) {
  return `<a class="stat-card${primary ? ' stat-card-primary' : ''}" href="${href}">
    <span class="stat-label">${h(label)}</span>
    <strong class="stat-value"${stat ? ` data-stat="${stat}"` : ''}>${h(value)}</strong>
    <span class="stat-hint">${h(hint)}</span>
  </a>`;
}

export function dashboardPage({ counts, currentScan, latestScan, config }) {
  const attention = counts.needsAttention > 0
    ? `<div class="alert alert-warning" role="status"><strong>${counts.needsAttention} item${counts.needsAttention === 1 ? '' : 's'} need attention.</strong> Open <a href="/activity?filter=needs_attention">Needs attention</a> to retry an analysis or a failed Locked move.</div>`
    : '';
  const moving = counts.lockQueued > 0
    ? `<div class="alert alert-info" role="status"><strong>${counts.lockQueued} approved item${counts.lockQueued === 1 ? ' is' : 's are'} being moved to Locked.</strong> Watch <a href="/activity?filter=all">Activity</a> for the result.</div>`
    : '';
  const content = `
    <section class="page-heading">
      <div>
        <p class="eyebrow">Overview</p>
        <h1>Your library, screened locally.</h1>
        <p class="lede">VaultSweep sends Immich previews and sampled video frames to your local vision model, gathers anything flagged for a private review, and moves only what you approve into Immich’s Locked Folder.</p>
      </div>
      <div class="heading-note">
        <span class="status-dot" aria-hidden="true"></span>
        <span><strong>${h(config.openai.model)}</strong><br><span class="muted">${h(config.immich.url)}</span></span>
      </div>
    </section>
    ${moving}
    ${attention}
    ${scanPanel({ counts, currentScan, latestScan })}
    <section class="stat-grid" aria-label="Library review summary">
      ${statCard({ href: '/queue', label: 'Needs review', value: counts.pendingReview, hint: `${counts.flaggedPending} flagged · ${counts.uncertainPending} uncertain`, stat: 'pendingReview', primary: true })}
      ${statCard({ href: '/activity?filter=all', label: 'Awaiting analysis', value: counts.awaitingAnalysis, hint: 'New or retried media', stat: 'awaitingAnalysis' })}
      ${statCard({ href: '/activity?filter=locked', label: 'Locked in Immich', value: counts.locked, hint: 'Protected by your Immich PIN', stat: 'locked' })}
      ${statCard({ href: '/activity?filter=kept', label: 'Kept in library', value: counts.kept, hint: 'Reviewed and left untouched', stat: 'kept' })}
    </section>
    <div class="two-column">
      <section class="panel" aria-labelledby="how-heading">
        <p class="eyebrow">The flow</p>
        <h2 id="how-heading">Scan. Review. Lock.</h2>
        <ol class="step-list">
          <li><span class="step-number">1</span><div><h3>Scan your library</h3><p>Images and videos in your timeline and archive are checked. Locked, hidden, trashed, offline, partner-owned, and non-image/video assets are skipped.</p></div></li>
          <li><span class="step-number">2</span><div><h3>Review in private</h3><p>Flagged and uncertain images and videos collect here. Thumbnails stay blurred until you reveal them, and nothing in Immich changes yet.</p></div></li>
          <li><span class="step-number">3</span><div><h3>Approve the move</h3><p>“Move to Locked” calls Immich with <code>visibility: locked</code>. Immich removes the item from albums and shares and protects it with your PIN.</p></div></li>
        </ol>
      </section>
      <div class="stack">
        <section class="panel" aria-labelledby="privacy-heading">
          <p class="eyebrow">Privacy</p>
          <h2 id="privacy-heading">Built to keep media local</h2>
          <p>Only Immich previews and sampled video frames are sent, and only to the model endpoint you configured. VaultSweep stores asset IDs, filenames, dates, and classification notes in SQLite—not media copies.</p>
          <p>Supporting details: <a href="/setup">connection setup</a>.</p>
        </section>
        <section class="panel mini-panel" aria-labelledby="safety-heading">
          <p class="eyebrow">Human in the loop</p>
          <h2 id="safety-heading">No automatic locking</h2>
          <p>Safe results are left out of the queue. Flagged and uncertain results wait for you. Nothing is deleted, and the app cannot unlock an item.</p>
        </section>
      </div>
    </div>`;
  return layout({ title: 'Overview', active: 'overview', counts, content, page: 'overview' });
}

function pagination({ page, pages, total, basePath, filter }) {
  if (pages <= 1) {
    return '';
  }
  const hrefFor = (number) => {
    const params = new URLSearchParams();
    if (filter && filter !== 'all') {
      params.set('filter', filter);
    }
    if (number > 1) {
      params.set('page', String(number));
    }
    const query = params.toString();
    return `${basePath}${query ? `?${query}` : ''}`;
  };
  return `<nav class="pagination" aria-label="Pagination">
    ${page > 1 ? `<a class="btn btn-secondary btn-small" href="${h(hrefFor(page - 1))}" rel="prev">Previous</a>` : '<span></span>'}
    <span class="page-of">Page ${page} of ${pages} · ${total} item${total === 1 ? '' : 's'}</span>
    ${page < pages ? `<a class="btn btn-secondary btn-small" href="${h(hrefFor(page + 1))}" rel="next">Next</a>` : '<span></span>'}
  </nav>`;
}

function queueTabs({ counts, filter }) {
  const tabs = [
    { key: 'all', label: 'All', count: counts.pendingReview },
    { key: 'flagged', label: 'Flagged', count: counts.flaggedPending },
    { key: 'uncertain', label: 'Uncertain', count: counts.uncertainPending },
  ];
  return tabs.map((tab) => {
    const href = tab.key === 'all' ? '/queue' : `/queue?filter=${tab.key}`;
    const active = filter === tab.key;
    return `<a class="filter-tab${active ? ' is-active' : ''}" href="${href}"${active ? ' aria-current="page"' : ''}>${tab.label}<span>${tab.count}</span></a>`;
  }).join('');
}

function renderQueueCard(asset) {
  const id = asset.immich_id;
  const isVideo = asset.media_type === 'VIDEO';
  const filename = asset.filename || (isVideo ? 'Untitled video' : 'Untitled image');
  const pct = confidencePercent(asset.confidence);
  const categories = displayCategories(asset);
  const badgeHtml = verdictBadge(asset);
  return `<article class="review-card" data-asset-card="${h(id)}">
    <div class="thumb-wrap">
      <div class="thumb-fallback">Preview unavailable</div>
      <img class="thumb sensitive" data-thumb src="/api/assets/${encodeURIComponent(id)}/thumbnail" alt="Preview of ${h(filename)}" loading="lazy" decoding="async">
      <div class="blur-hint" aria-hidden="true"><span class="blur-lock"></span>Thumbnail hidden</div>
      <div class="thumb-select">
        <label class="select-control">
          <input type="checkbox" data-select-asset value="${h(id)}">
          <span class="sr-only">Select ${h(filename)}</span>
        </label>
      </div>
      <div class="thumb-badge">${badgeHtml}</div>
    </div>
    <div class="card-body">
      <div class="card-title-row">
        <h2 class="card-title" title="${h(filename)}">${h(filename)}</h2>
        ${pct ? `<span class="confidence">${pct}</span>` : ''}
      </div>
      <p class="card-date">${isVideo ? 'Video · ' : ''}${h(formatDay(asset.created_at))}</p>
      ${categories.length ? `<div class="chips">${categories.map((category) => `<span class="chip">${h(category)}</span>`).join('')}</div>` : ''}
      <p class="reason">${h(asset.reason || 'The model did not add a reason.')}</p>
      <div class="card-actions">
        <button class="btn btn-lock btn-small" type="button" data-action="lock" data-id="${h(id)}" aria-label="Move ${h(filename)} to Immich Locked">Move to Locked</button>
        <button class="btn btn-secondary btn-small" type="button" data-action="keep" data-id="${h(id)}" aria-label="Keep ${h(filename)} in Immich">Keep</button>
      </div>
    </div>
  </article>`;
}

function lockDialog() {
  return `<dialog id="lock-dialog" class="dialog" aria-labelledby="lock-dialog-title">
    <div class="dialog-body">
      <p class="eyebrow">Confirm Immich change</p>
      <h2 id="lock-dialog-title">Move to Immich Locked?</h2>
      <p id="lock-dialog-text"></p>
      <div class="alert alert-warning dialog-note">Immich removes locked images from the timeline, albums, and shared links. You will need your Immich PIN to view them. VaultSweep cannot undo this move.</div>
      <div class="dialog-actions">
        <button class="btn btn-secondary" type="button" id="lock-cancel">Cancel</button>
        <button class="btn btn-lock" type="button" id="lock-confirm">Move to Locked</button>
      </div>
    </div>
  </dialog>`;
}

export function queuePage({ assets, counts, filter = 'all', page = 1, pages = 1, total = 0 }) {
  const safeFilter = ['all', 'flagged', 'uncertain'].includes(filter) ? filter : 'all';
  const cards = assets.map(renderQueueCard).join('');
  let empty = '';
  if (assets.length === 0) {
    let message = 'Nothing is waiting for review in this view.';
    let link = '<a class="btn btn-secondary" href="/queue">View all review items</a>';
    if (counts.tracked === 0) {
      message = 'No media has been scanned yet. Start with the overview and run your first scan.';
      link = '<a class="btn btn-primary" href="/">Go to overview</a>';
    } else if (counts.awaitingAnalysis > 0) {
      message = 'Analysis is still running or queued. New results will collect here. Refresh this page after a few moments.';
      link = '<a class="btn btn-secondary" href="/">View scan progress</a>';
    } else if (safeFilter !== 'all' && counts.pendingReview > 0) {
      message = 'No items match this filter right now.';
    } else if (counts.pendingReview === 0) {
      message = 'The queue is clear. New flagged or uncertain items will appear here after your next scan.';
      link = '<a class="btn btn-secondary" href="/activity">View activity</a>';
    }
    empty = `<div class="empty-state">
      <div class="empty-icon" aria-hidden="true"></div>
      <h2>Nothing here to review</h2>
      <p>${h(message)}</p>
      ${link}
    </div>`;
  }
  const queuedNote = counts.lockQueued > 0
    ? `<div class="alert alert-info" role="status"><strong>${counts.lockQueued} approved item${counts.lockQueued === 1 ? '' : 's'} queued for Immich Locked.</strong> They have left the review queue. <a href="/activity?filter=all">Track progress in Activity</a>.</div>`
    : '';
  const content = `
    <section class="page-heading">
      <div>
        <p class="eyebrow">Private review</p>
        <h1>Review queue</h1>
        <p class="lede">Only items you mark Move to Locked are changed in Immich. Keep leaves an item exactly where it is.</p>
      </div>
      ${assets.length ? `<div class="heading-actions">
        <button class="btn btn-secondary" type="button" id="reveal-toggle" aria-pressed="false">Reveal thumbnails</button>
        <a class="btn btn-ghost" href="/queue${safeFilter === 'all' ? '' : `?filter=${safeFilter}`}">Refresh</a>
      </div>` : ''}
    </section>
    ${queuedNote}
    <div class="queue-toolbar">
      <div class="filter-tabs" aria-label="Filter review queue">${queueTabs({ counts, filter: safeFilter })}</div>
      <p class="blur-note"><span class="inline-eye" aria-hidden="true"></span>Thumbnails are blurred until revealed.</p>
    </div>
    ${assets.length ? `<div class="bulk-bar" aria-label="Bulk review actions">
      <label class="select-all"><input type="checkbox" id="select-all"><span>Select all on this page</span></label>
      <span class="selection-count" id="selection-count" aria-live="polite">0 selected</span>
      <div class="bulk-actions">
        <button class="btn btn-secondary btn-small" type="button" id="bulk-keep" disabled>Keep selected</button>
        <button class="btn btn-lock btn-small" type="button" id="bulk-lock" disabled>Move selected to Locked</button>
      </div>
    </div>` : ''}
    ${assets.length ? `<section class="review-grid" id="review-grid" aria-label="Media waiting for review">${cards}</section>` : empty}
    ${pagination({ page, pages, total, basePath: '/queue', filter: safeFilter })}
    ${lockDialog()}`;
  return layout({ title: 'Review queue', active: 'queue', counts, content, page: 'queue' });
}

function renderActivityRow(asset) {
  const id = asset.immich_id;
  const filename = asset.filename || (asset.media_type === 'VIDEO' ? 'Untitled video' : 'Untitled image');
  let badgeHtml = reviewBadge(asset);
  let detail = `Updated ${formatDateTime(asset.updated_at)}`;
  let error = '';
  let actions = '';

  if (asset.analysis_status === 'error' && asset.review_status === 'pending') {
    badgeHtml = badge('Analysis error', 'error');
    error = asset.last_error || 'Analysis failed without an error message.';
    actions = `<button class="btn btn-primary btn-small" type="button" data-action="retry-analysis" data-id="${h(id)}">Retry analysis</button>`;
  } else if (asset.review_status === 'lock_failed') {
    badgeHtml = badge('Move failed', 'error');
    error = asset.lock_error || 'Immich did not confirm the move.';
    actions = `<button class="btn btn-primary btn-small" type="button" data-action="retry-lock" data-id="${h(id)}">Retry move</button>
      <button class="btn btn-secondary btn-small" type="button" data-action="keep" data-id="${h(id)}">Keep in library</button>`;
  } else if (asset.review_status === 'locked') {
    badgeHtml = badge('Locked', 'locked');
    detail = `Moved ${formatDateTime(asset.locked_at)} · Protected in Immich by its PIN`;
  } else if (asset.review_status === 'kept') {
    badgeHtml = badge('Kept', 'kept');
    detail = `Kept ${formatDateTime(asset.updated_at)} · No Immich change was made`;
    actions = `<button class="btn btn-secondary btn-small" type="button" data-action="return-review" data-id="${h(id)}">Return to review</button>`;
  }

  const pct = confidencePercent(asset.confidence);
  const categories = displayCategories(asset);
  const reason = asset.reason
    ? `<p class="activity-reason">${h(asset.reason)}</p>`
    : '';
  const chips = categories.length
    ? `<div class="chips">${categories.map((category) => `<span class="chip">${h(category)}</span>`).join('')}</div>`
    : '';
  return `<article class="activity-row">
    <div class="activity-main">
      <div class="activity-title-row">
        <h2 class="activity-title">${h(filename)}</h2>
        ${badgeHtml}
      </div>
      <p class="activity-meta">${h(detail)} · Created ${h(formatDay(asset.created_at))}${pct ? ` · Model confidence ${pct}` : ''}</p>
      ${reason}
      ${chips}
      ${error ? `<div class="alert alert-error activity-error"><strong>${asset.analysis_status === 'error' && asset.review_status === 'pending' ? 'Analysis failed' : 'Move failed'}:</strong> ${h(error)}</div>` : ''}
    </div>
    ${actions ? `<div class="activity-actions">${actions}</div>` : ''}
  </article>`;
}

function activityTabs({ tabCounts, filter }) {
  const tabs = [
    { key: 'all', label: 'All', count: tabCounts.all },
    { key: 'needs_attention', label: 'Needs attention', count: tabCounts.needs_attention },
    { key: 'locked', label: 'Locked', count: tabCounts.locked },
    { key: 'kept', label: 'Kept', count: tabCounts.kept },
  ];
  return tabs.map((tab) => {
    const href = tab.key === 'all' ? '/activity' : `/activity?filter=${tab.key}`;
    const active = filter === tab.key;
    return `<a class="filter-tab${active ? ' is-active' : ''}" href="${href}"${active ? ' aria-current="page"' : ''}>${tab.label}<span>${tab.count}</span></a>`;
  }).join('');
}

export function activityPage({
  assets,
  counts,
  filter = 'all',
  page = 1,
  pages = 1,
  total = 0,
  tabCounts,
}) {
  const safeFilter = ['all', 'needs_attention', 'locked', 'kept'].includes(filter) ? filter : 'all';
  const rows = assets.map(renderActivityRow).join('');
  let emptyTitle = 'No decisions yet.';
  let emptyText = 'Items you lock or keep will be recorded here, along with any failures that need another try.';
  if (safeFilter === 'locked' && assets.length === 0) {
    emptyTitle = 'Nothing is locked yet.';
    emptyText = 'Approve an item in the review queue and its move to Immich Locked will appear here.';
  } else if (safeFilter === 'kept' && assets.length === 0) {
    emptyTitle = 'Nothing has been kept yet.';
    emptyText = 'Use Keep in the review queue for items that should stay unchanged in Immich.';
  } else if (safeFilter === 'needs_attention' && assets.length === 0) {
    emptyTitle = 'Nothing needs attention.';
    emptyText = 'Failed analyses and failed Locked moves will collect here with a retry option.';
  }
  const empty = assets.length === 0
    ? `<div class="empty-state"><div class="empty-icon" aria-hidden="true"></div><h2>${h(emptyTitle)}</h2><p>${h(emptyText)}</p><a class="btn btn-secondary" href="/queue">Go to review queue</a></div>`
    : '';
  const content = `
    <section class="page-heading">
      <div>
        <p class="eyebrow">Decisions and recovery</p>
        <h1>Activity</h1>
        <p class="lede">A record of what was locked, kept, or needs another attempt. Locked media previews are never shown here—Immich protects the files behind your PIN—but the review record stays for your audit.</p>
      </div>
    </section>
    <div class="queue-toolbar">
      <div class="filter-tabs" aria-label="Filter activity">${activityTabs({ tabCounts, filter: safeFilter })}</div>
    </div>
    ${assets.length ? `<section class="activity-list" aria-label="Activity">${rows}</section>` : empty}
    ${pagination({ page, pages, total, basePath: '/activity', filter: safeFilter })}`;
  return layout({ title: 'Activity', active: 'activity', counts, content, page: 'activity' });
}

function configRow(label, value, note = '') {
  return `<div class="config-row">
    <dt>${h(label)}</dt>
    <dd>${h(value)}${note ? `<span class="config-note">${h(note)}</span>` : ''}</dd>
  </div>`;
}

export function setupPage({ config, counts = { pendingReview: 0 } }) {
  const view = publicConfig(config);
  const keyPermissions = ['asset.read', 'asset.view', 'asset.update', 'user.read'];
  const content = `
    <section class="page-heading">
      <div>
        <p class="eyebrow">Connections and safety</p>
        <h1>Setup</h1>
        <p class="lede">Configuration is read from container environment variables at start-up. Secrets stay on the server and are never sent to this page.</p>
      </div>
    </section>
    <div class="two-column setup-layout">
      <section class="panel" aria-labelledby="connection-heading">
        <p class="eyebrow">Live checks</p>
        <h2 id="connection-heading">Test your connections</h2>
        <p>Check that VaultSweep sees Immich v4 with the right API-key permissions, and that the local model endpoint answers.</p>
        <div class="action-row">
          <button class="btn btn-primary" type="button" data-action="diagnostics">Test connections</button>
        </div>
        <div id="diagnostics-result" class="diagnostics-result" aria-live="polite"></div>
        <div class="alert alert-info">The model check sends a tiny text-only prompt, not media. It may take a few seconds depending on your local model.</div>
      </section>
      <section class="panel" aria-labelledby="config-heading">
        <p class="eyebrow">Current configuration</p>
        <h2 id="config-heading">This container</h2>
        <dl class="config-list">
          ${configRow('Immich URL', view.immichUrl)}
          ${configRow('Immich API key', view.immichApiKeyConfigured ? 'Configured' : 'Missing')}
          ${configRow('Model endpoint', view.openaiBaseUrl)}
          ${configRow('Vision model', view.openaiModel)}
          ${configRow('Model API key', view.openaiApiKeyConfigured ? 'Configured' : 'Not set (optional)')}
          ${configRow('Data directory', view.dataDir)}
          ${configRow('Listening port', String(view.port))}
          ${configRow('Secure session cookie', view.cookieSecure ? 'On' : 'Off', view.cookieSecure ? 'Use only behind HTTPS' : 'Turn on with COOKIE_SECURE=true behind HTTPS')}
          ${configRow('Model timeout', `${Math.round(view.modelTimeoutMs / 1000)}s`)}
          ${configRow('Immich timeout', `${Math.round(view.immichTimeoutMs / 1000)}s`)}
          ${configRow('Prompt version', PROMPT_VERSION)}
          ${configRow('Video sample frames', String(view.videoFrameCount))}
          ${configRow('Video size limit', `${view.videoMaxMb} MB`)}
        </dl>
      </section>
    </div>
    <div class="two-column setup-layout">
      <section class="panel" aria-labelledby="permissions-heading">
        <p class="eyebrow">Least privilege</p>
        <h2 id="permissions-heading">Immich API key</h2>
        <p>Create a key for the Immich user whose library you want to review. Give it only these permissions:</p>
        <ul class="permission-list">
          ${keyPermissions.map((permission) => `<li><code>${h(permission)}</code><span>${h({
            'asset.read': 'Find images and videos and read their metadata',
            'asset.view': 'Fetch preview thumbnails and video playback for analysis',
            'asset.update': 'Move approved media to Locked',
            'user.read': 'Read your user ID so partner-owned media is skipped',
          }[permission])}</span></li>`).join('')}
        </ul>
        <p class="fine-print">No delete, album, or sharing permissions are requested. VaultSweep never edits the Immich database or media files.</p>
      </section>
      <section class="panel" aria-labelledby="data-heading">
        <p class="eyebrow">Data handling</p>
        <h2 id="data-heading">What leaves this container?</h2>
        <ul class="check-list">
          <li><strong>To Immich:</strong> search, thumbnail, and video-playback requests, plus your explicit <code>visibility: locked</code> updates.</li>
          <li><strong>To your local model:</strong> one Immich preview image per photo, or up to ${h(String(view.videoFrameCount))} sampled video frames, plus the screening prompt.</li>
          <li><strong>Stored in SQLite:</strong> Immich IDs, filenames, media type, dates, verdicts, confidence, categories, short reasons, and action status.</li>
          <li><strong>Never stored here:</strong> permanent copies of images or videos, Immich API keys, or model API keys.</li>
        </ul>
        <p class="fine-print">Videos are temporarily downloaded to the container's private temp directory to extract frames, then deleted after analysis. Review screens can reveal sensitive media. Keep this app on a LAN or VPN, or publish it behind HTTPS with a strong <code>APP_PASSWORD</code>. Back up <code>/config</code> if you want to keep its SQLite history.</p>
      </section>
    </div>`;
  return layout({ title: 'Setup', active: 'setup', counts, content, page: 'setup' });
}

export function errorPage({ status = 404, title = 'Not found', message = 'That page does not exist.' } = {}) {
  return layout({
    title: String(title),
    active: null,
    counts: { pendingReview: 0 },
    page: 'error',
    showNav: false,
    content: `<section class="message-page">
      <p class="eyebrow">Error ${h(status)}</p>
      <h1>${h(title)}</h1>
      <p class="lede">${h(message)}</p>
      <a class="btn btn-primary" href="/">Return to overview</a>
    </section>`,
  });
}

export function forbiddenPage(message = 'That request was blocked by the same-origin security check.') {
  return layout({
    title: 'Request refused',
    active: null,
    counts: { pendingReview: 0 },
    page: 'error',
    showNav: false,
    content: `<section class="message-page">
      <p class="eyebrow">Security check</p>
      <h1>Request refused</h1>
      <p class="lede">${h(message)}</p>
      <p><a class="btn btn-primary" href="/login">Go to sign in</a></p>
    </section>`,
  });
}

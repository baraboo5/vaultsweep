(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const toast = $('#toast');
  let toastTimer = null;
  let pendingLockIds = null;

  function showToast(message, kind = 'info') {
    if (!toast) {
      return;
    }
    window.clearTimeout(toastTimer);
    toast.hidden = false;
    toast.textContent = message;
    toast.dataset.kind = kind;
    window.requestAnimationFrame(() => toast.classList.add('is-visible'));
    toastTimer = window.setTimeout(() => {
      toast.classList.remove('is-visible');
      window.setTimeout(() => {
        toast.hidden = true;
      }, 180);
    }, kind === 'error' ? 6500 : 4200);
  }

  async function api(path, { method = 'POST', body } = {}) {
    const headers = {
      accept: 'application/json',
      'x-vaultsweep-request': '1',
    };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    let response;
    try {
      response = await fetch(path, {
        method,
        headers,
        credentials: 'same-origin',
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new Error('Could not reach VaultSweep. Check that the container is running and try again.');
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (response.status === 401) {
      window.location.href = '/login';
      const error = new Error('Your session ended. Sign in again.');
      error.handled = true;
      throw error;
    }
    if (!response.ok) {
      const error = new Error(data?.message || `Request failed (HTTP ${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async function withBusyButton(button, task) {
    if (!button || button.dataset.busy === 'true') {
      return;
    }
    button.dataset.busy = 'true';
    button.disabled = true;
    try {
      await task();
    } catch (error) {
      if (!error.handled) {
        showToast(error.message || 'The request failed.', 'error');
      }
    } finally {
      button.dataset.busy = 'false';
      button.disabled = false;
    }
  }

  async function reloadAfter(button, task) {
    await withBusyButton(button, async () => {
      await task();
      window.location.reload();
    });
  }

  async function queueLock(ids) {
    const result = await api('/api/review/lock', { body: { ids } });
    if (result.queued > 0 || result.alreadyQueued > 0) {
      window.location.reload();
      return;
    }
    if (result.alreadyLocked > 0) {
      throw new Error('Those images are already locked in Immich.');
    }
    throw new Error('No eligible images were queued. Refresh to see their latest status.');
  }

  function getSelectedIds() {
    return $$('[data-select-asset]:checked').map((input) => input.value);
  }

  function updateSelection() {
    const boxes = $$('[data-select-asset]');
    const selected = boxes.filter((box) => box.checked);
    const count = selected.length;
    const countLabel = $('#selection-count');
    if (countLabel) {
      countLabel.textContent = `${count} selected`;
    }
    const keepButton = $('#bulk-keep');
    const lockButton = $('#bulk-lock');
    if (keepButton) {
      keepButton.disabled = count === 0;
    }
    if (lockButton) {
      lockButton.disabled = count === 0;
    }
    for (const box of boxes) {
      const card = box.closest('.review-card');
      if (card) {
        card.classList.toggle('is-selected', box.checked);
      }
    }
    const selectAll = $('#select-all');
    if (selectAll) {
      selectAll.checked = boxes.length > 0 && selected.length === boxes.length;
      selectAll.indeterminate = selected.length > 0 && selected.length < boxes.length;
    }
  }

  function openLockDialog(ids) {
    const dialog = $('#lock-dialog');
    if (!dialog || typeof dialog.showModal !== 'function') {
      const noun = ids.length === 1 ? 'this image' : `these ${ids.length} images`;
      if (window.confirm(`Move ${noun} to Immich Locked? They will be removed from your timeline, albums, and shared links and require your Immich PIN to view.`)) {
        queueLock(ids).catch((error) => {
          if (!error.handled) {
            showToast(error.message || 'The move could not be queued.', 'error');
          }
        });
      }
      return;
    }
    pendingLockIds = [...ids];
    const text = $('#lock-dialog-text');
    if (text) {
      text.textContent = ids.length === 1
        ? 'Move this image into Immich’s PIN-protected Locked Folder?'
        : `Move these ${ids.length} selected images into Immich’s PIN-protected Locked Folder?`;
    }
    dialog.showModal();
  }

  function wireLockDialog() {
    const dialog = $('#lock-dialog');
    if (!dialog) {
      return;
    }
    const cancel = $('#lock-cancel');
    const confirm = $('#lock-confirm');
    cancel?.addEventListener('click', () => dialog.close());
    confirm?.addEventListener('click', async () => {
      if (!pendingLockIds || pendingLockIds.length === 0 || confirm.dataset.busy === 'true') {
        return;
      }
      const ids = [...pendingLockIds];
      confirm.dataset.busy = 'true';
      confirm.disabled = true;
      try {
        await queueLock(ids);
      } catch (error) {
        if (!error.handled) {
          showToast(error.message || 'The move could not be queued.', 'error');
        }
        confirm.dataset.busy = 'false';
        confirm.disabled = false;
      }
    });
    dialog.addEventListener('close', () => {
      pendingLockIds = null;
      if (confirm) {
        confirm.dataset.busy = 'false';
        confirm.disabled = false;
      }
    });
  }

  function wireQueue() {
    const boxes = $$('[data-select-asset]');
    if (boxes.length === 0) {
      return;
    }
    for (const box of boxes) {
      box.addEventListener('change', updateSelection);
    }
    const selectAll = $('#select-all');
    selectAll?.addEventListener('change', () => {
      for (const box of boxes) {
        box.checked = selectAll.checked;
      }
      updateSelection();
    });
    $('#bulk-keep')?.addEventListener('click', (event) => {
      const button = event.currentTarget;
      const ids = getSelectedIds();
      if (ids.length === 0) {
        return;
      }
      withBusyButton(button, async () => {
        const result = await api('/api/review/keep', { body: { ids } });
        if (result.kept === 0) {
          throw new Error('None of the selected images can be kept from their current state. Refresh and try again.');
        }
        window.location.reload();
      });
    });
    $('#bulk-lock')?.addEventListener('click', () => {
      const ids = getSelectedIds();
      if (ids.length > 0) {
        openLockDialog(ids);
      }
    });
    const reveal = $('#reveal-toggle');
    const grid = $('#review-grid');
    reveal?.addEventListener('click', () => {
      if (!grid) {
        return;
      }
      const revealed = grid.classList.toggle('is-revealed');
      reveal.setAttribute('aria-pressed', String(revealed));
      reveal.textContent = revealed ? 'Hide thumbnails' : 'Reveal thumbnails';
    });
    for (const image of $$('img[data-thumb]')) {
      const markUnavailable = () => image.closest('.thumb-wrap')?.classList.add('thumb-error');
      image.addEventListener('error', markUnavailable);
      if (image.complete && image.naturalWidth === 0) {
        markUnavailable();
      }
    }
    updateSelection();
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  function diagnosticCard(title, ok, lines, errors = []) {
    const card = element('div', `diagnostic-card ${ok ? 'is-ok' : 'is-bad'}`);
    const heading = element('h3');
    heading.append(document.createTextNode(title), element('span', `badge ${ok ? 'badge-safe' : 'badge-error'}`, ok ? 'OK' : 'Needs attention'));
    card.append(heading);
    if (lines.length > 0) {
      const list = element('ul');
      for (const line of lines) {
        list.append(element('li', '', line));
      }
      card.append(list);
    }
    for (const error of errors) {
      const alert = element('div', 'alert alert-error', error);
      alert.setAttribute('role', 'alert');
      card.append(alert);
    }
    return card;
  }

  function renderDiagnostics(host, data) {
    host.replaceChildren();
    const immich = data.immich ?? { ok: false, errors: ['No Immich diagnostic result was returned.'] };
    const immichLines = [
      `Server version: ${immich.version || 'not reported'}`,
      `API key: ${immich.apiKeyName || 'not named'}`,
      `Owner identity: ${immich.ownerId ? 'verified' : 'not verified'}`,
      `Permissions reported: ${immich.permissions?.length ? immich.permissions.join(', ') : 'none'}`,
    ];
    if (immich.missingPermissions?.length) {
      immichLines.push(`Missing permissions: ${immich.missingPermissions.join(', ')}`);
    }
    host.append(diagnosticCard('Immich', Boolean(immich.ok), immichLines, immich.errors ?? []));

    const model = data.model ?? { ok: false, error: 'No model diagnostic result was returned.' };
    const modelLines = [`Model: ${model.model || 'not reported'}`];
    if (model.reply) {
      modelLines.push(`Reply: ${model.reply}`);
    }
    const modelErrors = model.ok ? [] : [model.error || 'The local model did not answer successfully.'];
    host.append(diagnosticCard('Local model', Boolean(model.ok), modelLines, modelErrors));
  }

  async function runDiagnostics(button) {
    const host = $('#diagnostics-result');
    if (!host) {
      return;
    }
    await withBusyButton(button, async () => {
      button.textContent = 'Testing connections…';
      host.replaceChildren(element('p', 'muted', 'Waiting for Immich and the local model…'));
      try {
        const data = await api('/api/diagnostics', { method: 'GET' });
        renderDiagnostics(host, data);
      } catch (error) {
        if (!error.handled) {
          host.replaceChildren(diagnosticCard('Connection check failed', false, [], [error.message || 'The check failed.']));
        }
      } finally {
        button.textContent = 'Test connections';
      }
    });
  }

  function wireActions() {
    document.addEventListener('click', (event) => {
      const button = event.target.closest('[data-action]');
      if (!button || button.disabled) {
        return;
      }
      const action = button.dataset.action;
      const id = button.dataset.id;
      if (action === 'diagnostics') {
        runDiagnostics(button);
        return;
      }
      if (action === 'scan-start') {
        reloadAfter(button, () => api('/api/scan', { body: {} }));
        return;
      }
      if (action === 'scan-force') {
        if (!window.confirm('Rescan all non-final items with the current model? Images already in the review queue will be analyzed again. Kept and locked images are untouched.')) {
          return;
        }
        reloadAfter(button, () => api('/api/scan', { body: { force: true } }));
        return;
      }
      if (action === 'scan-pause') {
        reloadAfter(button, () => api('/api/scan/pause', { body: {} }));
        return;
      }
      if (action === 'scan-resume') {
        reloadAfter(button, () => api('/api/scan/resume', { body: {} }));
        return;
      }
      if (action === 'scan-cancel') {
        if (!window.confirm('Cancel this scan? Unanalyzed images will stay unanalyzed until you start another scan.')) {
          return;
        }
        reloadAfter(button, () => api('/api/scan/cancel', { body: {} }));
        return;
      }
      if (action === 'lock') {
        if (id) {
          openLockDialog([id]);
        }
        return;
      }
      if (action === 'keep') {
        if (!id) {
          return;
        }
        reloadAfter(button, async () => {
          const result = await api('/api/review/keep', { body: { ids: [id] } });
          if (result.kept === 0) {
            throw new Error('That image can no longer be kept from its current state. Refresh to see its latest status.');
          }
        });
        return;
      }
      if (action === 'return-review') {
        if (!id) {
          return;
        }
        reloadAfter(button, () => api('/api/review/return', { body: { id } }));
        return;
      }
      if (action === 'retry-analysis') {
        if (!id) {
          return;
        }
        reloadAfter(button, () => api('/api/review/retry-analysis', { body: { id } }));
        return;
      }
      if (action === 'retry-lock') {
        if (!id) {
          return;
        }
        reloadAfter(button, async () => {
          const result = await api('/api/review/lock', { body: { ids: [id] } });
          if (result.queued === 0) {
            throw new Error('That move could not be queued again. Refresh to see its latest status.');
          }
        });
      }
    });
  }

  function updateStatus(status) {
    const counts = status?.counts;
    if (!counts) {
      return;
    }
    for (const node of $$('[data-stat]')) {
      const key = node.dataset.stat;
      if (key in counts) {
        node.textContent = String(counts[key]);
      }
    }
    for (const node of $$('[data-badge="pendingReview"]')) {
      const value = Number(counts.pendingReview) || 0;
      node.textContent = value > 0 ? String(value) : '';
      node.hidden = value === 0;
    }
    const scan = status.currentScan;
    if (!scan) {
      return;
    }
    for (const node of $$('[data-scan]')) {
      const key = node.dataset.scan;
      if (key in scan) {
        node.textContent = String(scan[key]);
      }
    }
    const progress = $('#scan-progress');
    if (progress) {
      if (scan.phase === 'analyze') {
        progress.max = Math.max(Number(scan.discovered) || 0, 1);
        progress.value = Math.min(Number(scan.analyzed) || 0, progress.max);
      } else {
        progress.removeAttribute('value');
      }
    }
  }

  let refreshing = false;
  let previousScanId = null;
  let previousScanState = null;
  async function refreshStatus() {
    if (document.hidden || refreshing) {
      return;
    }
    refreshing = true;
    try {
      const status = await api('/api/status', { method: 'GET' });
      updateStatus(status);
      const current = status.currentScan;
      if (document.body.dataset.page === 'overview') {
        if (previousScanId && !current) {
          window.location.reload();
          return;
        }
        if (
          previousScanId &&
          current &&
          previousScanId === current.id &&
          ['queued', 'running'].includes(previousScanState) &&
          current.state === 'failed'
        ) {
          window.location.reload();
          return;
        }
      }
      previousScanId = current?.id ?? null;
      previousScanState = current?.state ?? null;
    } catch {
      // Status polling is best-effort; explicit actions surface their own errors.
    } finally {
      refreshing = false;
    }
  }

  function init() {
    wireLockDialog();
    wireQueue();
    wireActions();
    if (document.body.dataset.pollStatus === 'true' && document.body.dataset.page !== 'login') {
      window.setInterval(refreshStatus, 4000);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();

import { renamePastedImage } from '../../shared/image.js';
/** Upload panel, file browser, token management and backups. */

import {
  ApiError,
  BACKUP_DOWNLOAD_URL,
  backupStatus,
  createToken,
  listTokens,
  logout,
  revokeToken,
  runBackup,
} from './api.js';
import { copyText } from './clipboard.js';
import { FileBrowser } from './files.js';
import type { ApiToken } from '../../shared/types.js';
import { humanizeError } from '../../shared/types.js';
import { UploadQueue, isFinished } from './upload.js';
import type { UploadTask } from '../../shared/types.js';
import {
  byId,
  copyRow,
  copyWithFeedback,
  el,
  formatBytes,
  formatTime,
  formatUtc,
  replace,
  toast,
} from './ui.js';

const DEFAULT_MAX_SIZE = 50 * 1024 * 1024;

export async function initApp(): Promise<void> {
  // Access control lives on the server: `/` only serves this page to a signed-in
  // admin and redirects everyone else.
  byId('api-base-hint').textContent = window.location.origin;

  const activateTab = initTabs();

  const maxSize = Number(document.body.dataset.maxUploadSize ?? DEFAULT_MAX_SIZE);
  const queue = new UploadQueue(Number.isFinite(maxSize) ? maxSize : DEFAULT_MAX_SIZE);

  const dropZone = byId('drop-zone');
  const fileInput = byId<HTMLInputElement>('file-input');
  const queueList = byId('queue');

  const browser = new FileBrowser({
    list: byId('file-list'),
    loadMore: byId<HTMLButtonElement>('load-more'),
    search: byId<HTMLInputElement>('search'),
    batch: {
      toggle: byId<HTMLButtonElement>('toggle-select'),
      bar: byId('batch-bar'),
      count: byId('batch-count'),
      selectAll: byId<HTMLButtonElement>('batch-select-all'),
      copyUrls: byId<HTMLButtonElement>('batch-copy-urls'),
      copyMarkdown: byId<HTMLButtonElement>('batch-copy-markdown'),
      deleteSelected: byId<HTMLButtonElement>('batch-delete'),
      cancel: byId<HTMLButtonElement>('batch-cancel'),
    },
  });

  // -- upload surface -------------------------------------------------------

  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      fileInput.click();
    }
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files.length > 0) {
      queue.add(Array.from(fileInput.files));
    }
    fileInput.value = '';
  });

  // Drag & drop. Both events must be cancelled or the browser navigates away
  // from the page to open the dropped file.
  for (const eventName of ['dragenter', 'dragover'] as const) {
    dropZone.addEventListener(eventName, (event) => {
      event.preventDefault();
      dropZone.classList.add('drop-zone-active');
    });
  }
  for (const eventName of ['dragleave', 'dragend'] as const) {
    dropZone.addEventListener(eventName, () => {
      dropZone.classList.remove('drop-zone-active');
    });
  }
  dropZone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropZone.classList.remove('drop-zone-active');

    const files = event.dataTransfer?.files;
    if (files && files.length > 0) {
      queue.add(Array.from(files));
    }
  });

  // Ctrl+V anywhere on the page.
  document.addEventListener('paste', (event) => {
    const items = event.clipboardData?.items;
    if (!items) return;

    const files: File[] = [];
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      // Only images come through as files on paste; name them sensibly.
      if (file) files.push(renamePastedImage(file));
    }

    if (files.length > 0) {
      event.preventDefault();
      activateTab('upload');
      queue.add(files);
    }
  });

  // Re-render the queue whenever it changes, and sync fresh uploads into the gallery.
  const queueWrap = byId('queue-wrap');
  const copyAllUrls = byId<HTMLButtonElement>('copy-all-urls');
  const copyAllMarkdown = byId<HTMLButtonElement>('copy-all-markdown');
  const syncedUploads = new Set<string>();
  let queueFrame = 0;
  const completedTasks = () =>
    queue.list().filter((t) => (t.state === 'success' || t.state === 'duplicate') && t.result?.file);
  const syncUploadedFiles = () => {
    for (const task of queue.list()) {
      if (task.state === 'success' && task.result?.file && !task.result.deduplicated && !syncedUploads.has(task.key)) {
        syncedUploads.add(task.key);
        browser.addUploaded(task.result.file);
      }
    }
  };
  queue.subscribe(() => {
    syncUploadedFiles();
    if (queueFrame) return;
    queueFrame = requestAnimationFrame(() => {
      queueFrame = 0;
      const tasks = queue.list();
      queueWrap.hidden = tasks.length === 0;
      const hasCompleted = completedTasks().length > 0;
      copyAllUrls.hidden = !hasCompleted;
      copyAllMarkdown.hidden = !hasCompleted;
      renderQueue(queueList, queue);
      renderQueueSummary(queue);
    });
  });

  const copyCompleted = (kind: 'url' | 'markdown') => {
    const completed = completedTasks();
    if (completed.length === 0) return;
    const text = completed
      .map((t) => (kind === 'url' ? t.result!.file.url : t.result!.file.markdown))
      .join('\n');
    void copyWithFeedback(text, `${completed.length} 个${kind === 'url' ? ' URL' : ' Markdown'}`, copyText);
  };
  copyAllUrls.addEventListener('click', () => copyCompleted('url'));
  copyAllMarkdown.addEventListener('click', () => copyCompleted('markdown'));

  // -- toolbar --------------------------------------------------------------

  byId('logout').addEventListener('click', () => {
    void (async () => {
      await logout().catch(() => undefined);
      window.location.replace('/login');
    })();
  });

  byId('refresh-files').addEventListener('click', () => {
    void browser.refresh();
  });

  browser.subscribe(() => {
    const badge = byId('files-count');
    badge.textContent = String(browser.totalCount);
    badge.hidden = browser.totalCount === 0;
  });

  byId('clear-finished').addEventListener('click', () => {
    queue.clearFinished();
  });

  // -- tokens ---------------------------------------------------------------

  const tokenList = byId('token-list');
  const tokenForm = byId<HTMLFormElement>('token-form');
  const tokenName = byId<HTMLInputElement>('token-name');

  tokenForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void (async () => {
      const name = tokenName.value.trim() || 'Tampermonkey';
      try {
        const created = await createToken(name);
        tokenName.value = '';
        // The plaintext token is displayed exactly once.
        showNewToken(created.token);
        await refreshTokens(tokenList);
      } catch (error) {
        toast(errorText(error, '生成 Token 失败'), 'error');
      }
    })();
  });

  // -- settings -------------------------------------------------------------

  byId('backup-download').setAttribute('href', BACKUP_DOWNLOAD_URL);

  byId('logout-all').addEventListener('click', () => {
    void (async () => {
      if (!window.confirm('确定退出所有设备吗？这会立即使其他浏览器中的管理会话失效，需要重新登录。')) {
        return;
      }
      const button = byId<HTMLButtonElement>('logout-all');
      button.disabled = true;
      try {
        await logout({ all: true });
        window.location.replace('/login');
      } catch (error) {
        toast(errorText(error, '操作失败'), 'error');
        button.disabled = false;
      }
    })();
  });

  byId('backup-run').addEventListener('click', () => {
    void (async () => {
      const button = byId<HTMLButtonElement>('backup-run');
      button.disabled = true;
      button.textContent = '备份中…';
      try {
        const report = await runBackup();
        toast(`备份成功：${formatBytes(report.bytes)}`, 'ok');
        await refreshBackup();
      } catch (error) {
        toast(errorText(error, '备份失败'), 'error');
      } finally {
        button.disabled = false;
        button.textContent = '立即备份';
      }
    })();
  });

  // -- initial load ---------------------------------------------------------

  await Promise.all([
    browser.refresh(),
    refreshTokens(tokenList),
    refreshBackup(),
  ]);
}

// Tabs

const TAB_KEY = 'pih_active_tab';

/** Switch between panels, remembering the choice across reloads. */
export function initTabs(): (name: string) => void {
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('.tab'));

  function activate(name: string): void {
    for (const tab of tabs) {
      const active = tab.dataset.tab === name;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
    }
    for (const panel of document.querySelectorAll<HTMLElement>('.panel')) {
      panel.classList.toggle('is-active', panel.id === `panel-${name}`);
    }
    try {
      window.localStorage.setItem(TAB_KEY, name);
    } catch {
      // Private mode — the tab still switches, it just will not be remembered.
    }
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => activate(tab.dataset.tab ?? 'upload'));
  }

  const fromHash = window.location.hash.slice(1);
  const known = tabs.map((t) => t.dataset.tab);
  const initial =
    (known.includes(fromHash) ? fromHash : null) ??
    (() => {
      try {
        return window.localStorage.getItem(TAB_KEY);
      } catch {
        return null;
      }
    })() ??
    'upload';

  activate(known.includes(initial) ? initial : 'upload');
  return activate;
}

// Queue rendering

/** "3 个上传中 · 2 个失败" — a one-line summary of the queue. */
function renderQueueSummary(queue: UploadQueue): void {
  const tasks = queue.list();
  const failed = tasks.filter((t) => t.state === 'failed').length;
  const done = tasks.filter(
    (t) => t.state === 'success' || t.state === 'duplicate',
  ).length;

  const parts: string[] = [];
  if (queue.activeCount > 0) parts.push(`${queue.activeCount} 个进行中`);
  if (done > 0) parts.push(`${done} 个已完成`);
  if (failed > 0) parts.push(`${failed} 个失败`);

  byId('queue-summary').textContent = parts.join(' · ');
}

const queueRows = new WeakMap<HTMLElement, Map<string, { signature: string; node: HTMLElement }>>();
export function renderQueue(container: HTMLElement, queue: UploadQueue): void {
  let rows = queueRows.get(container);
  if (!rows) { rows = new Map(); queueRows.set(container, rows); }
  const tasks = queue.list();
  const keys = new Set(tasks.map((task) => task.key));
  for (const [key,row] of rows) {
    if (!keys.has(key)) { row.node.remove(); rows.delete(key); }
  }
  for (const task of tasks) {
    const signature = JSON.stringify([task.state, task.error, task.result?.file.id]);
    const previous = rows.get(task.key);
    if (!previous || previous.signature !== signature) {
      const node = renderTask(task,queue);
      if (previous) previous.node.replaceWith(node);
      else container.append(node);
      rows.set(task.key,{signature,node});
    } else if (task.state === 'uploading') {
      const percent = `${Math.round(task.progress * 100)}%`;
      const label = previous.node.querySelector('.queue-progress');
      const fill = previous.node.querySelector<HTMLElement>('.progress-fill');
      if (label) label.textContent = percent;
      if (fill) fill.style.width = percent;
    }
  }
}

function renderTask(task: UploadTask, queue: UploadQueue): HTMLElement {
  const { label, tone } = describeState(task);

  const status = el('div', { class: `queue-status tone-${tone}` }, [
    el('span', { class: 'queue-state', text: label }),
    task.state === 'uploading'
      ? el('span', {
          class: 'queue-progress',
          text: `${Math.round(task.progress * 100)}%`,
        })
      : null,
  ].filter((node): node is HTMLElement => node !== null));

  const head = el('div', { class: 'queue-head' }, [
    el('div', { class: 'queue-name', title: task.file.name, text: task.file.name }),
    el('div', { class: 'queue-size', text: formatBytes(task.file.size) }),
    status,
  ]);

  const children: (Node | string)[] = [head];

  // Progress bar while uploading.
  if (task.state === 'uploading') {
    // Width goes through the CSSOM property, not a `style` attribute: the
    // panel's `style-src 'self'` blocks inline style attributes, so setting
    // the attribute would silently render a zero-width bar.
    const fill = el('div', { class: 'progress-fill' });
    fill.style.width = `${Math.round(task.progress * 100)}%`;
    const bar = el('div', { class: 'progress' }, [fill]);
    children.push(bar);
  }

  // Error message plus a retry affordance.
  if (task.state === 'failed') {
    children.push(
      el('div', { class: 'queue-error' }, [
        `上传失败：${task.error ? humanizeMaybe(task.error) : '未知错误'}`,
      ]),
    );
    const retry = el('button', {
      class: 'btn btn-sm',
      type: 'button',
      text: '重试',
    });
    retry.addEventListener('click', () => queue.retry(task.key));
    children.push(el('div', { class: 'queue-actions' }, [retry]));
  }

  // Completed uploads expose URL, Markdown and preview actions.
  if (task.state === 'success' || task.state === 'duplicate') {
    const file = task.result?.file;
    if (file) {
      children.push(
        copyRow(file.url, (value) => {
          void copyWithFeedback(value, 'URL', copyText);
        }, { mono: true }),
      );
      children.push(
        copyRow(file.markdown, (value) => {
          void copyWithFeedback(value, 'Markdown', copyText);
        }, { mono: true }),
      );

      const open = el('a', {
        class: 'btn btn-sm',
        href: file.url,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: '打开',
      });
      children.push(el('div', { class: 'queue-actions' }, [open]));
    }
  }

  const dismiss = el('button', {
    class: 'btn btn-ghost btn-sm queue-dismiss',
    type: 'button',
    title: '移除',
    text: '×',
  });
  dismiss.disabled = !isFinished(task);
  dismiss.addEventListener('click', () => queue.remove(task.key));
  head.append(dismiss);

  return el('article', { class: `queue-item state-${task.state}` }, children);
}

function describeState(task: UploadTask): { label: string; tone: string } {
  switch (task.state) {
    case 'pending':
      return { label: '等待中', tone: 'muted' };
    case 'hashing':
      return { label: '计算 Hash…', tone: 'muted' };
    case 'checking':
      return { label: '检查重复…', tone: 'muted' };
    case 'duplicate':
      return { label: '检测到相同图片，已跳过上传', tone: 'ok' };
    case 'uploading':
      return { label: '上传中…', tone: 'busy' };
    case 'success':
      return { label: '上传成功', tone: 'ok' };
    case 'failed':
      return { label: '上传失败', tone: 'error' };
    default:
      return { label: '', tone: 'muted' };
  }
}

// Tokens

async function refreshTokens(container: HTMLElement): Promise<void> {
  try {
    const tokens = await listTokens();
    if (tokens.length === 0) {
      replace(container, [
        el('p', { class: 'empty-state', text: '还没有 API Token' }),
      ]);
      return;
    }
    replace(
      container,
      tokens.map((token) => renderToken(token, container)),
    );
  } catch (error) {
    replace(container, [
      el('p', { class: 'empty-state', text: errorText(error, '加载 Token 失败') }),
    ]);
  }
}

function renderToken(token: ApiToken, container: HTMLElement): HTMLElement {
  const meta = el('div', { class: 'token-meta' }, [
    el('span', { class: 'token-name', text: token.name }),
    el('span', { class: 'dim', text: `创建于 ${formatTime(token.createdAt)}` }),
    el('span', {
      class: 'dim',
      text: `最近使用 ${formatTime(token.lastUsedAt)}`,
    }),
    el('span', { class: 'mono dim', text: `#${token.prefix}` }),
  ]);

  const remove = el('button', {
    class: 'btn btn-danger btn-sm',
    type: 'button',
    text: '删除',
  });
  remove.addEventListener('click', () => {
    void (async () => {
      if (!window.confirm(`确定删除 Token「${token.name}」吗？删除后无法恢复，使用它的脚本会立刻失效。`)) {
        return;
      }
      try {
        await revokeToken(token.id);
        toast('Token 已删除', 'ok');
        await refreshTokens(container);
      } catch (error) {
        toast(errorText(error, '删除失败'), 'error');
      }
    })();
  });

  return el('article', { class: 'token-card' }, [
    meta,
    el('div', { class: 'token-actions' }, [remove]),
  ]);
}

/** Show a newly created token, with the "only shown once" warning. */
function showNewToken(token: string): void {
  const host = byId('new-token');
  host.hidden = false;
  replace(host, [
    el('div', { class: 'notice notice-warn' }, [
      '请立即复制并保存，这个 Token 只会显示这一次。',
    ]),
    copyRow(token, (value) => {
      void copyWithFeedback(value, 'Token', copyText);
    }, { mono: true }),
  ]);
}

// Backup

async function refreshBackup(): Promise<void> {
  const host = byId('backup-status');
  const download = byId('backup-download');
  try {
    const data = await backupStatus();
    download.hidden = !data.exists;

    if (!data.exists) {
      replace(host, [
        el('p', { class: 'empty-state', text: '还没有备份。等待每日 04:00 UTC 的定时任务，或点「立即备份」。' }),
      ]);
      return;
    }

    const rows: [string, string][] = [
      ['状态', '正常'],
      ['最近备份', formatUtc(data.uploadedAt)],
      ['备份大小', formatBytes(data.size)],
      ['定时任务', data.cron],
    ];

    replace(
      host,
      rows.map(([label, value]) =>
        el('div', { class: 'kv' }, [
          el('span', { class: 'kv-key', text: label }),
          el('span', { class: 'kv-value mono', text: value }),
        ]),
      ),
    );
  } catch (error) {
    download.hidden = true;
    replace(host, [
      el('p', { class: 'empty-state', text: errorText(error, '读取备份状态失败') }),
    ]);
  }
}

// Helpers

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return humanizeError(error.code);
  if (error instanceof Error) return error.message || fallback;
  return fallback;
}

/** Task errors are already humanised in places; pass through if they look like prose. */
function humanizeMaybe(code: string): string {
  return /[\u4e00-\u9fa5]/.test(code) ? code : humanizeError(code);
}

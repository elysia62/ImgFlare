/** Paginated image browser with search, preview, batch actions and deletion. */

import { ApiError, deleteFile, listFiles, saveThumbnail } from './api.js';
import type { FileInfo } from '../../shared/types.js';
import { humanizeError } from '../../shared/types.js';
import {
  copyWithFeedback,
  el,
  formatBytes,
  formatTime,
  replace,
  toast,
} from './ui.js';
import { copyText } from './clipboard.js';

import { makeThumbnail } from '../../shared/thumbnail.js';

const PAGE_SIZE = 24;

interface BatchControls {
  toggle: HTMLButtonElement;
  bar: HTMLElement;
  count: HTMLElement;
  selectAll: HTMLButtonElement;
  copyUrls: HTMLButtonElement;
  copyMarkdown: HTMLButtonElement;
  deleteSelected: HTMLButtonElement;
  cancel: HTMLButtonElement;
}

export class FileBrowser {
  private readonly container: HTMLElement;
  private readonly loadMoreButton: HTMLButtonElement;
  private readonly searchInput: HTMLInputElement;
  private readonly batch?: BatchControls;

  private items: FileInfo[] = [];
  private cursor: string | null = null;
  private generation = 0;
  private controller: AbortController | undefined;
  private readonly cards = new Map<string, HTMLElement>();
  private readonly removed = new Set<string>();
  private readonly selected = new Set<string>();
  private selectMode = false;
  private thumbnailsRunning = 0;
  private readonly thumbnailJobs: { file: FileInfo; image: HTMLImageElement }[] = [];
  private total = 0;
  private query = '';
  private loading = false;
  private readonly listeners = new Set<() => void>();

  constructor(options: {
    list: HTMLElement;
    loadMore: HTMLButtonElement;
    search: HTMLInputElement;
    batch?: BatchControls;
  }) {
    this.container = options.list;
    this.loadMoreButton = options.loadMore;
    this.searchInput = options.search;
    this.batch = options.batch;

    this.loadMoreButton.addEventListener('click', () => {
      void this.load(false);
    });

    // Debounce the search box so typing does not fire a request per keystroke.
    let timer: number | undefined;
    this.searchInput.addEventListener('input', () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        this.query = this.searchInput.value.trim();
        void this.load(true);
      }, 250);
    });

    if (this.batch) {
      this.batch.toggle.addEventListener('click', () => this.setSelectMode(!this.selectMode));
      this.batch.cancel.addEventListener('click', () => this.setSelectMode(false));
      this.batch.selectAll.addEventListener('click', () => this.toggleSelectAll());
      this.batch.copyUrls.addEventListener('click', () => void this.copySelected('url'));
      this.batch.copyMarkdown.addEventListener('click', () => void this.copySelected('markdown'));
      this.batch.deleteSelected.addEventListener('click', () => void this.deleteSelected());
    }
  }

  /** Notified after every state change, so the tab badge can update. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    listener();
    return () => this.listeners.delete(listener);
  }

  /** How many files match the current search, server-side. */
  get totalCount(): number {
    return this.total;
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  /** Load a page. `reset` starts over from the first page. */
  async load(reset: boolean): Promise<void> {
    if (this.loading && !reset) return;
    if (!reset && !this.cursor) return;
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const generation = ++this.generation;
    this.loading = true;
    if (reset) {
      this.cursor = null;
      this.items = [];
      this.total = 0;
      this.selected.clear();
      this.updateBatchBar();
      this.render();
    }
    this.loadMoreButton.disabled = true;
    this.loadMoreButton.textContent = '加载中…';
    try {
      const page = await listFiles({
        q: this.query || undefined, limit: PAGE_SIZE,
        cursor: this.cursor ?? undefined, signal: controller.signal,
      });
      if (generation !== this.generation) return;
      const known = new Set(this.items.map((file) => file.id));
      const files = page.files.filter((file) => !this.removed.has(file.id) && !known.has(file.id));
      this.items = reset ? files : [...this.items, ...files];
      this.cursor = page.nextCursor;
      this.total = page.total;
      this.loading = false;
      this.render();
      this.updateBatchBar();
      this.notify();
    } catch (error) {
      if (generation === this.generation && !controller.signal.aborted) {
        this.loading = false;
        this.renderError(error);
      }
    } finally {
      if (generation === this.generation) {
        this.loading = false;
        this.loadMoreButton.disabled = false;
        this.updateLoadMore();
      }
    }
  }

  /** Reload from the first page. */
  refresh(): Promise<void> {
    return this.load(true);
  }

  /** Sync a newly uploaded image into the gallery without waiting for manual refresh. */
  addUploaded(file: FileInfo): void {
    if (this.removed.has(file.id)) this.removed.delete(file.id);
    if (this.items.some((existing) => existing.id === file.id)) return;
    if (this.query) {
      if (file.name.toLowerCase().includes(this.query.toLowerCase())) {
        void this.refresh();
      }
      return;
    }
    this.items = [file, ...this.items];
    this.total += 1;
    const card = this.renderCard(file);
    if (this.cards.size === 0) replace(this.container, []);
    this.cards.set(file.id, card);
    const first = this.container.firstChild;
    if (first && typeof this.container.insertBefore === 'function') {
      this.container.insertBefore(card, first);
    } else {
      this.container.append(card);
    }
    this.updateLoadMore();
    this.updateBatchBar();
    this.notify();
  }

  /** Remove a file after a successful delete, without a full reload. */
  removeLocally(id: string): void {
    this.removed.add(id);
    this.selected.delete(id);
    this.items = this.items.filter((file) => file.id !== id);
    this.total = Math.max(0, this.total - 1);
    this.render();
    this.updateLoadMore();
    this.updateBatchBar();
    this.notify();
  }

  private setSelectMode(enabled: boolean): void {
    this.selectMode = enabled;
    if (!enabled) this.selected.clear();
    for (const [id, card] of this.cards) {
      card.classList.toggle('is-selectable', enabled);
      card.classList.toggle('is-selected', enabled && this.selected.has(id));
    }
    this.updateBatchBar();
  }

  private toggleSelected(id: string): void {
    if (this.selected.has(id)) this.selected.delete(id);
    else this.selected.add(id);
    const card = this.cards.get(id);
    if (card) card.classList.toggle('is-selected', this.selected.has(id));
    this.updateBatchBar();
  }

  private toggleSelectAll(): void {
    const allSelected = this.items.length > 0 && this.items.every((file) => this.selected.has(file.id));
    if (allSelected) {
      this.selected.clear();
    } else {
      for (const file of this.items) this.selected.add(file.id);
    }
    for (const [id, card] of this.cards) {
      card.classList.toggle('is-selected', this.selected.has(id));
    }
    this.updateBatchBar();
  }

  private selectedFiles(): FileInfo[] {
    return this.items.filter((file) => this.selected.has(file.id));
  }

  private async copySelected(kind: 'url' | 'markdown'): Promise<void> {
    const files = this.selectedFiles();
    if (files.length === 0) return;
    const text = files.map((file) => (kind === 'url' ? file.url : file.markdown)).join('\n');
    await copyWithFeedback(text, `${files.length} 个${kind === 'url' ? '链接' : ' Markdown'}`, copyText);
  }

  private async deleteSelected(): Promise<void> {
    const files = this.selectedFiles();
    if (files.length === 0) return;
    const ok = window.confirm(
      `确定删除已选的 ${files.length} 张图片吗？\n\n图片会立即从列表移除，存储清理由服务器自动完成。`,
    );
    if (!ok) return;

    if (this.batch) this.batch.deleteSelected.disabled = true;
    let deleted = 0;
    let failed = 0;
    const pending = [...files];
    const worker = async () => {
      while (pending.length > 0) {
        const file = pending.shift();
        if (!file) break;
        try {
          await deleteFile(file.id);
          this.removeLocally(file.id);
          deleted += 1;
        } catch {
          failed += 1;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, files.length) }, worker));

    if (failed === 0) {
      toast(`已删除 ${deleted} 张图片`, 'ok');
      this.setSelectMode(false);
    } else {
      toast(`已删除 ${deleted} 张，${failed} 张删除失败`, 'error');
      this.updateBatchBar();
    }
  }

  private updateBatchBar(): void {
    if (!this.batch) return;
    const count = this.selected.size;
    this.batch.bar.hidden = !this.selectMode;
    this.batch.toggle.textContent = this.selectMode ? '退出批量' : '批量操作';
    this.batch.count.textContent = `已选 ${count} 张`;
    const allSelected = this.items.length > 0 && this.items.every((file) => this.selected.has(file.id));
    this.batch.selectAll.textContent = allSelected ? '取消全选' : '全选已加载';
    this.batch.selectAll.disabled = this.items.length === 0;
    this.batch.copyUrls.disabled = count === 0;
    this.batch.copyMarkdown.disabled = count === 0;
    this.batch.deleteSelected.disabled = count === 0;
  }

  private updateLoadMore(): void {
    const hasMore = this.cursor !== null;
    this.loadMoreButton.hidden = !hasMore;
    const remaining = Math.max(0, this.total - this.items.length);
    this.loadMoreButton.textContent = remaining > 0
      ? `加载更多（还有 ${remaining} 个）`
      : '加载更多';
  }

  private renderError(error: unknown): void {
    const message =
      error instanceof ApiError ? humanizeError(error.code) : '加载图片列表失败';
    if (this.items.length > 0) { toast(message, 'error'); return; }
    this.cards.clear();
    replace(this.container, [el('p', { class: 'empty-state', text: message })]);
    this.loadMoreButton.hidden = true;
  }

  private render(): void {
    if (this.items.length === 0) {
      this.cards.clear();
      const message = this.loading
        ? '加载中…'
        : this.query
          ? `没有找到匹配「${this.query}」的图片`
          : '还没有上传任何图片';
      replace(this.container, [el('p', { class: 'empty-state', text: message })]);
      return;
    }

    const ids = new Set(this.items.map((file) => file.id));
    for (const [id, node] of this.cards) {
      if (!ids.has(id)) { node.remove(); this.cards.delete(id); }
    }
    if (this.cards.size === 0) replace(this.container, []);
    for (const file of this.items) {
      if (!this.cards.has(file.id)) {
        const card = this.renderCard(file);
        this.cards.set(file.id, card);
        this.container.append(card);
      }
    }
  }

  private renderCard(file: FileInfo): HTMLElement {
    // Clicking the thumbnail opens the full-size preview in a <dialog> (or
    // toggles selection in batch mode).
    const media = el('button', {
      class: 'shot-media',
      type: 'button',
      'aria-label': `预览 ${file.name}`,
    });
    const preview = el('img', {
      class: 'shot-img',
      src: file.thumbnailUrl ?? file.url,
      alt: file.name,
      loading: 'lazy',
      decoding: 'async',
    });
    preview.addEventListener('error', () => {
      if (file.thumbnailUrl && preview.src !== file.url) { preview.src = file.url; return; }
      media.classList.add('is-broken');
      media.dataset.label = file.contentType.replace(/^image\//, '');
      preview.remove();
    });
    if (!file.thumbnailUrl) {
      preview.addEventListener('load', () => {
        this.thumbnailJobs.push({ file, image: preview });
        this.pumpThumbnails();
      }, { once: true });
    }
    media.append(preview);
    media.addEventListener('click', () => {
      if (this.selectMode) {
        this.toggleSelected(file.id);
        return;
      }
      openPreview(file, () => this.items);
    });

    const check = el('span', { class: 'shot-check', 'aria-hidden': 'true', text: '✓' });

    const actions = el('div', { class: 'shot-actions' }, [
      button('链接', () => copyWithFeedback(file.url, 'URL', copyText)),
      button('Markdown', () => copyWithFeedback(file.markdown, 'Markdown', copyText)),
      link('打开', file.url),
      button('删除', () => void this.confirmDelete(file), 'btn-danger'),
    ]);

    const card = el('article', { class: 'shot' }, [
      check,
      media,
      el('div', { class: 'shot-caption' }, [
        el('div', { class: 'shot-name', title: file.name, text: file.name }),
        el('div', {
          class: 'shot-sub',
          text: `${formatBytes(file.size)} · ${formatTime(file.createdAt)}`,
        }),
      ]),
      actions,
    ]);
    if (this.selectMode) {
      card.classList.toggle('is-selectable', true);
      card.classList.toggle('is-selected', this.selected.has(file.id));
    }
    return card;
  }

  private pumpThumbnails(): void {
    while (this.thumbnailsRunning < 2 && this.thumbnailJobs.length) {
      const job = this.thumbnailJobs.shift();
      if (!job || !job.image.isConnected || this.removed.has(job.file.id)) continue;
      this.thumbnailsRunning += 1;
      void this.backfillThumbnail(job.file, job.image).finally(() => {
        this.thumbnailsRunning -= 1;
        this.pumpThumbnails();
      });
    }
  }

  private async backfillThumbnail(file: FileInfo, image: HTMLImageElement): Promise<void> {
    try {
      const thumbnail = await makeThumbnail(image);
      if (!thumbnail || !image.isConnected || this.removed.has(file.id)) return;
      const updated = await saveThumbnail(file.id, thumbnail);
      file.thumbnailUrl = updated.thumbnailUrl;
      if (updated.thumbnailUrl && image.isConnected) image.src = updated.thumbnailUrl;
    } catch { /* Optional preview can be retried when the file is shown again. */ }
  }

  private async confirmDelete(file: FileInfo): Promise<void> {
    const ok = window.confirm(
      `确定删除「${file.name}」吗？\n\n图片会立即从列表移除，存储清理由服务器自动完成。`,
    );
    if (!ok) return;

    try {
      await deleteFile(file.id);
      this.removeLocally(file.id);
      toast('已删除', 'ok');
    } catch (error) {
      const message =
        error instanceof ApiError ? humanizeError(error.code) : '删除失败';
      toast(message, 'error');
    }
  }
}

function button(
  label: string,
  onClick: () => void,
  extraClass = '',
): HTMLButtonElement {
  const node = el('button', {
    class: `btn btn-ghost btn-sm ${extraClass}`.trim(),
    type: 'button',
    text: label,
  });
  node.addEventListener('click', onClick);
  return node;
}

/** An action that navigates, styled like the buttons next to it. */
function link(label: string, href: string): HTMLAnchorElement {
  return el('a', {
    class: 'btn btn-ghost btn-sm',
    href,
    target: '_blank',
    rel: 'noopener noreferrer',
    text: label,
  });
}

let activePreviewFile: FileInfo | null = null;
let activePreviewList: (() => FileInfo[]) | null = null;

/**
 * Full-size preview in a `<dialog>`.
 *
 * Supports backdrop click, close button, Esc, and ArrowLeft/ArrowRight
 * navigation across loaded gallery images. Clears `src` on close so opening the
 * next image never flashes the previous one.
 */
function openPreview(file: FileInfo, getItems: () => FileInfo[]): void {
  const dialog = document.getElementById('preview-dialog');
  const image = document.getElementById('preview-dialog-img');
  if (!(dialog instanceof HTMLDialogElement) || !(image instanceof HTMLImageElement)) {
    window.open(file.url, '_blank', 'noopener');
    return;
  }

  const caption = document.getElementById('preview-caption');
  const closeButton = document.getElementById('preview-close');
  const copyUrlButton = document.getElementById('preview-copy-url');
  const copyMdButton = document.getElementById('preview-copy-md');
  const openLink = document.getElementById('preview-open');

  const show = (target: FileInfo) => {
    activePreviewFile = target;
    image.src = target.url;
    image.alt = target.name;
    if (caption) caption.textContent = `${target.name} · ${formatBytes(target.size)}`;
    if (openLink instanceof HTMLAnchorElement) openLink.href = target.url;
  };

  if (!dialog.dataset.bound) {
    dialog.dataset.bound = '1';
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener('close', () => {
      image.removeAttribute('src');
      activePreviewFile = null;
    });
    dialog.addEventListener('keydown', (event) => {
      if ((event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') || !activePreviewFile || !activePreviewList) {
        return;
      }
      const list = activePreviewList();
      const index = list.findIndex((item) => item.id === activePreviewFile?.id);
      if (index < 0 || list.length <= 1) return;
      const next = event.key === 'ArrowRight'
        ? list[(index + 1) % list.length]
        : list[(index - 1 + list.length) % list.length];
      if (next) {
        event.preventDefault();
        show(next);
      }
    });
    closeButton?.addEventListener('click', () => dialog.close());
    copyUrlButton?.addEventListener('click', () => {
      if (activePreviewFile) void copyWithFeedback(activePreviewFile.url, 'URL', copyText);
    });
    copyMdButton?.addEventListener('click', () => {
      if (activePreviewFile) void copyWithFeedback(activePreviewFile.markdown, 'Markdown', copyText);
    });
  }

  activePreviewList = getItems;
  show(file);
  if (!dialog.open) dialog.showModal();
}

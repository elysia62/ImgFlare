import { afterEach, beforeEach, expect, test } from 'bun:test';
import { ApiError, parseUploadResult, uploadFile } from '../web/frontend/src/api.ts';
import { FileBrowser } from '../web/frontend/src/files.ts';
import { UploadQueue } from '../web/frontend/src/upload.ts';
import { initTabs, renderQueue } from '../web/frontend/src/app.ts';
import { initLoginPage } from '../web/frontend/src/auth.ts';
import { copyText } from '../web/frontend/src/clipboard.ts';
import { makeThumbnail } from '../web/shared/thumbnail.ts';
import { parseResponse, parseDuplicateResult } from '../web/shared/api.ts';

// A small DOM boundary; the queue, API client and browser are the real modules.
class Element extends EventTarget {
  children: Element[] = [];
  parent: Element | null = null;
  className = '';
  id = '';
  dataset: Record<string, string> = {};
  classList = {
    toggle: (name: string, force: boolean) => {
      const classes = new Set(this.className.split(' ').filter(Boolean));
      if (force) classes.add(name);
      else classes.delete(name);
      this.className = [...classes].join(' ');
      return force;
    },
  };
  textContent = '';
  value = '';
  hidden = false;
  disabled = false;
  style: Record<string, string> = {};
  isConnected = true;
  focus() {}
  select() {}
  setAttribute(key: string, value: string) { (this as any)[key] = value; }
  get firstChild(): Element | null { return this.children[0] ?? null; }
  insertBefore(node: Element, ref: Element | null) {
    node.remove();
    node.parent = this;
    const index = ref ? this.children.indexOf(ref) : -1;
    if (index >= 0) this.children.splice(index, 0, node);
    else this.children.push(node);
  }
  append(...nodes: Element[]) { for (const node of nodes) { node.remove(); node.parent = this; this.children.push(node); } }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this);
    this.parent = null;
  }
  replaceWith(node: Element) {
    if (!this.parent) return;
    const parent = this.parent;
    const index = parent.children.indexOf(this);
    parent.children[index] = node;
    node.parent = parent;
    this.parent = null;
  }
  replaceChildren(...nodes: Element[]) { for (const node of [...this.children]) node.remove(); this.append(...nodes); }
  querySelector(selector: string): Element | null {
    for (const node of this.children) {
      if (node.className.split(' ').includes(selector.slice(1))) return node;
      const found = node.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
}
class Xhr extends EventTarget {
  static instances: Xhr[] = [];
  upload = new EventTarget();
  status = 200;
  responseText = '';
  timeout = 0;
  constructor() { super(); Xhr.instances.push(this); }
  open() {}
  setRequestHeader() {}
  send() {}
}
const originals = new Map(['document','window','navigator','fetch','XMLHttpRequest'].map(key => [key,Object.getOwnPropertyDescriptor(globalThis,key)]));
beforeEach(() => {
  Object.assign(globalThis, {
    document: { createElement: () => new Element(), createTextNode: (text: string) => Object.assign(new Element(),{textContent:text}) },
    window: { setTimeout, clearTimeout }, XMLHttpRequest: Xhr,
  });
  Xhr.instances = [];
});
afterEach(() => {
  for (const [key,descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis,key,descriptor);
    else Reflect.deleteProperty(globalThis,key);
  }
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise,resolve};
}
const tick = () => new Promise(resolve => setTimeout(resolve,0));
const file = (id: string) => ({id,sha256:'a'.repeat(64),name:id+'.png',contentType:'image/png',size:100,url:'https://test/i/'+id+'.png',markdown:'image',createdAt:1,thumbnailUrl:null});
const page = (ids: string[], cursor: string | null = null) => Response.json({success:true,data:{files:ids.map(file),total:3,limit:24,nextCursor:cursor}});

test.each([
  {hash:'#settings', saved:'files', active:'settings'},
  {hash:'', saved:'settings', active:'settings'},
  {hash:'#files', saved:'settings', active:'files'},
  {hash:'#unknown', saved:'unknown', active:'upload'},
])('tab navigation restores $hash / $saved as $active and still switches', ({hash,saved,active}) => {
  const names = ['upload','files','settings'];
  const tabs = names.map(name => Object.assign(new Element(), {dataset:{tab:name}}));
  const panels = names.map(name => Object.assign(new Element(), {id:`panel-${name}`}));
  const stored = new Map<string, string>([['pih_active_tab',saved]]);
  Object.assign(document, {querySelectorAll: (selector: string) => selector === '.tab' ? tabs : panels});
  Object.assign(window, {
    location: {hash},
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key,value),
    },
  });
  initTabs();
  for (const [index,name] of names.entries()) {
    expect(tabs[index]!.className.includes('is-active')).toBe(name === active);
    expect((tabs[index] as any)['aria-selected']).toBe(String(name === active));
    expect(panels[index]!.className.includes('is-active')).toBe(name === active);
  }
  expect(stored.get('pih_active_tab')).toBe(active);
  tabs[0]!.dispatchEvent(new Event('click'));
  expect(stored.get('pih_active_tab')).toBe('upload');
  expect(panels[0]!.className).toBe('is-active');
  expect(panels[2]!.className).toBe('');
});

test('clipboard writes report success or failure without changing the page', async () => {
  const written: string[] = [];
  const clipboard = {writeText: async (text: string) => { written.push(text); }};
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{clipboard}});
  Object.assign(window,{isSecureContext:true});
  expect(await copyText('token')).toBe(true);
  expect(written).toEqual(['token']);
  clipboard.writeText = async () => { throw new DOMException('Denied','NotAllowedError'); };
  expect(await copyText('denied')).toBe(false);
  Object.assign(window,{isSecureContext:false});
  expect(await copyText('insecure')).toBe(false);
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{}});
  Object.assign(window,{isSecureContext:true});
  expect(await copyText('unavailable')).toBe(false);
});

test.each([
  {code:'network_error', status:0, message:'网络错误，请重试'},
  {code:'timeout', status:0, message:'请求超时，请重试'},
  {code:'internal_error', status:500, message:'服务器内部错误'},
  {code:'unauthorized', status:401, message:'用户名或密码不正确'},
  {code:'turnstile_failed', status:403, message:'人机验证失败，请重试'},
])('login reports $code accurately and resets the challenge', async ({code,status,message}) => {
  const nodes = new Map(['login-form','username','password','login-submit','login-error','turnstile','toggle-pwd']
    .map(id => [id,new Element()]));
  const node = (id: string) => nodes.get(id)!;
  Object.assign(document, {body:{dataset:{turnstileSiteKey:'test'}},getElementById:node});
  let resets = 0;
  const redirects: string[] = [];
  Object.assign(window, {
    location:{replace:(url: string) => redirects.push(url)},
    turnstile:{
      render: (_host: unknown, options: {callback:(token: string) => void}) => { options.callback('challenge'); return 'widget'; },
      reset: () => { resets++; },
    },
  });
  globalThis.fetch = (async path => {
    if (path === '/api/me') return Response.json({success:true,data:{authenticated:false}});
    if (code === 'network_error') throw new TypeError('Failed to fetch');
    if (code === 'timeout') throw new DOMException('Timed out','TimeoutError');
    return Response.json({success:false,error:code},{status});
  }) as typeof fetch;
  await initLoginPage();
  node('username').value = 'admin';
  node('password').value = 'password';
  node('login-form').dispatchEvent(new Event('submit',{cancelable:true}));
  await tick();
  expect(node('login-error').textContent).toBe(message);
  expect(node('login-error').hidden).toBe(false);
  expect(node('login-submit').disabled).toBe(false);
  expect(node('turnstile').hidden).toBe(false);
  expect(resets).toBe(1);
  expect(redirects).toEqual([]);
});

test('search supersedes an in-flight load and ignores late results and finalizers', async () => {
  const requests: {path:string;signal:AbortSignal;result:ReturnType<typeof deferred<Response>>}[] = [];
  globalThis.fetch = ((path,init) => {
    const result = deferred<Response>();
    requests.push({path:String(path),signal:init!.signal!,result});
    return result.promise; // Intentionally ignore abort to exercise stale-result protection.
  }) as typeof fetch;
  const list = new Element(), more = new Element(), search = new Element();
  const browser = new FileBrowser({list:list as any,loadMore:more as any,search:search as any});
  const first = browser.refresh();
  expect(list.querySelector('.empty-state')!.textContent).toBe('加载中…');
  search.value = 'latest';
  search.dispatchEvent(new Event('input'));
  await new Promise(resolve => setTimeout(resolve,270));
  expect(requests.length).toBe(2);
  expect(requests[0]!.signal.aborted).toBe(true);
  expect(requests[1]!.path).toContain('q=latest');
  requests[0]!.result.resolve(page(['stale']));
  await first;
  expect(more.disabled).toBe(true);
  requests[1]!.result.resolve(page(['latest'],'1:latest'));
  await tick();
  expect(list.querySelector('.shot-name')!.textContent).toBe('latest.png');
  expect(more.disabled).toBe(false);
  const existing = list.children[0];
  more.dispatchEvent(new Event('click'));
  expect(requests[2]!.path).toContain('cursor=1%3Alatest');
  requests[2]!.result.resolve(page(['second']));
  await tick();
  expect(list.children[0]).toBe(existing);
  expect(list.children.length).toBe(2);
  expect(more.hidden).toBe(true);
});

test('clear and dismiss retain hashing and checking work until it finishes', async () => {
  const bytes = deferred<ArrayBuffer>();
  const checked = deferred<Response>();
  globalThis.fetch = Object.assign(() => checked.promise, {preconnect: fetch.preconnect});
  const input = new File(['sample'],'sample.png');
  input.arrayBuffer = () => bytes.promise;
  const queue = new UploadQueue(1024);
  queue.add([input]);
  const key = queue.list()[0]!.key;
  expect(queue.list()[0]!.state).toBe('hashing');
  queue.remove(key); queue.clearFinished();
  expect(queue.list().length).toBe(1);
  bytes.resolve(new TextEncoder().encode('sample').buffer);
  await tick();
  expect(queue.list()[0]!.state).toBe('checking');
  queue.remove(key); queue.clearFinished();
  expect(queue.list().length).toBe(1);
  checked.resolve(Response.json({success:true,exists:true,file:file('same')}));
  await tick();
  expect(queue.list()[0]!.state).toBe('duplicate');
  queue.clearFinished();
  expect(queue.list()).toEqual([]);
  expect(queue.activeCount).toBe(0);
});

test('retry cannot bypass empty, oversized or unsupported validation', async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(async () => {
    requests++;
    return Response.json({success:true,exists:false});
  }, {preconnect: fetch.preconnect});
  const queue = new UploadQueue(4);
  queue.add([new File([],'empty.png'),new File(['oversized'],'large.png'),new File(['x'],'small.txt')]);
  const rejected = queue.list();
  expect(rejected.map(task => task.state)).toEqual(['failed','failed','failed']);
  expect(rejected[0]!.error).toBe('empty_file');
  for (const task of rejected) queue.retry(task.key);
  await tick();
  expect(queue.list().map(task => task.state)).toEqual(['failed','failed','failed']);
  expect(queue.activeCount).toBe(0);
  expect(requests).toBe(0);
  expect(Xhr.instances.length).toBe(0);
});

test('progress updates preserve DOM rows and completion renders actions', () => {
  const task: any = {key:'task',file:new File(['x'],'x.png'),state:'uploading',progress:0.1};
  const queue: any = {list:()=>[task],remove:()=>{}};
  const list = new Element();
  renderQueue(list as any,queue);
  const row = list.children[0];
  task.progress = 0.6;
  renderQueue(list as any,queue);
  expect(list.children[0]).toBe(row);
  expect(list.querySelector('.queue-progress')!.textContent).toBe('60%');
  expect(list.querySelector('.progress-fill')!.style.width).toBe('60%');
  expect(list.querySelector('.queue-dismiss')!.disabled).toBe(true);
  task.state = 'success'; task.result = {file:file('done')};
  renderQueue(list as any,queue);
  expect(list.children[0]).not.toBe(row);
  expect(list.querySelector('.copy-row')).not.toBeNull();
  expect(list.querySelector('.queue-dismiss')!.disabled).toBe(false);
});

test('invalid upload envelopes fail explicitly and upload timeouts are retryable', async () => {
  for (const bad of [null,[],{}, {success:true}, {success:true,deduplicated:false,file:null}]) {
    expect(() => parseUploadResult(bad,200)).toThrow('invalid_response');
  }
  expect(parseUploadResult({success:true,deduplicated:false,file:file('ok')},200).file.id).toBe('ok');
  const upload = uploadFile(new File(['x'],'x.png'),'a'.repeat(64));
  const rejection = upload.catch(error => error);
  expect(Xhr.instances[0]!.timeout).toBe(120_000);
  Xhr.instances[0]!.dispatchEvent(new Event('timeout'));
  const error = await rejection;
  expect(error).toBeInstanceOf(ApiError);
  expect(error.code).toBe('timeout');
});

test('shared response validation rejects malformed success and duplicate results', () => {
  for (const bad of [null, [], {}, { success: 'true' }]) {
    expect(() => parseResponse(bad, 200)).toThrow('invalid_response');
  }
  for (const bad of [null, {}, { success: true, exists: true, file: {} }, { success: true, exists: false, file: {} }]) {
    expect(() => parseDuplicateResult(bad)).toThrow('invalid_response');
  }
  expect(() => parseResponse({success:false,error:'unauthorized'},401)).toThrow('unauthorized');
  expect(parseDuplicateResult({success:true,exists:false,file:null}).exists).toBe(false);
});

test('unsupported thumbnail runtime falls back without blocking upload', async () => {
  expect(await makeThumbnail(new Blob(['image']))).toBeNull();
});

test('thumbnail generation skips small images and SVGs without upscaling', async () => {
  let decoded = 0;
  const origBitmap = (globalThis as any).createImageBitmap;
  (globalThis as any).createImageBitmap = async () => { decoded += 1; return { width: 100, height: 100, close() {} }; };
  try {
    expect(await makeThumbnail(new Blob(['<svg/>'], { type: 'image/svg+xml' }))).toBeNull();
    expect(await makeThumbnail(new Blob([new Uint8Array(8 * 1024)], { type: 'image/png' }))).toBeNull();
    expect(await makeThumbnail({ naturalWidth: 128, naturalHeight: 128 } as HTMLImageElement)).toBeNull();
    expect(decoded).toBe(0);
  } finally {
    if (origBitmap) (globalThis as any).createImageBitmap = origBitmap;
    else Reflect.deleteProperty(globalThis, 'createImageBitmap');
  }
});

test('FileBrowser prepends freshly uploaded images and updates count', async () => {
  globalThis.fetch = Object.assign(async () => page(['first']), { preconnect: fetch.preconnect });
  const list = new Element(), more = new Element(), search = new Element();
  const browser = new FileBrowser({ list: list as any, loadMore: more as any, search: search as any });
  await browser.refresh();
  expect(browser.totalCount).toBe(3);
  browser.addUploaded(file('newest'));
  expect(browser.totalCount).toBe(4);
  expect(list.children.length).toBe(2);
  expect(list.children[0]!.querySelector('.shot-name')!.textContent).toBe('newest.png');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchWithLimit } from '../backend/request-limits.ts';
import { rebuildQueue } from '../scripts/watch-loop.ts';
import type { Change } from '../scripts/watch-loop.ts';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, copyFile, chmod, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deploy } from '../scripts/deploy.ts';

test('deployment needs no application credentials, migrates first and preserves runtime variables', () => {
  for (const mode of ['fresh', 'existing', 'id']) {
    const calls: string[] = [];
    deploy({
      database: { binding: 'DB', database_name: 'custom-db', ...(mode === 'id' ? { database_id: 'restored-id' } : {}) },
      env: { CLOUDFLARE_API_TOKEN: 'test-deploy-token' },
      execute(command, args, env, capture) {
        assert.equal(command, 'bun');
        assert.deepEqual(env, { CLOUDFLARE_API_TOKEN: 'test-deploy-token' });
        const action = args[2] === 'd1' ? args[3] : args[2];
        assert.ok(action);
        calls.push(action);
        if (action === 'list') {
          assert.equal(capture, true);
          return JSON.stringify(mode === 'fresh' ? [] : [{ name: 'custom-db' }]);
        }
        if (action === 'create') assert.deepEqual(args.slice(4), ['custom-db', '--no-update-config']);
        if (action === 'migrations') assert.deepEqual(args.slice(4), ['apply', 'DB', '--remote']);
        if (action === 'deploy') {
          assert.deepEqual(args, ['x', 'wrangler', 'deploy', '--keep-vars']);
        }
        return undefined;
      },
    });
    assert.deepEqual(calls, mode === 'fresh' ? ['list', 'create', 'migrations', 'deploy'] : mode === 'existing' ? ['list', 'migrations', 'deploy'] : ['migrations', 'deploy']);
  }
});

test('database discovery, creation and migration errors prevent publishing', () => {
  for (const failAt of ['list', 'create', 'migrations', 'invalid-list']) {
    const calls: string[] = [];
    assert.throws(() => deploy({
      database: { binding: 'DB', database_name: 'custom-db' }, env: {},
      execute(_command, args) {
        const action = args[2] === 'd1' ? args[3] : args[2];
        assert.ok(action);
        calls.push(action);
        if (action === failAt) throw new Error('injected failure');
        if (action === 'list') return failAt === 'invalid-list' ? '{}' : '[]';
        return undefined;
      },
    }), failAt === 'invalid-list' ? /列表响应无效/ : /injected failure/);
    assert.ok(!calls.includes('deploy'));
  }
});

test('multipart limits count the actual stream even without Content-Length', async () => {
  const init: RequestInit & { duplex: 'half' } = {
    method:'POST', duplex:'half', body:new ReadableStream({
      start(controller) {
        for (let n=0;n<6;n++) controller.enqueue(new Uint8Array(64*1024));
        controller.close();
      },
    }),
  };
  const request = new Request('https://test/api/files/id/thumbnail', init);
  const response = await fetchWithLimit(request, async request => {
    try { await request.arrayBuffer(); return new Response('ok'); }
    catch { return new Response('invalid multipart',{status:400}); }
  });
  assert.equal(response.status,413);
  assert.equal((await response.json()).error,'file_too_large');
});
test('large declared bodies are rejected before the handler, valid bodies pass', async () => {
  let called = false;
  const response = await fetchWithLimit(new Request('https://test/api/upload', {
    method:'POST', headers:{'Content-Length':String(51*1024*1024)},
  }), () => { called=true; return new Response('unexpected'); });
  assert.equal(response.status,413);
  assert.equal(called,false);
  const accepted = await fetchWithLimit(new Request('https://test/api/upload', {method:'POST',body:'small'}),
    async request => new Response(await request.text()));
  assert.equal(await accepted.text(),'small');
});
test('extra leading slashes retain upload size and concurrency limits', async () => {
  for (const path of ['//api/upload', '///api/files/id/thumbnail']) {
    const response = await fetchWithLimit(new Request('https://test' + path, {
      method: 'POST', headers: { 'Content-Length': String(51 * 1024 * 1024) },
    }), () => { throw new Error('must reject before parsing'); });
    assert.equal(response.status, 413);
  }
});
test('multipart parsing is bounded per isolate and permits are released on errors', async () => {
  const { promise: held, resolve: releaseFirst } = Promise.withResolvers<void>();
  let entered=0;
  const request = () => new Request('https://test//api/upload',{method:'POST',body:'small'});
  const first = fetchWithLimit(request(),async () => { entered++; await held; throw new Error('failed upload'); }).catch((error: unknown) => error);
  await new Promise(resolve=>setTimeout(resolve,0));
  const queued = Array.from({length:3},()=>fetchWithLimit(request(),async request=>{
    entered++; return new Response(await request.text());
  }));
  const busy = await fetchWithLimit(request(),()=>{throw new Error('must not parse');});
  assert.equal(busy.status,429);
  assert.equal(entered,1);
  releaseFirst();
  const failure = await first;
  assert.ok(failure instanceof Error);
  assert.equal(failure.message,'failed upload');
  for (const response of await Promise.all(queued)) assert.equal(await response.text(),'small');
  assert.equal(entered,4);
});
test('thumbnail requests do not stall behind an in-flight large upload', async () => {
  const { promise: held, resolve: releaseUpload } = Promise.withResolvers<void>();
  const upload = fetchWithLimit(new Request('https://test/api/upload', { method: 'POST', body: 'big' }), async () => {
    await held;
    return new Response('uploaded');
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  const thumb = await fetchWithLimit(
    new Request('https://test/api/files/id/thumbnail', { method: 'POST', body: 'thumb' }),
    async request => new Response(await request.text()),
  );
  assert.equal(thumb.status, 200);
  assert.equal(await thumb.text(), 'thumb');
  releaseUpload();
  assert.equal(await (await upload).text(), 'uploaded');
});
test('watcher coalesces edits, serializes builds and retries after failures', async () => {
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const runs: Change[][] = [];
  let active=0;
  let maximum=0;
  const errors: unknown[] = [];
  const { promise: finished, resolve: done } = Promise.withResolvers<void>();
  const queue = rebuildQueue(async changes => {
    maximum=Math.max(maximum,++active);
    runs.push([...changes].sort());
    try {
      if (runs.length===1) await held;
      if (runs.length===2) throw new Error('build failed');
      if (runs.length===3) done();
    } finally { active--; }
  },error=>{
    errors.push(error);
    queue.change('worker');
  },1);
  queue.change('assets'); queue.change('assets'); queue.change('worker');
  await new Promise(resolve=>setTimeout(resolve,10));
  queue.change('migrations');
  await new Promise(resolve=>setTimeout(resolve,10));
  release();
  await finished;
  queue.stop();
  assert.equal(maximum,1);
  assert.deepEqual(runs,[['assets','worker'],['migrations'],['worker']]);
  assert.equal(errors.length,1);
});

test('dev command watches real files, ignores generated output and shuts down', {timeout:10000}, async () => {
  const root=await mkdtemp(join(tmpdir(),'imgflare-dev-'));
  let child: ChildProcess | undefined;
  let output='';
  try {
    for (const dir of ['scripts','backend/migrations','web/shared','web/userscript','bin']) await mkdir(join(root,dir),{recursive:true});
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    for (const name of ['dev.ts','watch-loop.ts']) await copyFile(new URL('../scripts/'+name,import.meta.url),join(root,'scripts',name));
    for (const name of ['Cargo.toml','Cargo.lock','web/styles.css','web/shared/image.ts','backend/source.rs']) await writeFile(join(root,name),'initial');
    const log=join(root,'commands.jsonl');
    // Only `bun` is stubbed: a regression back to the separate `bunx` binary
    // would spawn something that never logs, and the waits below would fail.
    await copyFile(new URL('./fixtures/command-stub.ts', import.meta.url), join(root, 'bin/command-stub.ts'));
    await chmod(join(root, 'bin/command-stub.ts'), 0o755);
    await symlink('command-stub.ts', join(root, 'bin/bun'));
    const running=spawn(process.execPath,[join(root,'scripts/dev.ts')],{
      env:{...process.env,PATH:join(root,'bin')+':'+process.env.PATH,TEST_COMMAND_LOG:log},
      stdio:['ignore','pipe','pipe'],
    });
    child = running;
    running.stdout.on('data',chunk=>{output+=chunk;}); running.stderr.on('data',chunk=>{output+=chunk;});
    const commands=async(): Promise<Array<{command: string; args: string[]}>> => (await readFile(log,'utf8').catch(()=>'' )).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
    const until=async (predicate: () => boolean | Promise<boolean>) => {
      for (let n=0;n<100;n++) { if (await predicate()) return; await new Promise(resolve=>setTimeout(resolve,30)); }
      assert.fail('dev watcher timed out: '+output);
    };
    await until(async()=> (await commands()).some(command=>command.args.includes('dev')));
    await writeFile(join(root,'web/styles.css'),'changed css');
    await writeFile(join(root,'web/shared/image.ts'),'changed shared source');
    await writeFile(join(root,'backend/source.rs'),'changed Rust');
    await writeFile(join(root,'backend/migrations/init_03.sql'),'new migration');
    await until(async()=> (await commands()).some(command=>command.args.includes('build:assets')));
    const calls=await commands();
    assert.equal(calls.filter(call=>call.args.includes('build:worker')).length,1);
    assert.equal(calls.filter(call=>call.args.includes('build:assets')).length,1);
    assert.equal(calls.filter(call=>call.args.includes('migrations')).length,2);
    await writeFile(join(root,'web/userscript/image-uploader.user.js'),'generated');
    await new Promise(resolve=>setTimeout(resolve,220));
    assert.equal((await commands()).length,calls.length);
    await writeFile(join(root,'scripts/build-assets.ts'),'changed asset builder');
    await writeFile(join(root,'scripts/build-worker.ts'),'changed worker builder');
    await until(async()=> {
      const rebuilt = await commands();
      return rebuilt.filter(call=>call.args.includes('build:assets')).length === 2
        && rebuilt.filter(call=>call.args.includes('build:worker')).length === 2;
    });
    const closed=new Promise(resolve=>running.once('close',resolve));
    running.kill('SIGTERM');
    await closed;
    assert.equal(running.exitCode,0,output);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await rm(root,{recursive:true,force:true});
  }
});

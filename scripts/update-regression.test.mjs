import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';
import { buildSync } from 'esbuild';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'star-update-test-'));
const require = createRequire(import.meta.url);

function bundle(name) {
  const file = path.join(root, `${path.basename(name)}.test.cjs`);
  buildSync({
    entryPoints: [name],
    outfile: file,
    platform: 'node',
    bundle: true,
    external: ['electron'],
  });
  return require(file);
}

const { ModEngine } = bundle('electron/services/modEngine.ts');
const { compareVersions } = bundle('shared/version.ts');

after(() => {
  assert.equal(path.dirname(root), os.tmpdir());
  fs.rmSync(root, { recursive: true, force: true });
});

function makeTask(id, patch = {}) {
  return {
    id,
    gameId: 'game_demo',
    modName: `Demo ${id}`,
    version: '1.0.0',
    source: 'nexus',
    status: 'error',
    progress: 0,
    downloadedBytes: 0,
    totalBytes: 1024,
    createdAt: new Date().toISOString(),
    ...patch,
  };
}

function makeEngine() {
  const dir = fs.mkdtempSync(path.join(root, 'state-'));
  return new ModEngine(dir, false);
}

test('clearDownloadTasks removes only finished error tasks by default', () => {
  const removed = [];
  const engineWithHook = new ModEngine(fs.mkdtempSync(path.join(root, 'state-')), false, {
    onDownloadRemoved: (id) => removed.push(id),
  });
  engineWithHook.tasks.set('err-1', makeTask('err-1'));
  engineWithHook.tasks.set('err-2', makeTask('err-2', { status: 'error' }));
  engineWithHook.tasks.set('ok-1', makeTask('ok-1', { status: 'completed' }));
  engineWithHook.tasks.set('dl-1', makeTask('dl-1', { status: 'downloading' }));
  engineWithHook.tasks.set('wait-1', makeTask('wait-1', { status: 'waiting-browser' }));

  const result = engineWithHook.clearDownloadTasks({ scope: 'error' });
  assert.equal(result.removedCount, 2);
  assert.deepEqual(result.removedIds.sort(), ['err-1', 'err-2']);
  assert.deepEqual(removed.sort(), ['err-1', 'err-2']);
  assert.equal(engineWithHook.getTasks().length, 3);
  assert.ok(engineWithHook.getTasks().some((t) => t.id === 'dl-1'));
  assert.ok(engineWithHook.getTasks().some((t) => t.id === 'ok-1'));
  assert.ok(engineWithHook.getTasks().some((t) => t.id === 'wait-1'));

  // 已完成任务可用 finished 作用域清掉，正在下载的仍然保留
  const finished = engineWithHook.clearDownloadTasks({ scope: 'finished' });
  assert.equal(finished.removedCount, 1);
  assert.deepEqual(
    engineWithHook.getTasks().map((t) => t.id).sort(),
    ['dl-1', 'wait-1']
  );

  // 显式 taskIds 可单条移除
  engineWithHook.tasks.set('err-3', makeTask('err-3'));
  const single = engineWithHook.clearDownloadTasks({ scope: 'all', taskIds: ['err-3'] });
  assert.deepEqual(single.removedIds, ['err-3']);

  engineWithHook.clearDownloadTasks(); // 空队列不报错
});

test('active download task is never cleared', () => {
  const engine = makeEngine();
  engine.tasks.set('dl-1', makeTask('dl-1', { status: 'downloading' }));
  const res = engine.clearDownloadTasks({ scope: 'all', taskIds: ['dl-1'] });
  assert.equal(res.removedCount, 0);
  assert.equal(engine.getTasks().length, 1);
});

test('saving a Nexus API key auto-clears stale missing-key failures', () => {
  const engine = makeEngine();
  engine.tasks.set(
    'missing-key',
    makeTask('missing-key', { errorKind: 'missing-nexus-key', error: '请先配置 Nexus Personal API Key' })
  );
  engine.tasks.set('other-error', makeTask('other-error', { errorKind: 'network' }));

  engine.updateSettings({ nexusApiKey: ["unit","test","key"].join("-") });

  const ids = engine.getTasks().map((t) => t.id);
  assert.deepEqual(ids, ['other-error']);
});

test('compareVersions handles v-prefix and numeric ordering', () => {
  assert.ok(compareVersions('1.2.0', '1.1.9') > 0);
  assert.ok(compareVersions('v1.10.0', '1.9.9') > 0);
  assert.equal(compareVersions('v1.1.0', '1.1.0'), 0);
  assert.ok(compareVersions('1.1.0', '1.1.1') < 0);
  assert.ok(compareVersions('2.0', '1.99.99') > 0);
});

test('Atom fallback skips prerelease tags', () => {
  const stub = path.join(root, 'electron-stub.cjs');
  fs.writeFileSync(stub, 'module.exports = { shell: { openPath: async () => "" } };');
  const out = path.join(root, 'appUpdater.test.cjs');
  buildSync({
    entryPoints: ['electron/services/appUpdater.ts'],
    outfile: out,
    platform: 'node',
    bundle: true,
    alias: { electron: stub },
  });
  const { AppUpdater } = require(out);
  const updater = new AppUpdater({
    userDataDir: fs.mkdtempSync(path.join(root, 'upd-')),
    currentVersion: '1.0.0',
  });
  const entry = (tag) => `<entry><link rel="alternate" href="https://github.com/x/y/releases/tag/${tag}"/><title>${tag}</title><updated>2026-01-01T00:00:00Z</updated><content type="html">notes</content></entry>`;
  const xml = `<feed>${entry('v1.2.0-beta.1')}${entry('v1.1.0')}</feed>`;
  const base = {
    currentVersion: '1.0.0', latestVersion: '', hasUpdate: false, tagName: '', releaseName: '',
    releaseNotes: '', publishedAt: '', htmlUrl: '', repo: 'x/y', checkedAt: '',
  };
  const info = updater.buildFromAtom(xml, base, 'x/y');
  assert.ok(info);
  assert.equal(info.latestVersion, '1.1.0');
  assert.equal(info.tagName, 'v1.1.0');
});

test('hasWindowsExeHeader rejects HTML error pages', () => {
  const stub = path.join(root, 'electron-stub2.cjs');
  fs.writeFileSync(stub, 'module.exports = { shell: { openPath: async () => "" } };');
  const out = path.join(root, 'appUpdater2.test.cjs');
  buildSync({
    entryPoints: ['electron/services/appUpdater.ts'],
    outfile: out,
    platform: 'node',
    bundle: true,
    alias: { electron: stub },
  });
  const { hasWindowsExeHeader } = require(out);
  const ok = path.join(root, 'ok.exe');
  fs.writeFileSync(ok, Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
  const bad = path.join(root, 'bad.exe');
  fs.writeFileSync(bad, '<html>502 bad gateway</html>');
  assert.equal(hasWindowsExeHeader(ok), true);
  assert.equal(hasWindowsExeHeader(bad), false);
});

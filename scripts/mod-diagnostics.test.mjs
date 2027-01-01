import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';
import { buildSync } from 'esbuild';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'star-moddig-test-'));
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

const { computeModDiagnostics, detectWitcherEdition } = bundle('electron/services/modDiagnostics.ts');
const { discoverCrashLogsForGame } = bundle('electron/services/crashDiagnostics.ts');

after(() => {
  assert.equal(path.dirname(root), os.tmpdir());
  fs.rmSync(root, { recursive: true, force: true });
});

function write(dir, rel, content = 'x') {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function makeWitcherGame(installPath) {
  return {
    id: 'game_w3',
    name: 'The Witcher 3: Wild Hunt',
    engine: 'universal',
    installPath,
    modSubdir: 'mods',
    executablePath: 'bin/x64/witcher3.exe',
    coverImage: '',
    deployMethod: 'copy',
    activeProfileId: 'p',
    profiles: [],
    nexusDomain: 'thewitcher3',
  };
}

test('computeModDiagnostics reports per-mod Witcher risks and skips healthy mods', () => {
  const gameDir = fs.mkdtempSync(path.join(root, 'w3-'));
  write(gameDir, 'mods/modGood/content/blob0.bundle', 'x');
  write(gameDir, 'mods/modScriptA/content/scripts/a.ws', '// script');
  write(gameDir, 'mods/modScriptB/content/scripts/b.ws', '// script');
  write(gameDir, 'mods/modNoContent/info.txt', 'x');
  write(gameDir, 'mods/说明.txt', 'loose');
  write(gameDir, 'mods/modZero/content/empty.bundle', '');

  const deployed = [
    { modId: 'm_good', relativePath: 'mods/modGood/content/blob0.bundle' },
    { modId: 'm_a', relativePath: 'mods/modScriptA/content/scripts/a.ws' },
    { modId: 'm_b', relativePath: 'mods/modScriptB/content/scripts/b.ws' },
    { modId: 'm_nocontent', relativePath: 'mods/modNoContent/info.txt' },
    { modId: 'm_loose', relativePath: 'mods/说明.txt' },
    { modId: 'm_zero', relativePath: 'mods/modZero/content/empty.bundle' },
  ];

  const map = computeModDiagnostics(makeWitcherGame(gameDir), [], deployed);

  assert.equal(map.m_good, undefined, '正常 Mod 不应有风险提示');

  // 两个脚本 Mod：各自都是 fail 级别，且说明需要 Script Merger
  assert.ok(map.m_a.some((i) => i.id === 'scripts-need-merge' && i.severity === 'fail'));
  assert.ok(map.m_b.some((i) => i.id === 'scripts-need-merge' && i.severity === 'fail'));

  // 缺 content 目录
  assert.ok(map.m_nocontent.some((i) => i.id === 'missing-content-dir' && i.severity === 'warn'));

  // mods 根目录散落文件归属到对应 Mod
  assert.ok(map.m_loose.some((i) => i.id === 'loose-files-in-mods-root' && i.severity === 'warn'));

  // 0 字节文件
  assert.ok(map.m_zero.some((i) => i.id === 'zero-byte-file' && i.severity === 'fail'));
});

test('discoverCrashLogsForGame marks generated sample logs and sorts them last', () => {
  const gameDir = fs.mkdtempSync(path.join(root, 'w3-logs-'));
  const userDataDir = fs.mkdtempSync(path.join(root, 'userdata-'));
  const game = makeWitcherGame(gameDir);

  // 真实日志（修改时间设新一些）
  write(gameDir, 'BepInEx/LogOutput.log', '[Error] real crash');
  fs.utimesSync(path.join(gameDir, 'BepInEx/LogOutput.log'), new Date(), new Date(Date.now() + 5000));

  // 内置示例日志
  write(userDataDir, `sample-logs/${game.id}/Sample_Crash_LogOutput.log`, 'sample');

  const logs = discoverCrashLogsForGame(game, userDataDir);
  assert.ok(logs.length >= 2);
  const sample = logs.find((l) => l.fileName === 'Sample_Crash_LogOutput.log');
  assert.ok(sample && sample.isSample === true, '示例日志应带 isSample 标记');
  const real = logs.find((l) => l.fileName === 'LogOutput.log');
  assert.ok(real && !real.isSample, '真实日志不应被标成示例');
  assert.ok(!logs[0].isSample, '真实日志应排在示例日志前面');
});

test('detectWitcherEdition distinguishes Next-Gen and Classic layouts', () => {
  const ng = fs.mkdtempSync(path.join(root, 'ng-'));
  write(ng, 'bin/x64_dx12/witcher3.exe', 'x');
  assert.equal(detectWitcherEdition(makeWitcherGame(ng)), 'nextgen');
  const cl = fs.mkdtempSync(path.join(root, 'cl-'));
  write(cl, 'bin/x64/witcher3.exe', 'x');
  assert.equal(detectWitcherEdition(makeWitcherGame(cl)), 'classic');
});

test('CLASSIC-labelled mod on a Next-Gen game is flagged as incompatible', () => {
  const gameDir = fs.mkdtempSync(path.join(root, 'ng-compat-'));
  write(gameDir, 'bin/x64_dx12/witcher3.exe', 'x');
  const mods = [{ id: 'm1', name: 'Auto Apply Oils (CLASSIC)', fullName: '', description: '', files: [] }];
  const map = computeModDiagnostics(makeWitcherGame(gameDir), mods, []);
  assert.ok(map.m1 && map.m1.some((i) => i.id === 'compat-classic-on-nextgen' && i.severity === 'fail'));
});

test('script mod calling missing symbols / diverging from current scripts is flagged', () => {
  const gameDir = fs.mkdtempSync(path.join(root, 'ng-script-'));
  write(gameDir, 'bin/x64_dx12/witcher3.exe', 'x');
  const baseLines = Array.from({ length: 60 }, (_, i) => `line_${i}();`).join('\n');
  write(gameDir, 'content/content0/scripts/game/base.ws', `function BaseFunc()\n{\n${baseLines}\n}\n`);
  const filesDir = fs.mkdtempSync(path.join(root, 'modfiles-'));
  const modLines = Array.from({ length: 60 }, (_, i) => `old_line_${i}();`).join('\n');
  write(filesDir, 'Mods/modX/content/scripts/game/base.ws', `function BaseFunc()\n{\n  MissingOldFunc();\n${modLines}\n}\n`);
  const mods = [
    {
      id: 'm2',
      name: 'Old script mod',
      fullName: '',
      description: '',
      files: ['Mods/modX/content/scripts/game/base.ws'],
    },
  ];
  const map = computeModDiagnostics(makeWitcherGame(gameDir), mods, [], () => filesDir);
  assert.ok(map.m2 && map.m2.some((i) => i.id === 'compat-missing-symbols'));
  assert.ok(map.m2 && map.m2.some((i) => i.id === 'compat-script-outdated'));
});

test('a properly ported script (based on current game scripts) is not flagged', () => {
  const gameDir = fs.mkdtempSync(path.join(root, 'ng-script-ok-'));
  write(gameDir, 'bin/x64_dx12/witcher3.exe', 'x');
  const baseLines = Array.from({ length: 60 }, (_, i) => `line_${i}();`).join('\n');
  write(gameDir, 'content/content0/scripts/game/base.ws', `function BaseFunc()\n{\n${baseLines}\n}\n`);
  const filesDir = fs.mkdtempSync(path.join(root, 'modfiles-ok-'));
  write(
    filesDir,
    'Mods/modX/content/scripts/game/base.ws',
    `function BaseFunc()\n{\n${baseLines}\n  // ported hook\n  line_0();\n}\n`
  );
  const mods = [
    { id: 'm3', name: 'Ported mod (Next-Gen 移植版)', fullName: '', description: '', files: ['Mods/modX/content/scripts/game/base.ws'] },
  ];
  const map = computeModDiagnostics(makeWitcherGame(gameDir), mods, [], () => filesDir);
  assert.equal(map.m3, undefined, JSON.stringify(map.m3));
});

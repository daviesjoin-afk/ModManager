import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';
import { buildSync } from 'esbuild';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'star-translator-test-'));
const require = createRequire(import.meta.url);
const bundlePath = path.join(root, 'translator.test.cjs');
buildSync({
  entryPoints: ['electron/services/translator.ts'],
  outfile: bundlePath,
  platform: 'node',
  bundle: true,
  external: ['electron'],
});
const { TranslatorService } = require(bundlePath);

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  assert.equal(path.dirname(root), os.tmpdir());
  fs.rmSync(root, { recursive: true, force: true });
});

function jsonResponse(obj) {
  return new Response(JSON.stringify(obj), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('races providers: returns fast via Edge when Google/Transmart hang', async () => {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    calls.push(url);
    if (url.includes('clients5.google.com') || url.includes('transmart.qq.com')) {
      return await new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        const timer = setTimeout(() => reject(new Error('timeout')), 5000);
        timer.unref?.();
      });
    }
    if (url.includes('edge.microsoft.com/translate/auth')) {
      return new Response('eyJhbGciOiJub25lIn0.eyJleHAiOjk5OTk5OTk5OTl9.', { status: 200 });
    }
    if (url.includes('api-edge.cognitive.microsofttranslator.com')) {
      const body = JSON.parse(init.body);
      return jsonResponse(body.map((x) => ({ translations: [{ text: `译:${x.Text}` }] })));
    }
    return new Response('nope', { status: 500 });
  };

  const svc = new TranslatorService(fs.mkdtempSync(path.join(root, 'svc-')));
  const t0 = Date.now();
  const res = await svc.translateTexts(['Hello world'], 'zh-CN');
  const ms = Date.now() - t0;
  assert.equal(res['Hello world'], '译:Hello world');
  assert.ok(ms < 2000, `should not wait for hanging providers (took ${ms}ms)`);
  assert.ok(calls.some((u) => u.includes('api-edge.cognitive.microsofttranslator.com')));
});

test('falls back to MyMemory when every batch provider fails', async () => {
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('mymemory.translated.net')) {
      return jsonResponse({
        responseStatus: 200,
        responseData: { translatedText: '你好世界' },
      });
    }
    if (url.includes('clients5.google.com')) return new Response('err', { status: 503 });
    if (url.includes('edge.microsoft.com')) return new Response('no', { status: 404 });
    if (url.includes('api-edge.cognitive.microsofttranslator.com')) return new Response('no', { status: 401 });
    if (url.includes('transmart.qq.com')) return new Response('err', { status: 500 });
    return new Response('nope', { status: 500 });
  };

  const svc = new TranslatorService(fs.mkdtempSync(path.join(root, 'svc-')));
  const res = await svc.translateTexts(['Hello world'], 'zh-CN');
  assert.equal(res['Hello world'], '你好世界');
});

test('caches translations so repeated calls skip the network', async () => {
  let fetchCount = 0;
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.url;
    fetchCount++;
    if (url.includes('clients5.google.com')) {
      return jsonResponse(['缓存测试译文']);
    }
    return new Response('no', { status: 500 });
  };

  const svc = new TranslatorService(fs.mkdtempSync(path.join(root, 'svc-')));
  const first = await svc.translateTexts(['Cache me'], 'zh-CN');
  assert.equal(first['Cache me'], '缓存测试译文');
  const afterFirst = fetchCount;
  const second = await svc.translateTexts(['Cache me'], 'zh-CN');
  assert.equal(second['Cache me'], '缓存测试译文');
  assert.equal(fetchCount, afterFirst, 'second call should be served from cache');
});

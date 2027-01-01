import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { buildSync } from 'esbuild';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'star-single-stream-test-'));
const require = createRequire(import.meta.url);
const bundlePath = path.join(root, 'chunkedDownloader.test.cjs');
buildSync({
  entryPoints: ['electron/services/chunkedDownloader.ts'],
  outfile: bundlePath,
  platform: 'node',
  bundle: true,
  external: ['electron'],
});
const { downloadFileAccelerated } = require(bundlePath);

const PAYLOAD = Buffer.alloc(1000, 0x42);

let server;
let port;
let mode = 'healthy';

before(async () => {
  server = http.createServer((req, res) => {
    if (mode === 'truncated') {
      // Claim 1000 bytes, cleanly end after 600 bytes (chunked, no content-length)
      res.writeHead(206, { 'Content-Range': 'bytes 0-999/1000', 'Accept-Ranges': 'bytes' });
      res.write(PAYLOAD.subarray(0, 600));
      res.end();
      return;
    }
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const start = m ? Number(m[1]) : 0;
      const end = Math.min(PAYLOAD.length - 1, m && m[2] ? Number(m[2]) : PAYLOAD.length - 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${PAYLOAD.length}`,
        'Content-Length': String(end - start + 1),
        'Accept-Ranges': 'bytes',
      });
      res.end(PAYLOAD.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { 'Content-Length': String(PAYLOAD.length) });
    res.end(PAYLOAD);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(() => {
  server?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function runSingleStream(dest) {
  return downloadFileAccelerated({
    mirrors: [{ name: 'local', shortName: 'local', url: `http://127.0.0.1:${port}/file.bin` }],
    destPath: dest,
    threads: 1,
    enableMultiThread: false,
    enableCdnRace: false,
  });
}

test('a cleanly-ended truncated stream is rejected, not treated as complete', async () => {
  mode = 'truncated';
  const dest = path.join(root, 'truncated.bin');
  await assert.rejects(() => runSingleStream(dest), /下载不完整|下载失败|连接/);
  assert.equal(fs.existsSync(dest), false);
});

test('healthy single-stream download writes the exact payload', async () => {
  mode = 'healthy';
  const dest = path.join(root, 'healthy.bin');
  const res = await runSingleStream(dest);
  assert.equal(res.totalBytes, PAYLOAD.length);
  const buf = fs.readFileSync(dest);
  assert.equal(buf.length, PAYLOAD.length);
  assert.ok(buf.equals(PAYLOAD));
});

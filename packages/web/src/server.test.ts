import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { request as httpRequest, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import {
  MAX_NAME_BYTES,
  cleanupTempDirs,
  contentDisposition,
  createGazzaServer,
  parseFileName,
} from './server';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

let server: Server;
let baseUrl = '';

test.before(async () => {
  server = createGazzaServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await cleanupTempDirs();
});

test('parseFileName enforces length, control-char, and path-traversal rules', () => {
  assert.equal(parseFileName(null, 'payload.bin'), 'payload.bin');
  assert.equal(parseFileName('', 'payload.bin'), 'payload.bin');
  assert.equal(parseFileName('.', 'payload.bin'), 'payload.bin');
  assert.equal(parseFileName('..', 'payload.bin'), 'payload.bin');
  assert.equal(parseFileName('../../etc/passwd', 'payload.bin'), 'passwd');
  assert.equal(parseFileName('..\\..\\secret.txt', 'payload.bin'), 'secret.txt');

  // Exact byte limit allowed; one byte over rejected.
  const exactAscii = 'a'.repeat(MAX_NAME_BYTES);
  assert.equal(parseFileName(exactAscii, 'payload.bin'), exactAscii);
  assert.throws(() => parseFileName('a'.repeat(MAX_NAME_BYTES + 1), 'payload.bin'), /too long/i);

  // Multibyte UTF-8 counted by bytes, not UTF-16 code units ("é" is 2 UTF-8 bytes).
  const exactUtf8 = 'é'.repeat(MAX_NAME_BYTES / 2);
  assert.equal(parseFileName(exactUtf8, 'payload.bin'), exactUtf8);
  assert.throws(() => parseFileName(exactUtf8 + 'a', 'payload.bin'), /too long/i);

  // Control characters (NUL, CR, LF, tab) rejected.
  for (const bad of ['a\0b.txt', 'a\rb.txt', 'a\nb.txt', 'a\r\nb.txt', 'a\x1fb.txt', 'a\x7fb.txt']) {
    assert.throws(() => parseFileName(bad, 'payload.bin'), /control characters/i);
  }
});

test('contentDisposition produces header-safe values for hostile names', () => {
  const header = contentDisposition('evil\r\n"quoted";é.mp4');
  assert.ok(!/[\r\n\0]/.test(header));
  assert.match(header, /^attachment; filename="[^"]+"; filename\*=UTF-8''/);
  assert.ok(header.includes('filename="evil_quoted___.mp4"'));

  const withBackslash = contentDisposition('..\\secret\\report.mp4');
  assert.ok(withBackslash.includes('filename="report.mp4"'));
});

test('oversized 300-char filename on POST /encode returns 400 and keeps server alive', async () => {
  const name = 'a'.repeat(300);
  const res = await fetch(`${baseUrl}/encode?platform=youtube&name=${name}`, {
    method: 'POST',
    body: 'hello gazza test 123\n',
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /too long/i);

  const limits = await fetch(`${baseUrl}/limits`);
  assert.equal(limits.status, 200);
});

test('NUL and CRLF filenames on POST /encode return 400 without leaking temp paths', async () => {
  for (const encoded of ['a%00b.txt', 'a%0d%0ab.txt']) {
    const res = await fetch(`${baseUrl}/encode?platform=youtube&name=${encoded}`, {
      method: 'POST',
      body: 'hello gazza test 123\n',
    });
    assert.equal(res.status, 400);
    const text = await res.text();
    assert.ok(!text.includes('gazza-web-'), `response leaked temp path: ${text}`);
    assert.match(text, /control characters/i);
  }
});

test('prototype property names as platform return 400 instead of 500', async () => {
  for (const platform of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const res = await fetch(`${baseUrl}/estimate?platform=${platform}&size=100`);
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /Unknown platform/);
  }
});

test('invalid split and size query parameters return 400', async () => {
  for (const query of ['split=-1', 'split=0', 'split=abc', 'size=-5', 'size=NaN']) {
    const res = await fetch(`${baseUrl}/estimate?platform=youtube&${query}`);
    assert.equal(res.status, 400);
  }
});

test('malformed Host header does not crash the server', async () => {
  const { port } = server.address() as AddressInfo;
  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: '/limits', headers: { host: 'bad host:99999' } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 200);
});

test('encode, download, and decode round trip works with long and special filenames', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const payload = 'hello gazza roundtrip 123\n';
  const fileName = 'x'.repeat(180) + ' "é".txt';

  const encodeRes = await fetch(
    `${baseUrl}/encode?platform=youtube&name=${encodeURIComponent(fileName)}`,
    { method: 'POST', body: payload }
  );
  assert.equal(encodeRes.status, 200);
  const events = (await encodeRes.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const done = events.find((e) => e.done === true) as
    | { id: string; parts: { name: string; bytes: number; index: number }[] }
    | undefined;
  assert.ok(done, `expected done event, got ${JSON.stringify(events)}`);
  assert.equal(done.parts.length, 1);

  const dlRes = await fetch(`${baseUrl}/download/${done.id}/0`);
  assert.equal(dlRes.status, 200);
  const cd = dlRes.headers.get('content-disposition') ?? '';
  assert.match(cd, /^attachment; filename="[^"]+"; filename\*=UTF-8''/);
  const mp4 = new Uint8Array(await dlRes.arrayBuffer());
  assert.ok(mp4.byteLength > 0);

  // Decode the carrier back and test /recovered with hostile Content-Disposition query name.
  const { id: jobId } = (await (await fetch(`${baseUrl}/decode/job`, { method: 'POST' })).json()) as { id: string };
  const upRes = await fetch(`${baseUrl}/decode/upload?job=${jobId}`, { method: 'POST', body: mp4 });
  assert.equal(upRes.status, 200);

  const decRes = await fetch(`${baseUrl}/decode?job=${jobId}&platform=youtube`, { method: 'POST' });
  assert.equal(decRes.status, 200);
  const decEvents = (await decRes.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const decDone = decEvents.find((e) => e.done === true) as { name: string; bytes: number } | undefined;
  assert.ok(decDone, `expected decode done event, got ${JSON.stringify(decEvents)}`);
  assert.equal(decDone.name, fileName);

  const recRes = await fetch(`${baseUrl}/recovered/${jobId}?name=evil%0d%0a"quoted".txt`);
  assert.equal(recRes.status, 200);
  assert.equal(await recRes.text(), payload);
  assert.ok(!/[\r\n]/.test(recRes.headers.get('content-disposition') ?? ''));
});

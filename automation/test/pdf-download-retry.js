'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { mock } = require('node:test');
const { loadOfficialSource } = require('../src/source-loader');
const { sourceFailureMarkdown } = require('../src/status');

async function testPdfDownloadRetry() {
  const full = fs.readFileSync(path.join(__dirname, 'golden/pdf/two-page-field-offsets.pdf'));
  const prefix = full.subarray(0, full.indexOf('xref\n'));
  const partial = { status: 206, headers: { 'Content-Range': `bytes 0-${prefix.length - 1}/${full.length}` }, body: prefix };
  const complete = { body: full };
  const intake = { datasheetUrl: 'https://manual.example/guide.pdf' };
  const replies = [];
  const requested = [];
  const server = http.createServer((request, response) => {
    requested.push(request.url);
    const next = replies.shift();
    if (!next) { response.writeHead(500).end(); return; }
    response.writeHead(next.status || 200, { 'Content-Type': 'application/pdf', ...next.headers });
    if (next.abort) response.write(next.body, () => response.destroy());
    else response.end(next.body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const lookup = mock.method(dns, 'lookup', async () => [
    { address: '203.0.113.10', family: 4 }, { address: '203.0.113.11', family: 4 }
  ]);
  const transport = mock.method(https, 'request', (url, options, callback) =>
    http.request({ hostname: '127.0.0.1', port: server.address().port, path: url.pathname, headers: options.headers }, callback));
  async function run(sequence, check, expectedPaths = sequence.map(() => '/guide.pdf')) {
    requested.length = 0;
    replies.push(...sequence);
    await check(loadOfficialSource(intake));
    assert.deepEqual(requested, expectedPaths);
    assert.equal(replies.length, 0);
  }
  async function checkComplete(promise) {
    const result = await promise;
    assert.equal(result.sha256, crypto.hash('sha256', full));
    assert.equal(result.pages, 2);
    assert.match(result.text, /HUMIDITY offset 0 length 2 scale 0\.1/);
  }
  try {
    await run([partial, complete], checkComplete);
    await run([{ body: prefix }, complete], checkComplete);
    await run([{ abort: true, body: prefix, headers: { 'Content-Length': full.length } }, complete], checkComplete);
    const redirect = { status: 302, headers: { Location: '/file.pdf' } };
    await run([redirect, partial, redirect, complete], checkComplete, ['/guide.pdf', '/file.pdf', '/guide.pdf', '/file.pdf']);
    await run([partial, partial], promise => assert.rejects(promise, error => {
      assert.equal(error.code, 'PDF_DOWNLOAD_INCOMPLETE');
      const feedback = sourceFailureMarkdown({ error });
      for (const attempt of [1, 2]) {
        assert(feedback.includes(`Download attempt ${attempt} of 2: Received ${prefix.length} PDF bytes`));
      }
      assert(feedback.includes(`HTTP 206 returned bytes 0-${prefix.length - 1} of ${full.length}`));
      assert(feedback.includes('missing startxref and %%EOF'));
      return true;
    }));
    await run([complete], checkComplete);
    await run([{ ...complete, status: 206, headers: { 'Content-Range': `bytes 0-${full.length - 1}/${full.length}` } }], checkComplete);
    await run([{ body: Buffer.from('%PDF-1.7\ninvalid\nstartxref\n0\n%%EOF') }], promise =>
      assert.rejects(promise, { code: 'PDF_INVALID_STRUCTURE' }));
    await run([{ status: 404 }], promise => assert.rejects(promise, /HTTP 404/));
  } finally {
    transport.mock.restore();
    lookup.mock.restore();
    await new Promise(resolve => server.close(resolve));
  }
}

module.exports = { testPdfDownloadRetry };

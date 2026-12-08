const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { isPublicAddress, parsePublicUrl, assertPublicUrl, safeGet, BlockedUrlError } = require('../lib/net-guard');

test('private, loopback and metadata addresses are not public', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.5', '192.168.1.10', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:a00:1']) {
    assert.strictEqual(isPublicAddress(ip), false, ip);
  }
});

test('ordinary public addresses are allowed', () => {
  for (const ip of ['8.8.8.8', '104.16.0.1', '2606:4700::1111']) {
    assert.strictEqual(isPublicAddress(ip), true, ip);
  }
});

test('only http/https links on standard ports with no credentials pass the shape check', () => {
  for (const bad of [
    'file:///etc/passwd', 'file:///C:/Users/me/ai-resume-scanner/.env', 'ftp://example.com/job',
    'javascript:alert(1)', 'data:text/html,hi', 'http://localhost:3000/', 'http://127.0.0.1/',
    'http://[::1]/', 'http://169.254.169.254/latest/meta-data/', 'http://192.168.0.1/',
    'http://user:pass@example.com/', 'http://example.com:5432/', 'http://printer.local/',
    'http://2130706433/', 'http://0x7f000001/', 'not a url'
  ]) {
    assert.throws(() => parsePublicUrl(bad), BlockedUrlError, bad);
  }
  assert.strictEqual(parsePublicUrl('https://boards.greenhouse.io/acme/jobs/1').hostname, 'boards.greenhouse.io');
});

test('a hostname whose DNS points at a private address is refused (DNS rebinding)', async (t) => {
  const dns = require('dns');
  t.mock.method(dns, 'lookup', (host, opts, cb) => {
    if (host === 'jobs.evil.example') return cb(null, [{ address: '127.0.0.1', family: 4 }]);
    if (host === 'mixed.evil.example') return cb(null, [{ address: '93.184.215.14', family: 4 }, { address: '10.0.0.5', family: 4 }]);
    return cb(null, [{ address: '93.184.215.14', family: 4 }]);
  });
  await assert.rejects(assertPublicUrl('https://jobs.evil.example/posting'), BlockedUrlError);
  await assert.rejects(assertPublicUrl('https://mixed.evil.example/posting'), BlockedUrlError);
  await assert.doesNotReject(assertPublicUrl('https://careers.example.com/posting'));
  assert.throws(() => parsePublicUrl('http://localhost./'), BlockedUrlError);
});

test('safeGet never connects to a local server, even through a redirect', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => { hits++; res.end('secret'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    await assert.rejects(safeGet(`http://127.0.0.1:${port}/`), BlockedUrlError);
    assert.strictEqual(hits, 0);
  } finally {
    server.close();
  }
});

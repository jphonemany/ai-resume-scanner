// Guards every outbound request the server makes on a user's behalf (job links).
//
// Without this, a "job link" like file:///path/to/.env, http://localhost:5432 or
// http://169.254.169.254/ (cloud metadata) makes the server read things only it
// can reach, then send the contents to the AI where they can be echoed back.
// Rules: http/https only, standard ports only, no credentials in the URL, and the
// hostname must resolve to a public IP address. The IP check runs at connect
// time (custom DNS lookup), so DNS rebinding and redirects can't sneak past it.

const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const zlib = require('zlib');

class BlockedUrlError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BlockedUrlError';
  }
}

const blockList = new net.BlockList();
// IPv4 ranges that are not the public internet.
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
].forEach(([address, prefix]) => blockList.addSubnet(address, prefix, 'ipv4'));
// IPv6 ranges that are not the public internet (or that wrap an IPv4 address).
[
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
  ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7],
  ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]
].forEach(([address, prefix]) => blockList.addSubnet(address, prefix, 'ipv6'));
// IPv4-mapped IPv6 (::ffff:a.b.c.d) can hide a private IPv4 address. Kept in its own
// list because Node treats every plain IPv4 address as inside this range.
const mappedList = new net.BlockList();
mappedList.addSubnet('::ffff:0:0', 96, 'ipv6');

const ALLOWED_PORTS = new Set(['', '80', '443']);

function isPublicAddress(ip) {
  const family = net.isIP(ip);
  if (family === 0) return false;
  // Real public sites never need IPv4-mapped IPv6, so it's refused outright.
  if (family === 6 && mappedList.check(ip, 'ipv6')) return false;
  return !blockList.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

/** Parses and checks a URL's shape (no DNS). Throws BlockedUrlError if it isn't allowed. */
function parsePublicUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new BlockedUrlError('That is not a valid link. Use a full https:// address.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BlockedUrlError('Only http:// and https:// job links are allowed.');
  }
  if (url.username || url.password) {
    throw new BlockedUrlError('Links with a username or password in them are not allowed.');
  }
  if (!ALLOWED_PORTS.has(url.port)) {
    throw new BlockedUrlError('Only links on the standard web ports (80/443) are allowed.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new BlockedUrlError('Links to this computer or a private network are not allowed.');
  }
  if (net.isIP(host) && !isPublicAddress(host)) {
    throw new BlockedUrlError('Links to this computer or a private network are not allowed.');
  }
  return url;
}

/** DNS lookup that refuses to hand back any non-public address. Used at connect time. */
function publicOnlyLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  dns.lookup(hostname, { all: true, family: options.family || 0 }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || addresses.some(a => !isPublicAddress(a.address))) {
      return callback(new BlockedUrlError('Links to this computer or a private network are not allowed.'));
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

/** Full check: URL shape plus DNS. Resolves to the parsed URL or throws BlockedUrlError. */
async function assertPublicUrl(raw) {
  const url = parsePublicUrl(raw);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return url;
  await new Promise((resolve, reject) => {
    publicOnlyLookup(host, { all: true }, err => (err ? reject(err) : resolve()));
  });
  return url;
}

function decode(res) {
  const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
  if (encoding === 'gzip' || encoding === 'x-gzip') return res.pipe(zlib.createGunzip());
  if (encoding === 'deflate') return res.pipe(zlib.createInflate());
  if (encoding === 'br') return res.pipe(zlib.createBrotliDecompress());
  return res;
}

function requestOnce(url, headers, deadline, maxBytes) {
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const e = new Error('Request timed out'); e.name = 'TimeoutError'; return reject(e);
    }
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(url, {
      method: 'GET',
      headers,
      lookup: publicOnlyLookup,
      agent: false,
      timeout: remaining
    }, res => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        return resolve({ status, location: res.headers.location });
      }
      const body = decode(res);
      const chunks = [];
      let size = 0;
      body.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          // Big enough to read the job text; stop downloading the rest.
          chunks.push(chunk.subarray(0, Math.max(0, chunk.length - (size - maxBytes))));
          req.destroy();
          return resolve({ status, body: Buffer.concat(chunks).toString('utf-8') });
        }
        chunks.push(chunk);
      });
      body.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf-8') }));
      body.on('error', reject);
    });
    req.on('timeout', () => {
      const e = new Error('Request timed out'); e.name = 'TimeoutError'; req.destroy(e);
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * GET a public web page. Follows up to 5 redirects, re-checking every hop.
 * Resolves to { ok, status, body, finalUrl }.
 */
async function safeGet(raw, { headers = {}, timeoutMs = 15000, maxBytes = 3 * 1024 * 1024, maxRedirects = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let url = parsePublicUrl(raw);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await requestOnce(url, headers, deadline, maxBytes);
    if (res.location === undefined) {
      return { ok: res.status >= 200 && res.status < 300, status: res.status, body: res.body, finalUrl: url.href };
    }
    url = parsePublicUrl(new URL(res.location, url).href);
  }
  throw new Error('Too many redirects');
}

module.exports = { BlockedUrlError, isPublicAddress, parsePublicUrl, assertPublicUrl, publicOnlyLookup, safeGet };

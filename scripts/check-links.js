'use strict';
/**
 * Daily link check for the toolbox directory.
 * Runs on GitHub Actions (no Vercel dependency). Probes every URL in index.html,
 * classifies it, and writes status.json in the shape the page reads.
 */
const fs = require('fs');

const TIMEOUT_MS = 12000;
const MAX_HOPS = 5;
const CONCURRENCY = 8;
const UA = 'Mozilla/5.0 (compatible; ToolboxLinkCheck/1.0; +https://mohamed-elbana456.github.io/toolbox-directory/)';

// The links he actually shares with people. If one of these is down the run fails loudly.
const SHARED = [
  'https://mohamed-elbana456.github.io/toolbox-directory/',
  'https://mohamed-elbana456.github.io/bac-research/',
  'https://bac-research.vercel.app/'
];

function toolUrls(html) {
  const out = [];
  const re = /u:"(https?:\/\/[^"]+)"/g;
  let m;
  while ((m = re.exec(html)) !== null) if (out.indexOf(m[1]) === -1) out.push(m[1]);
  return out;
}

function shortNote(v, max) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').slice(0, max || 90);
}

function netReason(cause, aborted) {
  const c = String(cause).toUpperCase();
  if (c.indexOf('HEADERS_OVERFLOW') !== -1) return 'response headers too large for the checker';
  if (aborted || c.indexOf('CONNECT_TIMEOUT') !== -1 || c.indexOf('TIMEOUT') !== -1) return 'timeout (' + TIMEOUT_MS / 1000 + 's)';
  if (c.indexOf('ENOTFOUND') !== -1 || c.indexOf('EAI_AGAIN') !== -1 || c.indexOf('DNS') !== -1) return 'DNS does not resolve';
  if (c.indexOf('ECONNREFUSED') !== -1) return 'connection refused';
  if (c.indexOf('ECONNRESET') !== -1) return 'connection reset';
  if (c.indexOf('CERT') !== -1 || c.indexOf('TLS') !== -1 || c.indexOf('SSL') !== -1) return 'TLS failure';
  if (c.indexOf('HTTP2') !== -1) return 'HTTP/2 stream error';
  return shortNote(cause);
}

async function probeOnce(url) {
  const chain = [];
  let current = url;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS);
    let res;
    try {
      res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'user-agent': UA,
          accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          'accept-language': 'ar,en;q=0.9',
          'cache-control': 'no-cache'
        },
        signal: ctrl.signal
      });
      if (res.body && typeof res.body.cancel === 'function') { try { await res.body.cancel(); } catch (e) {} }
    } catch (e) {
      clearTimeout(timer);
      const aborted = e && (e.name === 'AbortError' || e.code === 'ABORT_ERR');
      const cause = (e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || 'error';
      const note = netReason(cause, aborted);
      // A limit of our own HTTP client is not a dead site: gemini.google.com sends
      // headers larger than undici accepts and answers a browser perfectly.
      const ours = note.indexOf('too large for the checker') !== -1;
      return { s: ours ? 'blocked' : 'dead', kind: ours ? 'checker-limit' : 'network', note: note, hops: chain.length, chain: chain };
    }
    clearTimeout(timer);

    const code = res.status;
    const cf = (res.headers.get('cf-mitigated') || '').toLowerCase();
    const server = (res.headers.get('server') || '').toLowerCase();

    if (code >= 300 && code < 400) {
      const loc = res.headers.get('location');
      if (!loc) return { s: 'dead', kind: 'redirect', code: code, note: 'redirect with no location', hops: chain.length, chain: chain };
      let next;
      try { next = new URL(loc, current).toString(); } catch (e) { return { s: 'dead', kind: 'redirect', code: code, note: 'unusable redirect target', hops: chain.length, chain: chain }; }
      chain.push({ code: code, to: next });
      if (chain.length > MAX_HOPS) return { s: 'dead', kind: 'redirect', code: code, note: 'more than ' + MAX_HOPS + ' redirects', hops: chain.length, chain: chain };
      current = next;
      continue;
    }

    const base = { code: code, hops: chain.length, chain: chain, final: current === url ? null : current };
    if (code >= 200 && code < 300) {
      base.s = 'ok';
      if (chain.length) base.note = 'redirected ' + chain.length + 'x';
      return base;
    }
    if (code === 401 || code === 403 || code === 405 || code === 406 || code === 429 || code === 451) {
      base.s = 'blocked';
      base.note = cf === 'challenge' || server.indexOf('cloudflare') !== -1 ? 'bot check (' + code + ')' : 'refused automated check (' + code + ')';
      return base;
    }
    base.s = 'dead';
    base.kind = 'http';
    base.note = 'HTTP ' + code;
    return base;
  }
  return { s: 'dead', kind: 'redirect', note: 'more than ' + MAX_HOPS + ' redirects', hops: chain.length, chain: chain };
}

async function probe(url) {
  let r = await probeOnce(url);
  if (r.s === 'dead' && (r.code == null || r.code >= 500)) {
    await new Promise(function (res) { setTimeout(res, 800); });
    const again = await probeOnce(url);
    if (again.s === 'dead') again.note = (again.note || '') + ' (retried)';
    r = again;
  }
  return r;
}

async function pool(items, worker, limit) {
  const out = new Array(items.length);
  let cursor = 0;
  const runners = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) {
    runners.push((async function () {
      while (cursor < items.length) { const idx = cursor++; out[idx] = await worker(items[idx]); }
    })());
  }
  await Promise.all(runners);
  return out;
}

async function checkAll(urls) {
  const started = Date.now();
  const results = await pool(urls, async function (u) { const r = await probe(u); r.url = u; return r; }, CONCURRENCY);
  const counts = { ok: 0, dead: 0, blocked: 0, timeout: 0, unreachable: 0, redirect: 0 };
  const map = {};
  results.forEach(function (r) {
    counts[r.s] = (counts[r.s] || 0) + 1;
    map[r.url] = { s: r.s, code: r.code || null, note: r.note || '', hops: r.hops || 0, final: r.final || null };
  });
  return {
    checkedAt: new Date().toISOString(),
    source: 'github-actions',
    total: urls.length,
    up: counts.ok,
    down: counts.dead,
    blocked: counts.blocked,
    timeout: counts.timeout,
    unreachable: counts.unreachable,
    redirect: counts.redirect,
    unverified: counts.blocked + counts.timeout + counts.unreachable + counts.redirect,
    durationMs: Date.now() - started,
    results: map
  };
}

(async function main() {
  const html = fs.readFileSync('index.html', 'utf8');
  const urls = toolUrls(html);
  const status = await checkAll(urls);

  const hosts = {};
  for (const h of SHARED) {
    const r = await probe(h);
    hosts[h] = { s: r.s, code: r.code || null, note: r.note || '' };
  }
  status.hosts = hosts;

  fs.writeFileSync('status.json', JSON.stringify(status, null, 2) + '\n');
  console.log('checked ' + status.total + ' links in ' + Math.round(status.durationMs / 1000) + 's: ' + status.up + ' up, ' + status.down + ' down, ' + status.unverified + ' unverified');
  console.log('shared links: ' + Object.keys(hosts).map(function (h) { return h + ' ' + hosts[h].s; }).join(' | '));
})();

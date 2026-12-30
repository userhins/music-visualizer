// 洛雪音乐音源沙盒：复刻 globalThis.lx，加载音源目录下的 *.js
// 音源目录优先级：环境变量 DHH_SOURCES > 本目录/音源 > 本目录/sources > D:\大杂烩\music\音源
// 命令：
//   info                                             列出所有音源能力
//   search <关键词>                                   用带 search 的音源搜索，输出标准化结果
//   url    <json(musicInfo)> [qualities] [sources]   按所选音源取直链；sources 为逗号分隔的文件名
//   lyric  <json(musicInfo)>                         取歌词
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');
const vm = require('vm');

function resolveSourceDir() {
  const cands = [
    process.env.DHH_SOURCES,
    path.join(__dirname, '音源'),
    path.join(__dirname, 'sources'),
    'D:\\大杂烩\\music\\音源',
  ].filter(Boolean);
  for (const d of cands) {
    try { if (fs.statSync(d).isDirectory()) return d; } catch (e) {}
  }
  return cands[0];
}
const SOURCE_DIR = resolveSourceDir();
// 默认优先音源（无损/高码率档：用户未指定音源时使用）
const PRIORITY_URL = ['栖弦Dev1.1.2蛊.js', '裤佬SVIP音源(二改整合版) （优+）v3.1.0.js', '椰子音源 春·清明.js'];
// 低码率档（320k / 192k / 128k）单独指定优先音源：
// 有些音源对“播放”请求（非无损档）会返回固定的推广曲/串歌（例如 栖弦Dev1.1.2蛊 的 320k/128k 无论搜什么歌都返回同一首），
// 因此低码率档优先用真实返回对应歌曲低码率直链的音源（裤佬最快最稳），并跳过已知会串歌的音源。
const PRIORITY_LOW = ['裤佬SVIP音源(二改整合版) （优+）v3.1.0.js', '11.11.js', '椰子音源 春·清明.js'];
const LOW_TRAP_SOURCES = new Set(['栖弦Dev1.1.2蛊.js']);
const STRICT_QUALITIES = new Set(['master', 'hires', 'flac24bit', 'flac', 'atmos', 'atmos_plus', 'sky', 'jyeffect', 'jymaster']);
function isStrictQuality(q) { return STRICT_QUALITIES.has(String(q || '').toLowerCase()); }
function sameSourceName(a, b) { return a === b || a === b + '.js' || a + '.js' === b; }
// QQ 音乐直链文件名形如 C600002XrpfT0qvNMt.m4a / M5000046ZGIb2Z38j9.mp3，中间 14 位就是歌曲 mid；
// 已知歌曲 mid 时校验直链身份，避免音源返回别的歌（串歌）
function qqMidInUrl(u) {
  try {
    const base = decodeURIComponent(String(new URL(u).pathname.split('/').pop() || ''));
    const m = /^[A-Za-z]\d{3}([0-9A-Za-z]{14})\.(?:m4a|mp3|flac|ogg)$/.exec(base);
    return m ? m[1] : '';
  } catch (e) { return ''; }
}
function urlIdentityMismatch(u, info) {
  const want = String((info && (info.songmid || info.mid)) || '').trim();
  if (!want) return false;
  const got = qqMidInUrl(u);
  return !!got && got !== want;
}
const EVENT_NAMES = { inited: 'inited', request: 'request' };

function makeRequest() {
  return function request(url, options, cb) {
    if (typeof options === 'function') { cb = options; options = {}; }
    options = options || {};
    let u;
    try { u = new URL(url); } catch (e) { return cb(e); }
    const mod = u.protocol === 'https:' ? https : http;
    const method = (options.method || 'GET').toUpperCase();
    const headers = Object.assign({
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    }, options.headers || {});
    let body = options.body;
    if (body && typeof body === 'object' && !Buffer.isBuffer(body)) {
      body = JSON.stringify(body);
      if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/json';
    }
    if (body) headers['Content-Length'] = Buffer.byteLength(body);
    const req = mod.request(u, { method, headers, timeout: options.timeout || 15000 }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        const enc = (res.headers['content-encoding'] || '').toLowerCase();
        if (enc === 'gzip') { try { buf = zlib.gunzipSync(buf); } catch (e) {} }
        else if (enc === 'br') { try { buf = zlib.brotliDecompressSync(buf); } catch (e) {} }
        let text = buf.toString('utf8');
        const rt = options.responseType || '';
        let out = text;
        if (rt === 'json') { try { out = JSON.parse(text); } catch (e) {} }
        else if (rt === 'arraybuffer' || rt === 'buffer') out = buf;
        cb(null, { body: out, statusCode: res.statusCode, headers: res.headers });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', e => cb(e));
    if (body) req.write(body);
    req.end();
  };
}

const utils = {
  crypto: {
    md5: s => crypto.createHash('md5').update(s).digest('hex'),
    aesEncrypt: (text, key) => {
      const c = crypto.createCipheriv('aes-128-ecb', Buffer.from(key, 'base64'), '');
      return Buffer.concat([c.update(Buffer.from(text)), c.final()]).toString('base64');
    },
    aesDecrypt: (text, key) => {
      const d = crypto.createDecipheriv('aes-128-ecb', Buffer.from(key, 'base64'), '');
      return Buffer.concat([d.update(Buffer.from(text, 'base64')), d.final()]).toString();
    },
    sha256: s => crypto.createHash('sha256').update(s).digest('hex'),
    randomBytes: n => crypto.randomBytes(n).toString('hex'),
  },
  buffer: {
    bufToString: (buf, enc) => Buffer.from(buf).toString(enc || 'utf8'),
    stringToBuf: (s, enc) => Buffer.from(s, enc || 'utf8'),
  },
};

function loadSource(fname) {
  const request = makeRequest();
  let listeners = {};
  let initedData = null;
  const lx = {
    EVENT_NAMES, request,
    on: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
    send: (ev, data) => { if (ev === 'inited') initedData = data; },
    utils, env: 'node', version: '13.2.0', currentScriptInfo: { name: fname },
    log() {},
  };
  const silentConsole = { log() {}, error() {}, warn() {}, info() {}, debug() {} };
  const sandbox = {
    globalThis: null, console: silentConsole, lx,
    Buffer, URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
    TextEncoder, TextDecoder, encodeURIComponent, decodeURIComponent, Math, Date, JSON,
    Promise, Error, RegExp, parseInt, parseFloat, isNaN, Uint8Array, ArrayBuffer,
    module: { exports: {} }, exports: {},
    fetch: (u, o) => new Promise((res, rej) => request(u, o || {}, (e, r) => e ? rej(e) : res({
      ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, headers: r.headers,
      text: async () => typeof r.body === 'string' ? r.body : Buffer.from(r.body).toString('utf8'),
      json: async () => typeof r.body === 'string' ? JSON.parse(r.body) : r.body,
    }))),
  };
  sandbox.globalThis = sandbox;
  sandbox.globalThis.lx = lx;
  try {
    vm.runInNewContext(fs.readFileSync(path.join(SOURCE_DIR, fname), 'utf8'), sandbox, { filename: fname, timeout: 15000 });
  } catch (e) {
    return { fname, ok: false, err: String(e && e.message || e).slice(0, 200), sources: [] };
  }
  const hs = listeners[EVENT_NAMES.request] || [];
  const handler = (action, id, info) => Promise.all(hs.map(h => Promise.resolve().then(() => h({ action, source: id, info })))).then(r => r[0]);
  const srcs = Object.entries((initedData && initedData.sources) || {}).map(([id, s]) => ({
    id, fname, name: s.name, actions: s.actions || [], qualitys: s.qualitys || [], handler,
  }));
  return { fname, ok: true, sources: srcs };
}

function loadAll() {
  const files = fs.readdirSync(SOURCE_DIR).filter(f => f.toLowerCase().endsWith('.js'));
  const all = [];
  for (const f of files) all.push(loadSource(f));
  return all;
}

function prioRank(fname) {
  const i = PRIORITY_URL.indexOf(fname);
  return i < 0 ? 99 : i;
}

async function main() {
  const cmd = process.argv[2] || 'info';
  const loaded = loadAll();
  const allSources = loaded.flatMap(x => x.sources);
  if (cmd === 'info') {
    console.log(JSON.stringify({
      loaded: loaded.length,
      sourceDir: SOURCE_DIR,
      priority: PRIORITY_URL,
      failed: loaded.filter(x => !x.ok).map(x => ({ fname: x.fname, err: x.err })),
      sources: allSources.map(s => ({ id: s.id, name: s.name, actions: s.actions, qualitys: s.qualitys, fname: s.fname })),
    }, null, 2));
    return;
  }
  if (cmd === 'search') {
    const kw = process.argv[3] || '';
    const providers = allSources.filter(s => s.actions.includes('search'));
    const out = [];
    for (const p of providers) {
      try {
        const res = await p.handler('search', p.id, { text: kw, keyword: kw, page: 1, limit: 30 });
        out.push({ id: p.id, fname: p.fname, result: res });
      } catch (e) {
        out.push({ id: p.id, fname: p.fname, error: String(e && e.message || e).slice(0, 200) });
      }
    }
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === 'url') {
    const info = JSON.parse(process.argv[3] || '{}');
    // 第 4 个参数支持逗号分隔的音质档，如 master,hires,flac24bit,flac,320k,128k
    const qualities = String(process.argv[4] || 'flac24bit').split(',').map(s => s.trim()).filter(Boolean);
    // 第 5 个参数：用户勾选的音源文件名（逗号分隔，按勾选顺序优先）；未传则用默认优先音源
    const picked = String(process.argv[5] || '').split(',').map(s => s.trim()).filter(Boolean);
    const allUrlSources = allSources.filter(s => s.actions.includes('musicUrl'));
    const pickByName = names => {
      const tmp = [];
      names.forEach((w, wi) => {
        allSources.forEach((s, si) => {
          if (s.actions.includes('musicUrl') && sameSourceName(s.fname, w)) tmp.push({ s, wi, si });
        });
      });
      tmp.sort((a, b) => a.wi - b.wi || a.si - b.si);
      return tmp.map(x => x.s);
    };
    const pickedProviders = pickByName(picked);
    const priorityStrict = pickByName(PRIORITY_URL);
    const priorityLow = pickByName(PRIORITY_LOW);
    if (!allUrlSources.length) { console.log('[]'); return; }

    function providersFor(quality) {
      if (!isStrictQuality(quality)) {
        // 低码率档：优先真实低码率音源（裤佬 → 11.11 → 椰子），再补用户勾选的其他非故障音源
        const out = [], seen = new Set();
        const add = s => { if (s && !LOW_TRAP_SOURCES.has(s.fname) && !seen.has(s)) { seen.add(s); out.push(s); } };
        priorityLow.forEach(add);
        pickedProviders.forEach(add);
        if (!out.length) allUrlSources.forEach(add);
        return out;
      }
      // 无损/高码率档：按用户勾选顺序，未勾选时用默认优先音源（栖弦最快）
      let arr = pickedProviders.length ? pickedProviders.slice() : priorityStrict.slice();
      if (!arr.length) arr = allUrlSources.slice();
      return arr;
    }

    const out = [];
    async function tryOne(p, quality, infoObj) {
      try {
        const url = await Promise.race([
          p.handler('musicUrl', p.id, { musicInfo: infoObj, type: quality }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 12000)),
        ]);
        if (url && urlIdentityMismatch(url, infoObj)) {
          out.push({ id: p.id, fname: p.fname, quality, ok: false, error: '直链与歌曲不匹配，已丢弃' });
          return '';
        }
        const rec = { id: p.id, fname: p.fname, quality, ok: !!url, url: typeof url === 'string' ? url : '' };
        out.push(rec);
        return rec.ok ? rec.url : '';
      } catch (e) {
        out.push({ id: p.id, fname: p.fname, quality, ok: false, error: String(e && e.message || e).slice(0, 200) });
        return '';
      }
    }

    for (const quality of qualities) {
      for (const p of providersFor(quality)) {
        const got = await tryOne(p, quality, info);
        if (got) { console.log(JSON.stringify(out, null, 2)); return; }
      }
    }
    // 只选了低码率档（320k/192k/128k）且真实低码率音源全都失败：退回用无损音源取 FLAC，
    // 宁可音质高一点、慢一点，也不能播放串歌或直接报失败
    if (qualities.length && !qualities.some(isStrictQuality)) {
      const fallback = priorityStrict.length ? priorityStrict : pickedProviders;
      for (const p of fallback) {
        const got = await tryOne(p, 'flac', info);
        if (got) { console.log(JSON.stringify(out, null, 2)); return; }
      }
    }
    console.log(JSON.stringify(out, null, 2));
    return;
  }
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });

// app.js — 大杂烩 · 离线音乐（纯前端 PWA）
// 导入手机本地歌曲 → 解析元数据 → IndexedDB 存储 → 离线播放、歌词、歌单、均衡器

import { parseAudioFile, parseLrc, isAudioFile, isLrcFile, baseName } from './audio-meta.js';
import { listZipEntries, zipEntryBlob } from './zip.js';
import { toSimplified } from './t2s.js';
import {
  openDB, dbGet, dbPut, dbDel, dbGetAll, dbClear, dbBulkPut, dbBulkDel, kvGet, kvSet,
} from './db.js';

// ------------------------------------------------------------------ 工具
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function fmtTime(sec) {
  let s = Number(sec);
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return m + ':' + String(r).padStart(2, '0');
}

function fmtSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2) + ' ' + u[i];
}

let toastTimer = 0;
function toast(msg, ms = 2200) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

function readStored() {
  try { return JSON.parse(localStorage.getItem('dhhp_state_v1') || '{}') || {}; } catch (e) { return {}; }
}

// ------------------------------------------------------------------ 喜欢（我喜欢的音乐）
function readLiked() {
  try {
    const arr = JSON.parse(localStorage.getItem('dhhp_liked_v1') || '[]');
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string') : [];
  } catch (e) { return []; }
}

function saveLiked() {
  try { localStorage.setItem('dhhp_liked_v1', JSON.stringify(Array.from(state.liked))); } catch (e) { /* ignore */ }
}

function updateLikeUI() {
  const on = !!(state.current && state.liked.has(state.current.id));
  const b = $('#mini-like');
  if (!b) return;
  b.classList.toggle('on', on);
  b.setAttribute('aria-label', on ? '取消喜欢' : '喜欢');
  b.title = on ? '取消喜欢' : '喜欢';
}

function toggleLike(id, force) {
  if (!id || !state.byId.has(id)) return;
  const on = force === undefined ? !state.liked.has(id) : !!force;
  if (on) state.liked.add(id); else state.liked.delete(id);
  saveLiked();
  updateLikeUI();
  toast(on ? '已添加到「我喜欢的音乐」' : '已取消喜欢');
  renderPlaylists();
}

function likedSongs() {
  const out = [];
  state.liked.forEach((id) => { const s = state.byId.get(id); if (s) out.push(s); });
  return out;
}

// ------------------------------------------------------------------ 状态
const state = {
  songs: [],
  byId: new Map(),
  playlists: [],
  libQuery: '',
  libSort: 'added',
  libLimit: 120,
  libList: [],
  searchQuery: '',
  searchList: [],
  queue: [],
  queuePos: -1,
  shuffleHistory: [],
  mode: 'order',            // order | one | shuffle
  current: null,            // 当前曲目（可能未加载）
  loadedId: null,           // 已装入 audio 的歌曲 id
  npView: 'art',            // art | lyrics
  lyrics: null,
  lyricIdx: -1,
  userScrollUntil: 0,
  seekLock: 0,
  importing: false,
  importCancel: false,
  installEvt: null,
  swReg: null,
  audioUnlocked: false,
  eq: { enabled: false, preset: 'flat', gains: [0, 0, 0] },
  coverCache: new Map(),
  coverPending: new Map(),
  pinyin: null,
  liked: new Set(),          // 我喜欢的音乐（歌曲 id）
  selectMode: false,         // 曲库多选模式
  selected: new Set(),       // 多选模式下已勾选的歌曲 id
  coverAuto: true,           // 联网（非流量）时自动抓取缺失封面
  coverBusy: false,          // 正在抓取封面
  coverCancel: false,        // 用户点了停止
  coverFailed: new Set(),    // 已尝试但没找到封面的歌曲 id（避免每次启动重复请求）
  coverAutoDone: false,      // 本次打开是否已触发过自动抓取
  floatOn: false,            // 显示悬浮歌词
  floatLocked: false,        // 锁定悬浮歌词位置（禁止拖动）
  floatWake: false,          // 开屏显示歌词（屏幕常亮 + 锁屏/通知栏歌词）
  floatPos: null,            // 悬浮歌词位置 {x,y}（视口像素）
  floatStyle: { size: 100, alpha: 78, played: '#ffffff', next: '#e8ecfa' }, // 悬浮歌词样式
  wakeLock: null,            // Screen Wake Lock 句柄
  insertedQueue: [],         // 插播队列（下一首播放，FIFO，id 列表；不动主队列）
  lyricOffset: 0,            // 歌词时间偏移（秒，正数=歌词延后）
};

/* 悬浮歌词配色预设（对齐电脑端桌面歌词风格） */
const DEFAULT_FLOAT_STYLE = { size: 100, alpha: 78, played: '#ffffff', next: '#e8ecfa' };
const FLOAT_PRESETS = [
  { id: 'classic', label: '经典白', played: '#ffffff', next: '#e8ecfa' },
  { id: 'amber',   label: '暖金',   played: '#ffe6a8', next: '#c9b48a' },
  { id: 'sakura',  label: '樱粉',   played: '#ffd0e4', next: '#d9a8c2' },
  { id: 'ocean',   label: '星蓝',   played: '#bfe4ff', next: '#9ab8d4' },
  { id: 'forest',  label: '森绿',   played: '#b9f5cf', next: '#96c9ab' },
  { id: 'neon',    label: '荧光',   played: '#7dffb3', next: '#5cb8a0' },
];

/* 多选勾选图标 */
const CHECK_ICON = '<svg viewBox="0 0 20 20" width="12" height="12" aria-hidden="true"><path d="M4.6 10.4l3.5 3.5 7.3-7.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/* 跨应用悬浮歌词（画中画）：把歌词画到 canvas → captureStream → video → 系统悬浮窗
   两种方式：
   - pip：video.requestPictureInPicture()（桌面 Chrome/Edge、安卓浏览器标签页）
   - fs ：进入全屏歌词视频，按 Home / 切换应用时由系统自动缩成画中画小窗
          （安卓「添加到桌面」的独立应用 / WebAPK 会拦截网页画中画接口，只能用这种方式） */
const PIP = {
  active: false, mode: '', video: null, canvas: null, ctx: null, stream: null,
  ticker: 0, lastKey: '', inPip: false, onFsChange: null, fsBtn: null, nativeFs: false,
  fsWrap: null, pendingFsCleanup: false, lastHintAt: 0,
};
let pipFsTimer = 0;

/* 手机返回键：页面内层级栈（主页 → 播放页 / 弹窗 / 其他标签页 / 多选）
   历史里始终保留一条哨兵记录：有层级时返回键逐层关闭，回到主页后再按返回也不退出（拦截并保留后台播放） */
const navLayers = [];

// ------------------------------------------------------------------ 拼音搜索
async function loadPinyin() {
  try {
    const r = await fetch('pinyin_map.json');
    if (r.ok) state.pinyin = await r.json();
  } catch (e) { /* 没有拼音表也能用普通搜索 */ }
}

function buildSearchText(song) {
  const raw = [song.title, song.artist, song.album].filter(Boolean).join(' ').toLowerCase();
  if (!state.pinyin) return raw;
  let initial = '', full = '';
  for (const ch of raw) {
    if (ch >= '\u4e00' && ch <= '\u9fff') {
      const arr = state.pinyin[ch];
      if (arr && arr.length) { initial += arr[0][0]; full += arr[0]; }
    } else if (/[a-z0-9]/.test(ch)) {
      initial += ch; full += ch;
    }
  }
  return raw + ' ' + initial + ' ' + full;
}

function filterSongs(songs, query, sort) {
  const q = String(query || '').trim().toLowerCase();
  const parts = q ? q.split(/\s+/).filter(Boolean) : [];
  let list = parts.length
    ? songs.filter((s) => {
        const hay = s._s || (s._s = buildSearchText(s));
        return parts.every((p) => hay.includes(p));
      })
    : songs.slice();
  if (sort === 'title') list.sort((a, b) => a.title.localeCompare(b.title, 'zh'));
  else if (sort === 'artist') list.sort((a, b) => (a.artist || '').localeCompare(b.artist || '', 'zh') || a.title.localeCompare(b.title, 'zh'));
  else if (sort === 'album') list.sort((a, b) => (a.album || '').localeCompare(b.album || '', 'zh') || a.title.localeCompare(b.title, 'zh'));
  else if (sort === 'duration') list.sort((a, b) => (b.duration || 0) - (a.duration || 0));
  else list.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0) || a.title.localeCompare(b.title, 'zh'));
  return list;
}

// ------------------------------------------------------------------ 封面缓存
async function coverUrl(id) {
  if (state.coverCache.has(id)) return state.coverCache.get(id);
  if (state.coverPending.has(id)) return state.coverPending.get(id);
  const p = (async () => {
    try {
      const rec = await dbGet('covers', id);
      if (!rec || !rec.blob) return '';
      const url = URL.createObjectURL(rec.blob);
      state.coverCache.set(id, url);
      if (state.coverCache.size > 160) {
        const first = state.coverCache.keys().next().value;
        if (first !== id) {
          try { URL.revokeObjectURL(state.coverCache.get(first)); } catch (e) { /* ignore */ }
          state.coverCache.delete(first);
        }
      }
      return url;
    } catch (e) { return ''; }
  })().finally(() => state.coverPending.delete(id));
  state.coverPending.set(id, p);
  return p;
}

// 封面懒加载：列表里只有滚动到附近的行才去 IndexedDB 取封面并创建图片，
// 避免一次渲染上百行时同时解码上百张图导致手机卡顿/卡死。
let coverObserver = null;

function ensureCoverObserver() {
  if (coverObserver) return coverObserver;
  if (typeof IntersectionObserver !== 'function') return null;
  coverObserver = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      const el = en.target;
      coverObserver.unobserve(el);
      if (el.isConnected) loadCoverInto(el);
    }
  }, { rootMargin: '260px 0px' });
  return coverObserver;
}

function loadCoverInto(el) {
  if (!el || el.dataset.done === '1') return;
  const id = el.dataset.cid;
  const song = state.byId.get(id);
  if (!song || !song.hasCover) { el.dataset.done = '1'; return; }
  el.dataset.done = '1';
  coverUrl(id).then((url) => {
    if (!url || !el.isConnected) return;
    el.innerHTML = '<img alt="" loading="lazy" decoding="async" src="' + url + '">';
  });
}

function applyCovers(root) {
  const els = root.querySelectorAll('.s-cover[data-cid]');
  if (!els.length) return;
  const io = ensureCoverObserver();
  els.forEach((el) => {
    if (el.dataset.done === '1') return;
    if (io) { try { io.observe(el); } catch (e) { loadCoverInto(el); } }
    else loadCoverInto(el);
  });
}

function unwatchCovers(root) {
  if (!root) return;
  if (coverObserver) {
    root.querySelectorAll('.s-cover[data-cid]').forEach((el) => {
      try { coverObserver.unobserve(el); } catch (e) { /* ignore */ }
    });
  }
}

/* 封面更新后，只刷新当前 DOM 里这首歌的封面元素（避免整页重绘） */
function refreshCoverEls(id) {
  const song = state.byId.get(id);
  if (!song || !song.hasCover) return;
  Array.from(document.querySelectorAll('.s-cover')).forEach((el) => {
    if (el.dataset.cid !== id) return;
    el.dataset.done = '';
    loadCoverInto(el);
  });
}

// ------------------------------------------------------------------ 联网抓取缺失封面
// 修正（v1.7.0）：
// 1) 旧版只查默认（美国区）iTunes，中文歌经常搜不到 → 中文歌优先查香港/台湾区，英文歌优先默认区；
// 2) 旧版按字符重叠打分、阈值 45 太松，会配错歌手 → 标题去括号后严格比对，歌手对不上直接拒绝；
// 3) 返回结果里的 Live / 伴奏 / 钢琴版会降权；时长 / 专辑接近才加分，低分宁可不抓也不乱配。
// 封面仍存进 IndexedDB，之后离线可读。

const COVER_FAILED_KEY = 'cover_failed_v2';
const ITUNES_CJK_STORES = ['HK', 'TW', ''];
const ITUNES_LATIN_STORES = ['', 'HK', 'TW'];
const COVER_VERSION_RE = /(live|现场|現場|演唱会|演唱會|伴奏|纯音乐|純音樂|instrumental|karaoke|卡拉ok|remix|dj版|钢琴版|鋼琴版|piano|翻唱|cover|片段|铃声|鈴聲|加速版|减速版|0\.8x|1\.2x)/i;

function netInfo() {
  const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  const online = navigator.onLine !== false;
  const type = (c && c.type) || '';
  const effective = (c && c.effectiveType) || '';
  const saveData = !!(c && c.saveData);
  const cellular = type === 'cellular' || (!type && /^(2g|3g|4g)$/.test(effective));
  const wifi = type === 'wifi' || type === 'ethernet';
  return { online, type, cellular, wifi, saveData };
}

function coverNorm(s) {
  return toSimplified(String(s || '')).toLowerCase()
    .replace(/[\s\-_/\\.,，。、;；:：!！?？'"`~()（）\[\]【】{}<>|·•]+/g, '');
}

function coverPinyin(s) {
  if (!state.pinyin) return '';
  let full = '', init = '';
  for (const ch of toSimplified(String(s || ''))) {
    if (ch >= '\u4e00' && ch <= '\u9fff') {
      const arr = state.pinyin[ch];
      if (arr && arr.length) { full += arr[0]; init += arr[0][0]; }
    }
  }
  return full + ' ' + init;
}

function coverTitleBase(s) {
  return coverNorm(String(s || '').replace(/[\(\[（【][^\)\]）】]*[\)\]）】]/g, ' '));
}

function coverArtistTokens(s) {
  return String(s || '').toLowerCase()
    .replace(/[\(\[（【][^\)\]）】]*[\)\]）】]/g, ' ')
    .split(/\s*(?:,|，|、|&|\/|;|；|\+|与|和|\bfeat\.?\b|\bft\.?\b|\bvs\.?\b)\s*/i)
    .map((x) => coverNorm(x)).filter(Boolean);
}

function coverIsLatinOnly(s) {
  return !!s && !/[\u4e00-\u9fff]/.test(s) && /[a-z]/i.test(s);
}

/* 歌手匹配：strong=明确同一人；weak=无法判断（如英文艺名 vs 中文艺名/原数据没写歌手）；none=不是同一人 */
function artistCompat(songArtist, resArtist) {
  const sa0 = String(songArtist || '').trim();
  const ra0 = String(resArtist || '').trim();
  if (!sa0) return 'weak';
  if (!ra0) return 'none';
  const sa = coverNorm(sa0), ra = coverNorm(ra0);
  if (!sa || !ra) return 'none';
  if (ra === sa || ra.includes(sa) || sa.includes(ra)) return 'strong';
  const pa = (coverPinyin(sa0).split(' ')[0] || '');
  const pb = (coverPinyin(ra0).split(' ')[0] || '');
  if (pa && pb && (pa === pb || pb.includes(pa) || pa.includes(pb))) return 'strong';
  const ta = coverArtistTokens(sa0), tb = coverArtistTokens(ra0);
  if (ta.some((x) => x && tb.some((y) => y === x || y.includes(x) || x.includes(y)))) return 'strong';
  if ((coverIsLatinOnly(sa0) && /[\u4e00-\u9fff]/.test(ra0)) || (/[\u4e00-\u9fff]/.test(sa0) && coverIsLatinOnly(ra0))) return 'weak';
  return 'none';
}

/* 标题相似度（0~100）：去掉括号里的 (Live)/(伴奏) 等后缀后严格比对，绝不让不相干的歌蹭分 */
function coverTitleScore(songTitle, resTitle) {
  const a = coverTitleBase(songTitle) || coverNorm(songTitle);
  const b = coverTitleBase(resTitle) || coverNorm(resTitle);
  if (!a || !b) return 0;
  if (a === b) return 100;
  if (a.length >= 2 && b.length >= 2 && (b.includes(a) || a.includes(b))) return 80;
  const pa = (coverPinyin(songTitle).split(' ')[0] || '');
  const pb = (coverPinyin(resTitle).split(' ')[0] || '');
  if (pa && pb && pa === pb) return 86;
  // 字符二元组 Dice 相似度：只接受高度相似的（如个别错别字/多字少字），避免乱配
  const grams = (s) => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const ma = grams(a), mb = grams(b);
  if (!ma.size || !mb.size) return 0;
  let inter = 0;
  ma.forEach((n, g) => { if (mb.has(g)) inter += Math.min(n, mb.get(g)); });
  const dice = (2 * inter) / ((a.length - 1) + (b.length - 1));
  if (dice >= 0.78) return Math.round(dice * 95);
  return 0;
}

/* 评估一条 iTunes 结果是否适合做这首歌的封面，返回 { ok, score } */
function coverMatchInfo(song, r) {
  if (!r || !r.trackName) return { ok: false, score: 0 };
  const resTitle = String(r.trackName || '');
  // 伴奏/纯音乐/卡拉OK 结果不要（除非原歌本身就是）
  if (/(伴奏|纯音乐|純音樂|instrumental|karaoke|卡拉\s*ok)/i.test(resTitle) && !/(伴奏|纯音乐|純音樂|instrumental|karaoke)/i.test(song.title || '')) {
    return { ok: false, score: 0 };
  }
  const ts = coverTitleScore(song.title, resTitle);
  if (ts < 80) return { ok: false, score: 0 };
  const ac = artistCompat(song.artist, r.artistName);
  if (ac === 'none') return { ok: false, score: 0 };
  const resDur = (Number(r.trackTimeMillis) || 0) / 1000;
  const songDur = Number(song.duration) || 0;
  const diff = (songDur && resDur) ? Math.abs(resDur - songDur) : -1;
  // 歌手不明确时（拉丁 vs 中文艺名 / 原数据缺歌手），必须标题几乎完全一致且时长吻合才接受
  if (ac === 'weak') {
    if (ts < 95) return { ok: false, score: 0 };
    if (!(diff >= 0 && diff <= 6) && !(!songDur && ts >= 100)) return { ok: false, score: 0 };
  }
  let sc = ts;
  sc += ac === 'strong' ? 40 : 8;
  const na = coverNorm(song.artist), ra = coverNorm(r.artistName);
  if (na && ra && (na === ra || na.includes(ra) || ra.includes(na))) sc += 5;
  const nalb = coverNorm(song.album), ralb = coverNorm(r.collectionName);
  if (nalb && ralb && (nalb === ralb || ralb.includes(nalb) || nalb.includes(ralb))) sc += 8;
  if (diff >= 0) {
    if (diff <= 2) sc += 22; else if (diff <= 5) sc += 14; else if (diff <= 10) sc += 6; else if (diff > 25) sc -= 18;
  }
  const songVer = COVER_VERSION_RE.test(String(song.title || ''));
  const resVer = COVER_VERSION_RE.test(resTitle);
  if (!songVer && resVer) sc -= 16;
  else if (songVer && !resVer) sc -= 10;
  if (sc < 95) return { ok: false, score: sc };
  return { ok: true, score: sc };
}

function fetchWithTimeout(url, ms, opts) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  const o = Object.assign({ cache: 'no-store' }, opts || {});
  o.signal = ctrl.signal;
  return fetch(url, o).finally(() => clearTimeout(t));
}

function pickCoverCandidate(song, results) {
  let best = null, bestInfo = null;
  for (const r of results || []) {
    if (!r || !r.artworkUrl100) continue;
    const info = coverMatchInfo(song, r);
    if (!info.ok) continue;
    if (!best || info.score > bestInfo.score) { best = r; bestInfo = info; }
  }
  return best ? { r: best, score: bestInfo.score } : null;
}

function pickPrimaryArtist(artist) {
  const s = String(artist || '').trim();
  if (!s) return '';
  const first = s.split(/\s*(?:,|，|、|&|\/|;|；|\+|\bfeat\.?\b|\bft\.?|\bvs\.?\b)\s*/i).map((x) => x.trim()).filter(Boolean)[0] || s;
  return first !== s ? first : '';
}

async function itunesSearch(term, store, limit) {
  const api = 'https://itunes.apple.com/search?term=' + encodeURIComponent(term) +
    '&media=music&entity=song&limit=' + (limit || 8) + (store ? '&country=' + store : '');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchWithTimeout(api, 8000);
      if (res.status === 403 || res.status === 429 || res.status >= 500) {
        if (attempt === 0) { await new Promise((r) => setTimeout(r, 1500)); continue; }
        return [];
      }
      if (!res.ok) return [];
      const j = await res.json();
      return (j && Array.isArray(j.results)) ? j.results : [];
    } catch (e) {
      if (attempt === 0) { await new Promise((r) => setTimeout(r, 600)); continue; }
      return [];
    }
  }
  return [];
}

async function downloadArtwork(url) {
  try {
    const res = await fetchWithTimeout(url, 10000);
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob || blob.size < 800 || !/^image\//.test(blob.type || '')) return null;
    return blob;
  } catch (e) { return null; }
}

async function fetchCoverForSong(song) {
  const title = String(song.title || '').trim();
  if (!title) return null;
  const artist = String(song.artist || '').trim();
  const hasCJK = /[\u4e00-\u9fff]/.test(title + artist);
  const stores = hasCJK ? ITUNES_CJK_STORES : ITUNES_LATIN_STORES;
  const queries = [[title, artist].filter(Boolean).join(' ')];
  const primary = pickPrimaryArtist(artist);
  if (primary) queries.push(title + ' ' + primary);
  for (const q of queries) {
    for (const store of stores) {
      const results = await itunesSearch(q, store, 8);
      if (!results.length) continue; // 这个区域完全没结果才换下一个区域
      const hit = pickCoverCandidate(song, results);
      if (hit) {
        const art = String(hit.r.artworkUrl100).replace(/100x100bb\.(jpg|png)$/i, '600x600bb.$1');
        const blob = await downloadArtwork(art);
        if (blob) return blob;
      }
      break; // 该区域已有结果但没有合格匹配 → 不再重复查其它区域，换下一个搜索词
    }
  }
  return null;
}

async function saveCoverResult(song, blob) {
  await dbPut('covers', { id: song.id, blob: blob });
  song.hasCover = true;
  await dbPut('songs', song);
  state.coverFailed.delete(song.id);
  const cached = state.coverCache.get(song.id);
  if (cached) { try { URL.revokeObjectURL(cached); } catch (e) { /* ignore */ } state.coverCache.delete(song.id); }
  refreshCoverEls(song.id);
  if (state.current && state.current.id === song.id) updateNowPlayingUI(song);
}

/* 单首重新匹配封面（用于修正配错的封面或单独补抓） */
async function refetchCover(songId) {
  const song = state.byId.get(songId);
  if (!song) return;
  if (state.coverBusy) { toast('正在抓取封面，请稍候'); return; }
  const net = netInfo();
  if (!net.online) { toast('当前无网络，无法抓取封面'); return; }
  if (net.cellular || net.saveData) {
    confirmSheet('使用移动数据', '当前使用移动数据，重新匹配「' + (song.title || '') + '」的封面会消耗少量流量，是否继续？', '继续', () => refetchCoverGo(songId, true));
    return;
  }
  refetchCoverGo(songId, false);
}

async function refetchCoverGo(songId, confirmed) {
  if (!confirmed && (netInfo().cellular || netInfo().saveData)) return;
  const song = state.byId.get(songId);
  if (!song || state.coverBusy) return;
  state.coverBusy = true;
  state.coverTotal = 1;
  state.coverDone = 0;
  state.coverCancel = false;
  updateCoverUI();
  let blob = null;
  try { blob = await fetchCoverForSong(song); } catch (e) { blob = null; }
  if (blob) {
    await saveCoverResult(song, blob);
    state.coverDone = 1;
    toast('已更新「' + (song.title || '') + '」的封面', 2400);
  } else {
    if (song.hasCover) { await dbDel('covers', songId); song.hasCover = false; await dbPut('songs', song); refreshCoverEls(songId); if (state.current && state.current.id === songId) updateNowPlayingUI(song); }
    state.coverFailed.add(songId);
    try { await kvSet(COVER_FAILED_KEY, Array.from(state.coverFailed).slice(-3000)); } catch (e) { /* ignore */ }
    toast('没有找到匹配「' + (song.title || '') + '」的封面（已改用默认封面）', 3000);
  }
  state.coverBusy = false;
  updateCoverUI();
}

function coverTargets(retryFailed) {
  return state.songs.filter((s) => !s.hasCover && (retryFailed || !state.coverFailed.has(s.id)));
}

function updateCoverUI() {
  const net = netInfo();
  const label = !net.online ? '离线'
    : net.cellular ? '移动数据（自动抓取已暂停）'
    : net.saveData ? '省流量模式（自动抓取已暂停）'
    : net.wifi ? (net.type === 'wifi' ? 'Wi‑Fi' : '以太网') : '已联网';
  const netEl = $('#cover-net');
  if (netEl) netEl.textContent = label;
  const missingEl = $('#cover-missing');
  if (missingEl) missingEl.textContent = state.songs.filter((s) => !s.hasCover).length + ' 首';
  const autoEl = $('#cover-auto');
  if (autoEl) autoEl.checked = !!state.coverAuto;
  const prog = $('#cover-prog');
  if (prog) {
    prog.hidden = !state.coverBusy;
    if (state.coverBusy) $('#cover-prog-n').textContent = (state.coverDone || 0) + '/' + (state.coverTotal || 0);
    const stopBtn = $('#cover-stop');
    if (stopBtn) stopBtn.disabled = !state.coverBusy || state.coverCancel;
  }
  const fetchBtn = $('#cover-fetch');
  if (fetchBtn) fetchBtn.disabled = !net.online || state.coverBusy || !coverTargets(false).length;
  const retryBtn = $('#cover-retry');
  if (retryBtn) retryBtn.disabled = !net.online || state.coverBusy || !state.coverFailed.size;
}

async function runCoverFetch(retryFailed, manual, skipConfirm) {
  if (state.coverBusy) { toast('正在抓取封面，请稍候'); return; }
  const net = netInfo();
  if (!net.online) { toast('当前无网络，无法抓取封面'); return; }
  const targets = coverTargets(retryFailed);
  if (!targets.length) {
    toast(manual ? '没有需要抓取的封面了' : '');
    updateCoverUI();
    return;
  }
  if (manual && !skipConfirm && (net.cellular || net.saveData)) {
    const mb = Math.max(0.1, (targets.length * 0.03)).toFixed(1);
    confirmSheet('当前使用移动数据', '抓取 ' + targets.length + ' 首歌曲的封面大约消耗 ' + mb + ' MB 流量，是否继续？', '继续抓取',
      () => runCoverFetch(retryFailed, true, true));
    return;
  }
  state.coverBusy = true;
  state.coverCancel = false;
  state.coverTotal = targets.length;
  state.coverDone = 0;
  updateCoverUI();
  let found = 0, miss = 0, i = 0;
  async function worker() {
    while (i < targets.length && !state.coverCancel) {
      const song = targets[i++];
      try {
        const blob = await fetchCoverForSong(song);
        if (blob) { await saveCoverResult(song, blob); found++; }
        else { state.coverFailed.add(song.id); miss++; }
      } catch (e) { state.coverFailed.add(song.id); miss++; }
      state.coverDone++;
      updateCoverUI();
      if (!state.coverCancel) await new Promise((r) => setTimeout(r, 140));
    }
  }
  await Promise.all([worker(), worker()]);
  try { await kvSet(COVER_FAILED_KEY, Array.from(state.coverFailed).slice(-3000)); } catch (e) { /* ignore */ }
  state.coverBusy = false;
  updateCoverUI();
  if (state.current && state.current.hasCover) updateNowPlayingUI(state.current);
  const msg = (state.coverCancel ? '已停止抓取' : (manual ? '抓取完成' : '已自动抓取封面'))
    + '：抓到 ' + found + ' 首，未找到 ' + miss + ' 首';
  toast(msg, 3200);
}

function maybeAutoFetchCovers() {
  if (state.coverAutoDone || !state.coverAuto || state.coverBusy) return;
  const net = netInfo();
  if (!net.online) return; // 等 online 事件再触发
  if (net.cellular || net.saveData || !coverTargets(false).length) {
    updateCoverUI();
    return;
  }
  state.coverAutoDone = true;
  setTimeout(() => {
    if (state.coverAuto && !state.coverBusy && !netInfo().cellular) runCoverFetch(false, false);
  }, 1200);
}

// ------------------------------------------------------------------ 渲染：歌曲行
function songRowHtml(song, idx, opts = {}) {
  const sub = [song.artist || '未知歌手', song.album].filter(Boolean).join(' · ');
  const sel = !!opts.selectable;
  const on = sel && state.selected.has(song.id);
  return (
    '<div class="song-row' + (opts.playing ? ' playing' : '') + (on ? ' selected' : '') + '" data-id="' + esc(song.id) + '">' +
      (sel
        ? '<div class="s-check' + (on ? ' on' : '') + '">' + (on ? CHECK_ICON : '') + '</div>'
        : '<div class="s-idx">' + (idx + 1) + '</div>') +
      '<div class="s-cover" data-cid="' + esc(song.id) + '">♪</div>' +
      '<div class="s-main">' +
        '<div class="s-title">' + esc(song.title || song.fileName || '未命名') + '</div>' +
        '<div class="s-sub">' + esc(sub) + '</div>' +
      '</div>' +
      '<div class="s-dur">' + fmtTime(song.duration) + '</div>' +
      (sel ? ''
        : opts.remove
        ? '<button class="s-more s-remove" type="button" aria-label="移出歌单">✕</button>'
        : opts.noMore ? ''
        : '<button class="s-more" type="button" aria-label="更多">⋮</button>') +
    '</div>'
  );
}

// ------------------------------------------------------------------ 渲染：曲库
function renderLibrary() {
  const all = state.songs;
  const el = $('#song-list');
  if (!all.length) {
    unwatchCovers(el);
    el.innerHTML = '';
    $('#lib-meta').textContent = '';
    $('#lib-empty').hidden = false;
    if (state.selectMode) { state.selectMode = false; state.selected.clear(); }
    updateSelectUI();
    return;
  }
  $('#lib-empty').hidden = true;
  const list = filterSongs(all, state.libQuery, state.libSort);
  state.libList = list;
  const shown = list.slice(0, state.libLimit);
  const head = state.libQuery
    ? '找到 ' + list.length + ' 首'
    : '共 ' + all.length + ' 首';
  $('#lib-meta').textContent = head + (list.length > shown.length ? '（显示前 ' + shown.length + ' 首）' : '');
  el.classList.toggle('selecting', !!state.selectMode);
  unwatchCovers(el);
  el.innerHTML = shown.map((s, i) => songRowHtml(s, i, { selectable: state.selectMode })).join('') +
    (list.length > shown.length
      ? '<button class="btn-ghost small" id="lib-more" type="button" style="margin:12px auto 4px;display:block">显示更多（还剩 ' + (list.length - shown.length) + ' 首）</button>'
      : '');
  applyCovers(el);
  syncPlayingRows();
  updateSelectUI();
}

// ------------------------------------------------------------------ 曲库多选（批量加入歌单）
function updateSelectUI() {
  const bar = $('#select-bar');
  const tab = $('#tab-library');
  if (!bar || !tab) return;
  tab.classList.toggle('selecting', !!state.selectMode);
  bar.hidden = !state.selectMode;
  if (!state.selectMode) return;
  // 清理已不在曲库里的选中项
  Array.from(state.selected).forEach((id) => { if (!state.byId.has(id)) state.selected.delete(id); });
  const list = state.libList || [];
  const n = state.selected.size;
  const allOn = list.length > 0 && list.every((s) => state.selected.has(s.id));
  $('#sel-count').textContent = n;
  const allBtn = $('#sel-all');
  allBtn.textContent = allOn ? '取消全选' : '全选';
  allBtn.disabled = list.length === 0;
  const addBtn = $('#sel-add');
  addBtn.disabled = n === 0;
  addBtn.textContent = n ? '加入歌单（' + n + '）' : '加入歌单';
}

function enterSelectMode() {
  if (!state.songs.length) { toast('曲库还是空的，先导入歌曲吧'); return; }
  if (state.selectMode) return;
  state.selectMode = true;
  state.selected.clear();
  openLayer('select');
  renderLibrary();
  updateSelectUI();
  toast('多选模式：点歌曲勾选，可全选后批量加入歌单', 2600);
}

function exitSelectMode(silent, fromBack) {
  const had = state.selected.size;
  if (!state.selectMode && !had) return;
  state.selectMode = false;
  state.selected.clear();
  closeLayer('select', !!fromBack);
  renderLibrary();
  updateSelectUI();
  if (!silent && had > 0) toast('已取消多选，已选歌曲全部清空');
}

function toggleSelectSong(id) {
  if (!state.selectMode || !state.byId.has(id)) return;
  if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
  const row = Array.from($$('#song-list .song-row')).find((el) => el.dataset.id === id);
  if (row) {
    const on = state.selected.has(id);
    row.classList.toggle('selected', on);
    const c = row.querySelector('.s-check');
    if (c) { c.classList.toggle('on', on); c.innerHTML = on ? CHECK_ICON : ''; }
  }
  updateSelectUI();
}

function toggleSelectAll() {
  if (!state.selectMode) return;
  const list = state.libList || [];
  if (!list.length) return;
  const allOn = list.every((s) => state.selected.has(s.id));
  if (allOn) state.selected.clear();
  else list.forEach((s) => state.selected.add(s.id));
  renderLibrary();
  updateSelectUI();
}

// ------------------------------------------------------------------ 渲染：搜索
function renderSearch() {
  const q = (state.searchQuery || '').trim();
  const el = $('#search-results');
  if (!q) {
    state.searchList = [];
    el.innerHTML = '';
    $('#search-tip').textContent = '在本地曲库中搜索，点击结果即可播放。';
    return;
  }
  const list = filterSongs(state.songs, q, 'added');
  state.searchList = list;
  const shown = list.slice(0, 100);
  $('#search-tip').textContent = list.length
    ? (list.length > shown.length ? '找到 ' + list.length + ' 首（先显示前 ' + shown.length + ' 首）' : '本地曲库找到 ' + list.length + ' 首')
    : (state.songs.length ? '本地曲库没有找到相关歌曲' : '曲库还是空的，先到「曲库」导入歌曲吧');
  unwatchCovers(el);
  el.innerHTML = shown.map((s, i) => songRowHtml(s, i)).join('');
  applyCovers(el);
  syncPlayingRows();
}

// ------------------------------------------------------------------ 渲染：歌单
function renderPlaylists() {
  const el = $('#pl-list');
  $('#pl-count').textContent = state.playlists.length;
  $('#pl-empty').hidden = state.playlists.length > 0;
  let likedCount = 0;
  state.liked.forEach((id) => { if (state.byId.has(id)) likedCount++; });
  const likedCard =
    '<div class="pl-item pl-liked-item" data-liked="1">' +
      '<div class="pl-ico liked">♥</div>' +
      '<div class="pl-info">' +
        '<div class="pl-name">我喜欢的音乐</div>' +
        '<div class="pl-sub">' + likedCount + ' 首歌</div>' +
      '</div>' +
      '<span class="pl-arrow">›</span>' +
    '</div>';
  el.innerHTML = likedCard + state.playlists.map((p) => (
    '<div class="pl-item" data-id="' + esc(p.id) + '">' +
      '<div class="pl-ico">🎵</div>' +
      '<div class="pl-info">' +
        '<div class="pl-name">' + esc(p.name) + '</div>' +
        '<div class="pl-sub">' + (p.songIds || []).length + ' 首歌</div>' +
      '</div>' +
      '<span class="pl-arrow">›</span>' +
    '</div>'
  )).join('');
}

// ------------------------------------------------------------------ 渲染：设置统计
async function refreshStats() {
  $('#set-count').textContent = state.songs.length + ' 首';
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      $('#set-usage').textContent = fmtSize(est.usage || 0);
      $('#set-quota').textContent = est.quota ? fmtSize(est.quota) : '—';
    }
  } catch (e) { /* ignore */ }
}

function refreshAll() {
  renderLibrary();
  renderPlaylists();
  renderSearch();
  refreshStats();
  syncPlayingRows();
}

function syncPlayingRows() {
  const cur = state.current ? state.current.id : null;
  $$('.song-row').forEach((el) => el.classList.toggle('playing', !!cur && el.dataset.id === cur));
}

// ------------------------------------------------------------------ 返回键层级（History API）
function isGuardState() { return !!(history.state && history.state.dhhpGuard); }
function armHistoryGuard() {
  try { if (!isGuardState()) history.pushState({ dhhpGuard: true }, ''); } catch (e) { /* ignore */ }
}
function openLayer(kind) {
  if (navLayers.includes(kind)) return;
  navLayers.push(kind);
  armHistoryGuard();
}
function removeLayer(kind) {
  const i = navLayers.lastIndexOf(kind);
  if (i >= 0) navLayers.splice(i, 1);
}
function closeLayer(kind) {
  // 从界面关闭层级：主页哨兵常驻，不再需要 history.back() 清理
  removeLayer(kind);
}
let homeBackToastAt = 0;
function handlePopState() {
  // 先把哨兵补回（同步 pushState，返回键永远停留在本页，不会退出/关闭应用）
  armHistoryGuard();
  // 正在显示全屏歌词（备用方式）时，返回键先退出歌词
  if (PIP.active && PIP.mode === 'fs') { pipClose(true); return; }
  if (!navLayers.length) {
    // 已在主页：拦截返回键，不退出应用，音乐继续播放（真正切后台由系统 Home 键/手势完成）
    const now = Date.now();
    if (now - homeBackToastAt > 3000) {
      homeBackToastAt = now;
      toast('返回键已拦截：应用不退出、音乐继续播放（按 Home 键可切到后台）', 2600);
    }
    return;
  }
  const kind = navLayers[navLayers.length - 1];
  removeLayer(kind);
  try {
    if (kind === 'np') closeNP(true);
    else if (kind === 'sheet') closeSheet(true);
    else if (kind === 'tab') activateTab('library', { fromBack: true });
    else if (kind === 'select') exitSelectMode(true, true);
  } catch (e) { /* ignore */ }
}

// ------------------------------------------------------------------ 顶部标签 / 滚动悬浮按钮（返回顶部、定位当前播放）
function activateTab(name, opts = {}) {
  if (name !== 'library' && state.selectMode) exitSelectMode(true, !!opts.fromBack);
  $$('.tab').forEach((el) => el.classList.toggle('active', el.id === 'tab-' + name));
  $$('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $('#view').scrollTop = 0;
  // 其它标签页算一层：返回键先回主页（曲库）
  const hasTabLayer = navLayers.includes('tab');
  if (name === 'library') {
    if (hasTabLayer) { closeLayer('tab', !!opts.fromBack); if (opts.fromBack) removeLayer('tab'); }
  } else if (!hasTabLayer) {
    openLayer('tab');
  }
  if (name === 'settings') { refreshStats(); updateCoverUI(); updatePipHint(); }
  if (name === 'playlists') renderPlaylists();
  if (name === 'search') setTimeout(() => { try { $('#global-search').focus(); } catch (e) { /* ignore */ } }, 80);
  updateFabs();
}

function updateFabs() {
  const col = $('#fab-col');
  if (!col) return;
  const view = $('#view');
  const npOpen = !$('#np').hidden;
  col.classList.toggle('show', !npOpen && view.scrollTop > 140);
  const fc = $('#fab-cur');
  if (fc) fc.classList.toggle('no-cur', !state.current);
}

function scrollToTop() {
  const view = $('#view');
  try { view.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { view.scrollTop = 0; }
  updateFabs();
}

function jumpToCurrent() {
  const cur = state.current;
  if (!cur) { toast('还没有正在播放的歌曲'); return; }
  if (!$('#tab-library').classList.contains('active')) activateTab('library');
  let list = filterSongs(state.songs, state.libQuery, state.libSort);
  let idx = list.findIndex((s) => s.id === cur.id);
  if (idx < 0 && state.libQuery) {
    // 当前曲目被曲库搜索挡住了：清空搜索后再定位
    state.libQuery = '';
    const inp = $('#lib-search');
    if (inp) inp.value = '';
    renderLibrary();
    list = state.libList;
    idx = list.findIndex((s) => s.id === cur.id);
  }
  if (idx < 0) { toast('当前歌曲不在曲库列表中'); return; }
  if (idx >= state.libLimit) {
    state.libLimit = idx + 40;
    renderLibrary();
  }
  const row = Array.from($$('#song-list .song-row')).find((el) => el.dataset.id === cur.id);
  if (!row) { toast('当前歌曲不在曲库列表中'); return; }
  // 列表行用了 content-visibility:auto：定位时临时全部布局，并按数值滚动（scrollIntoView 在动态高度列表里会滚过头）
  const view = $('#view');
  const listEl = $('#song-list');
  listEl.classList.add('locating');
  const vr = view.getBoundingClientRect();
  const rr = row.getBoundingClientRect();
  const rowTop = view.scrollTop + (rr.top - vr.top);
  let want = rowTop - (view.clientHeight - rr.height) / 2;
  const maxTop = Math.max(0, view.scrollHeight - view.clientHeight);
  want = Math.max(0, Math.min(want, maxTop));
  try { view.scrollTo({ top: want, behavior: 'smooth' }); }
  catch (e) { view.scrollTop = want; }
  row.classList.remove('locate-flash');
  void row.offsetWidth;
  row.classList.add('locate-flash');
  setTimeout(() => { listEl.classList.remove('locating'); }, 1800);
  setTimeout(() => {
    const r = Array.from($$('#song-list .song-row')).find((el) => el.dataset.id === cur.id);
    if (r) r.classList.remove('locate-flash');
  }, 2400);
}

// ------------------------------------------------------------------ 数据库加载
async function reloadSongs() {
  const list = await dbGetAll('songs');
  list.forEach((s) => { s._s = buildSearchText(s); });
  state.songs = list;
  state.byId = new Map(list.map((s) => [s.id, s]));
}

async function reloadPlaylists() {
  state.playlists = await dbGetAll('playlists');
  state.playlists.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

// ------------------------------------------------------------------ 播放器
const audio = $('#audio');
const objUrls = { audio: null };
let playToken = 0;

function saveSettings() {
  try {
    const playing = !!state.loadedId && state.current && state.loadedId === state.current.id && !audio.paused && !audio.ended;
    localStorage.setItem('dhhp_state_v1', JSON.stringify({
      mode: state.mode,
      npView: state.npView,
      eq: state.eq,
      coverAuto: state.coverAuto,
      floatOn: state.floatOn,
      floatLocked: state.floatLocked,
      floatWake: state.floatWake,
      floatPos: state.floatPos,
      floatStyle: state.floatStyle,
      lastSongId: state.current ? state.current.id : null,
      queue: state.queue,
      queuePos: state.queuePos,
      insertedQueue: state.insertedQueue,
      // 断点续播：被系统/误操作关掉应用后，重开能回到同一首歌的同一进度
      lastPos: playing || (state.loadedId && state.current && state.loadedId === state.current.id) ? (audio.currentTime || 0) : 0,
      lastPlaying: playing,
    }));
  } catch (e) { /* ignore */ }
}

function setMiniVisible(v) {
  $('#mini').hidden = !v;
  $('#app').classList.toggle('has-mini', !!v);
  updateFabs();
}

function updatePlayIcons() {
  const playing = !!state.loadedId && !audio.paused && !audio.ended;
  const d = playing ? 'M7 5h4v14H7zm6 0h4v14h-4z' : 'M8 5v14l11-7z';
  $('#np-play-ico').setAttribute('d', d);
  $('#mini-play-ico').setAttribute('d', d);
  const np = $('#np');
  np.classList.toggle('spinning', playing);
  np.classList.toggle('paused', !playing);
  const fc = $('#fab-cur');
  if (fc) fc.classList.toggle('playing', playing);
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'; } catch (e) { /* ignore */ }
  }
}

async function updateNowPlayingUI(song) {
  if (!song) return;
  $('#np-song').textContent = song.title || '未知歌曲';
  $('#np-artist').textContent = [song.artist || '未知歌手', song.album].filter(Boolean).join(' · ');
  $('#mini-title').textContent = song.title || '未知歌曲';
  $('#mini-artist').textContent = [song.artist || '未知歌手', song.album].filter(Boolean).join(' · ');
  setMiniVisible(true);
  updateLikeUI();

  let url = '';
  if (song.hasCover) { url = await coverUrl(song.id); }

  const miniCov = $('#mini-cover');
  const npCov = $('#np-cover');
  const npPh = $('#np-cover-ph');
  if (url) {
    miniCov.innerHTML = '<img alt="" src="' + url + '">';
    npCov.src = url;
    npCov.hidden = false;
    npPh.hidden = true;
  } else {
    miniCov.innerHTML = '<span>♪</span>';
    npCov.hidden = true;
    npCov.removeAttribute('src');
    npPh.hidden = false;
  }

  refreshMediaMeta();
  updateFloatUI();
  syncPlayingRows();
}

function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;
  try {
    const ms = navigator.mediaSession;
    ms.setActionHandler('play', () => { audio.play().catch(() => {}); });
    ms.setActionHandler('pause', () => { audio.pause(); });
    ms.setActionHandler('previoustrack', () => prevTrack());
    ms.setActionHandler('nexttrack', () => nextTrack(true));
    ms.setActionHandler('seekto', (d) => { if (d && typeof d.seekTime === 'number') audio.currentTime = d.seekTime; });
    ms.setActionHandler('seekbackward', () => { audio.currentTime = Math.max(0, audio.currentTime - 10); });
    ms.setActionHandler('seekforward', () => {
      const dur = isFinite(audio.duration) ? audio.duration : 0;
      audio.currentTime = Math.min(dur || (audio.currentTime + 10), audio.currentTime + 10);
    });
  } catch (e) { /* ignore */ }
}

async function getLyrics(id) {
  try { return await dbGet('lyrics', id); } catch (e) { return null; }
}

// 歌词时间偏移（每首歌单独保存，正数=歌词延后出现，用来修正「歌词比音乐快/慢」）
const LYRIC_OFFSET_KEY = 'dhhp_lyric_off_v1';

function readLyricOffsets() {
  try {
    const o = JSON.parse(localStorage.getItem(LYRIC_OFFSET_KEY) || '{}');
    return o && typeof o === 'object' ? o : {};
  } catch (e) { return {}; }
}
function loadLyricOffset(id) {
  if (!id) return 0;
  const v = Number(readLyricOffsets()[id]);
  return isFinite(v) ? Math.max(-15, Math.min(15, v)) : 0;
}
function storeLyricOffset(id, v) {
  if (!id) return;
  try {
    const m = readLyricOffsets();
    if (v) m[id] = v; else delete m[id];
    localStorage.setItem(LYRIC_OFFSET_KEY, JSON.stringify(m));
  } catch (e) { /* ignore */ }
}

function updateLyricToolUI() {
  const val = $('#ly-offset-val');
  if (!val) return;
  const off = Number(state.lyricOffset) || 0;
  val.textContent = off === 0 ? '偏移 0.0s' : ('偏移 ' + (off > 0 ? '+' : '') + off.toFixed(1) + 's');
  val.classList.toggle('on', off !== 0);
  val.title = off === 0 ? '当前无偏移，点击无效' : '点击把歌词偏移归零';
}

function setLyricOffset(v, silent) {
  if (!state.current) return;
  const next = Math.max(-15, Math.min(15, Math.round((Number(v) || 0) * 10) / 10));
  state.lyricOffset = next;
  storeLyricOffset(state.current.id, next);
  state.lyricIdx = -2;
  state.userScrollUntil = 0;
  syncLyric(true);
  updateLyricToolUI();
  updateNpPreview();
  updateFloatLyrics();
  if (!silent) toast(next === 0 ? '歌词偏移已归零' : ('歌词已' + (next > 0 ? '延后 ' : '提前 ') + Math.abs(next).toFixed(1) + ' 秒'), 1800);
}

function shiftLyricOffset(delta) {
  if (!state.current) return;
  if (!state.lyrics || !state.lyrics.lines || !state.lyrics.lines.length) {
    toast('当前没有带时间轴的歌词，先点「查找歌词」吧');
    return;
  }
  setLyricOffset((Number(state.lyricOffset) || 0) + delta);
}

function setLyricsView(rec) {
  state.lyrics = rec || null;
  state.lyricIdx = -1;
  const inner = $('#np-lyrics-inner');
  inner.innerHTML = '';
  if (!rec || (!rec.lines && !rec.text)) {
    const d = document.createElement('div');
    d.className = 'ly-empty';
    d.innerHTML =
      '<div>暂无歌词</div>' +
      '<div class="ly-empty-actions">' +
        '<button class="btn-ghost small" id="ly-empty-search" type="button">🔍 查找歌词</button>' +
        '<button class="btn-ghost small" id="ly-empty-local" type="button">从手机导入 .lrc</button>' +
      '</div>';
    inner.appendChild(d);
    const bs = d.querySelector('#ly-empty-search');
    if (bs) bs.addEventListener('click', () => openLyricSearch());
    const bl = d.querySelector('#ly-empty-local');
    if (bl) bl.addEventListener('click', () => pickLyricFile());
    updateLyricToolUI();
    updateNpPreview();
    updateFloatLyrics();
    return;
  }
  if (rec.lines && rec.lines.length) {
    for (let i = 0; i < rec.lines.length; i++) {
      const el = document.createElement('div');
      el.className = 'ly-line';
      el.dataset.i = String(i);
      el.textContent = rec.lines[i].text || '♪';
      inner.appendChild(el);
    }
  } else {
    String(rec.text || '').split(/\r?\n/).forEach((t) => {
      if (!t.trim()) return;
      const el = document.createElement('div');
      el.className = 'ly-line static';
      el.textContent = t;
      inner.appendChild(el);
    });
  }
  $('#np-lyrics').scrollTop = 0;
  syncLyric(true);
  updateFloatLyrics();
  updateNpPreview();
  updateLyricToolUI();
  refreshMediaMeta();
}

function scrollLyricTo(idx, smooth) {
  const box = $('#np-lyrics');
  const el = box.querySelector('.ly-line[data-i="' + idx + '"]');
  if (!el) return;
  const top = el.offsetTop - box.clientHeight / 2 + el.offsetHeight / 2;
  try { box.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' }); }
  catch (e) { box.scrollTop = Math.max(0, top); }
}

function syncLyric(force) {
  const rec = state.lyrics;
  if (!rec || !rec.lines || !rec.lines.length) {
    if (force) updateFloatLyrics();
    return;
  }
  const t = audio.currentTime || 0;
  const off = Number(state.lyricOffset) || 0;
  const lines = rec.lines;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].time + off <= t + 0.15) idx = i; else break;
  }
  if (idx === state.lyricIdx && !force) return;
  state.lyricIdx = idx;
  const inner = $('#np-lyrics-inner');
  $$('.ly-line', inner).forEach((el, i) => {
    el.classList.toggle('active', i === idx);
    el.classList.toggle('near', i === idx - 1 || i === idx + 1);
  });
  if (idx >= 0 && Date.now() >= state.userScrollUntil) scrollLyricTo(idx, true);
  updateFloatLyrics();
  refreshMediaMeta();
}

// ------------------------------------------------------------------ 歌词三行（封面页预览 + 悬浮歌词共用）
function lyricTriplet() {
  const rec = state.lyrics;
  const lines = rec && rec.lines ? rec.lines : null;
  const idx = state.lyricIdx;
  if (lines && lines.length) {
    return {
      has: true, timed: true, beforeFirst: idx < 0,
      prev: idx > 0 ? (lines[idx - 1].text || '♪') : '',
      cur: (idx >= 0 && idx < lines.length) ? (lines[idx].text || '♪') : '♪',
      next: (idx >= 0 && idx + 1 < lines.length) ? (lines[idx + 1].text || '♪') : '',
    };
  }
  if (rec && rec.text) {
    const first = String(rec.text).split(/\r?\n/).find((x) => x.trim()) || '';
    return { has: true, timed: false, beforeFirst: false, prev: '', cur: first || '♪', next: '' };
  }
  return { has: false, timed: false, beforeFirst: true, prev: '', cur: state.current ? '暂无歌词' : '♪', next: '' };
}

function updateNpPreview(tr) {
  const pv = $('#np-preview');
  if (!pv) return;
  const t = tr || lyricTriplet();
  const pe = $('#np-prev-line'), ce = $('#np-cur-line'), ne = $('#np-next-line');
  if (pe) { pe.textContent = t.prev || ''; pe.classList.toggle('empty', !t.prev); }
  if (ce) ce.textContent = t.cur || '♪';
  if (ne) { ne.textContent = t.next || ''; ne.classList.toggle('empty', !t.next); }
  pv.classList.toggle('empty', !t.has || (t.timed && t.beforeFirst));
}

// ------------------------------------------------------------------ 悬浮歌词（桌面歌词式）
function currentLyricText() {
  const rec = state.lyrics;
  if (!rec) return '';
  if (rec.lines && rec.lines.length) {
    const i = state.lyricIdx;
    return i >= 0 && i < rec.lines.length ? (rec.lines[i].text || '') : '';
  }
  if (rec.text) return String(rec.text).split(/\r?\n/).find((x) => x.trim()) || '';
  return '';
}

function refreshMediaMeta() {
  if (!('mediaSession' in navigator) || typeof MediaMetadata !== 'function' || !state.current) return;
  const song = state.current;
  const npCov = $('#np-cover');
  const url = npCov && !npCov.hidden && npCov.src ? npCov.src : '';
  const lyricLine = currentLyricText();
  let title = song.title || '未知歌曲';
  let artist = song.artist || '未知歌手';
  if (state.floatWake && lyricLine) {
    // 开屏歌词：把当前歌词行放到锁屏 / 通知栏的大标题，歌名与歌手放副标题
    title = lyricLine;
    artist = (song.title || '未知歌曲') + ' · ' + (song.artist || '未知歌手');
  }
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title, artist, album: song.album || '大杂烩',
      artwork: url ? [{ src: url, sizes: '512x512' }] : [],
    });
  } catch (e) { /* ignore */ }
}

function updateFloatLyrics() {
  const cur = $('#fl-cur'), prev = $('#fl-prev'), next = $('#fl-next');
  const title = $('#fl-title');
  const song = state.current;
  if (title) title.textContent = song ? (song.title || '未知歌曲') : '—';
  const tr = lyricTriplet();
  const setLine = (el, text, empty) => {
    el.textContent = text || '';
    el.classList.toggle('empty', !!empty);
  };
  if (cur && prev && next) {
    setLine(prev, tr.prev, !tr.prev);
    setLine(cur, tr.cur || '♪', !tr.has || (tr.timed && tr.beforeFirst));
    setLine(next, tr.next, !tr.next);
  }
  updateNpPreview(tr);
  if (PIP.active) pipTick(false);
}

// ------------------------------------------------------------------ 查找歌词（LRCLIB 在线搜索 / 本地 .lrc 文件）
function readTextFileSmart(file) {
  return file.arrayBuffer().then((buf) => {
    let text = new TextDecoder('utf-8').decode(buf);
    if (text.includes('\uFFFD')) {
      try { text = new TextDecoder('gbk').decode(buf); } catch (e) { /* ignore */ }
    }
    return text.replace(/^\uFEFF/, '');
  }).catch(() => file.text());
}

function pickLyricFile() {
  const inp = $('#inp-lyric');
  if (!inp) return;
  inp.value = '';
  inp.click();
}

async function importLyricFile(file) {
  if (!file || !state.current) return;
  const song = state.current;
  const raw = String(await readTextFileSmart(file) || '').trim();
  if (!raw) { toast('歌词文件是空的'); return; }
  const simp = toSimplified(raw);
  const parsed = parseLrc(simp);
  const rec = parsed.length
    ? { id: song.id, lines: parsed, source: 'file', sourceFile: file.name, updatedAt: Date.now() }
    : { id: song.id, text: simp, source: 'file', sourceFile: file.name, updatedAt: Date.now() };
  await dbPut('lyrics', rec);
  song.hasLyrics = true;
  try { await dbPut('songs', song); } catch (e) { /* ignore */ }
  state.lyricOffset = 0;
  storeLyricOffset(song.id, 0);
  setLyricsView(rec);
  updateLyricToolUI();
  if (!$('#sheet-mask').hidden) closeSheet();
  toast(parsed.length ? '已导入同步歌词' : '已导入歌词（无时间轴）', 2400);
}

function lyricResultScore(song, r) {
  const ts = coverTitleScore(song.title, r.trackName || r.name || '');
  let sc = ts;
  const ac = artistCompat(song.artist, r.artistName);
  if (ac === 'strong') sc += 35; else if (ac === 'weak') sc += 8; else sc -= 20;
  const dur = Number(r.duration) || 0;
  if (song.duration && dur) {
    const d = Math.abs(dur - song.duration);
    if (d <= 2) sc += 25; else if (d <= 5) sc += 12; else if (d <= 10) sc += 5; else if (d > 30) sc -= 15;
  }
  if (r.syncedLyrics) sc += 10;
  return sc;
}

let lyricSearchSeq = 0;

async function searchLyrics(query, song) {
  const seq = ++lyricSearchSeq;
  const status = $('#ly-status'), results = $('#ly-results');
  if (!status || !results) return;
  const net = netInfo();
  if (!net.online) {
    status.textContent = '当前没有网络，无法在线查找歌词；可以点上方「从手机选择 .lrc / .txt 歌词」。';
    results.innerHTML = '';
    return;
  }
  status.textContent = '正在搜索「' + query + '」…';
  results.innerHTML = '';
  let list = [];
  const urls = ['https://lrclib.net/api/search?q=' + encodeURIComponent(query)];
  if (song.title) {
    urls.push('https://lrclib.net/api/search?track_name=' + encodeURIComponent(song.title) +
      '&artist_name=' + encodeURIComponent(song.artist || ''));
  }
  for (const u of urls) {
    try {
      const res = await fetchWithTimeout(u, 9000, { headers: { Accept: 'application/json' } });
      if (!res.ok) continue;
      const j = await res.json();
      if (Array.isArray(j) && j.length) { list = j; break; }
    } catch (e) { /* 换下一个接口再试 */ }
  }
  if (seq !== lyricSearchSeq) return;
  if (!list.length) {
    status.textContent = '没有找到相关歌词，可以换个关键词（比如只搜歌名），或从手机导入 .lrc 文件。';
    return;
  }
  const seen = new Set();
  const rows = [];
  for (const r of list) {
    if (!r || !r.id || seen.has(r.id)) continue;
    seen.add(r.id);
    const synced = !!(r.syncedLyrics && String(r.syncedLyrics).trim());
    const plain = !!(r.plainLyrics && String(r.plainLyrics).trim());
    if (!synced && !plain) continue;
    rows.push({ r, sc: lyricResultScore(song, r), synced, plain });
  }
  rows.sort((a, b) => b.sc - a.sc || (b.synced ? 1 : 0) - (a.synced ? 1 : 0));
  const top = rows.slice(0, 30);
  if (!top.length) { status.textContent = '找到的结果都没有歌词内容，换个关键词试试。'; return; }
  status.textContent = '找到 ' + rows.length + ' 条结果（已按相似度排序），点一条即可替换当前歌词。';
  results.innerHTML = top.map(({ r, synced }) => (
    '<button class="sheet-item ly-result" type="button" data-id="' + esc(String(r.id)) + '">' +
      '<span class="si-ico">' + (synced ? '🎤' : '📝') + '</span>' +
      '<span class="ly-res-main">' +
        '<span class="ly-res-title">' + esc(r.trackName || r.name || '') + '</span>' +
        '<span class="ly-res-sub">' + esc([r.artistName, r.albumName].filter(Boolean).join(' · ')) + (r.duration ? ' · ' + fmtTime(r.duration) : '') + '</span>' +
      '</span>' +
      '<span class="si-sub">' + (synced ? '同步歌词' : '纯文本') + '</span>' +
    '</button>'
  )).join('');
  results.onclick = (e) => {
    const b = e.target.closest('.ly-result');
    if (!b) return;
    const picked = top.find((x) => String(x.r.id) === b.dataset.id);
    if (picked) applyLyricsResult(picked.r);
  };
}

async function applyLyricsResult(r) {
  const song = state.current;
  if (!song || !r) return;
  const synced = r.syncedLyrics && String(r.syncedLyrics).trim();
  let rec;
  if (synced) {
    const text = toSimplified(String(synced));
    const lines = parseLrc(text).map((l) => ({ time: l.time, text: toSimplified(l.text || '') }));
    if (!lines.length) { toast('这条歌词没有可用的时间轴，请换一条'); return; }
    rec = {
      id: song.id, lines, source: 'lrclib',
      sourceTitle: r.trackName || r.name || '', sourceArtist: r.artistName || '',
      updatedAt: Date.now(),
    };
  } else {
    const plain = toSimplified(String(r.plainLyrics || '').trim());
    if (!plain) { toast('这条歌词没有内容'); return; }
    rec = { id: song.id, text: plain, source: 'lrclib', sourceTitle: r.trackName || '', sourceArtist: r.artistName || '', updatedAt: Date.now() };
  }
  await dbPut('lyrics', rec);
  song.hasLyrics = true;
  try { await dbPut('songs', song); } catch (e) { /* ignore */ }
  state.lyricOffset = 0;
  storeLyricOffset(song.id, 0);
  setLyricsView(rec);
  updateLyricToolUI();
  if (!$('#sheet-mask').hidden) closeSheet();
  toast(synced ? '已更换为同步歌词' : '已更换为纯文本歌词（无时间轴，不能自动滚动）', 2600);
}

function openLyricSearch() {
  const song = state.current;
  if (!song) { toast('还没有正在播放的歌曲'); return; }
  openSheet('查找歌词');
  const body = $('#sheet-body');
  const defQuery = [song.title, song.artist].filter(Boolean).join(' ');
  body.innerHTML =
    '<div class="ly-search-song">当前歌曲：<b>' + esc(song.title || '未知歌曲') + '</b>' + (song.artist ? ' · ' + esc(song.artist) : '') + '</div>' +
    '<div class="ly-search-row">' +
      '<input id="ly-query" class="sheet-input" type="search" enterkeyhint="search" placeholder="输入歌名 歌手查找歌词" value="' + esc(defQuery) + '">' +
      '<button id="ly-go" class="btn-primary small" type="button">搜索</button>' +
    '</div>' +
    '<div class="ly-search-actions"><button id="ly-import-file" class="btn-ghost small" type="button">从手机选择 .lrc / .txt 歌词</button></div>' +
    '<div id="ly-status" class="sheet-hint" style="padding:8px 4px 4px"></div>' +
    '<div id="ly-results" class="sheet-list ly-results"></div>';
  const q = $('#ly-query');
  const run = () => {
    const query = (q.value || '').trim();
    if (!query) { toast('请输入歌名或歌手'); return; }
    searchLyrics(query, song);
  };
  $('#ly-go').addEventListener('click', run);
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
  $('#ly-import-file').addEventListener('click', pickLyricFile);
  searchLyrics(defQuery, song);
}

function updateWakeState() {
  const el = $('#fl-wake-state');
  if (!el) return;
  if (!state.floatWake) el.textContent = '未启用';
  else if (!('wakeLock' in navigator)) el.textContent = '浏览器不支持常亮（锁屏歌词仍可用）';
  else if (state.wakeLock) el.textContent = '屏幕常亮中';
  else el.textContent = document.hidden ? '后台已暂停' : '播放时自动常亮';
}

async function syncWakeLock() {
  const want = state.floatWake && !!state.loadedId && !audio.paused && !audio.ended && !document.hidden;
  if (want) {
    if (state.wakeLock) { updateWakeState(); return; }
    if (!('wakeLock' in navigator)) { updateWakeState(); return; }
    try {
      const wl = await navigator.wakeLock.request('screen');
      state.wakeLock = wl;
      const release = () => { if (state.wakeLock === wl) state.wakeLock = null; updateWakeState(); };
      if (wl.addEventListener) wl.addEventListener('release', release);
    } catch (e) { state.wakeLock = null; }
  } else if (state.wakeLock) {
    const wl = state.wakeLock;
    state.wakeLock = null;
    try { await wl.release(); } catch (e) { /* ignore */ }
  }
  updateWakeState();
}

function floatApplyPos() {
  const el = $('#float-lyrics');
  if (!el || el.hidden) return;
  const vw = window.innerWidth, vh = window.innerHeight;
  const w = el.offsetWidth || 300, h = el.offsetHeight || 120;
  if (!state.floatPos) state.floatPos = { x: Math.round((vw - w) / 2), y: Math.round(vh * 0.16) };
  state.floatPos.x = Math.max(4, Math.min(state.floatPos.x, vw - w - 4));
  state.floatPos.y = Math.max(4, Math.min(state.floatPos.y, vh - h - 4));
  el.style.left = state.floatPos.x + 'px';
  el.style.top = state.floatPos.y + 'px';
}

function updateFloatUI() {
  const el = $('#float-lyrics');
  if (!el) return;
  const show = state.floatOn && !!state.current && $('#np').hidden && $('#sheet-mask').hidden && $('#imp-mask').hidden;
  el.hidden = !show;
  el.classList.toggle('locked', !!state.floatLocked);
  const lockBtn = $('#fl-bar-lock');
  if (lockBtn) {
    lockBtn.title = state.floatLocked ? '解锁位置（可拖动）' : '锁定位置';
    lockBtn.setAttribute('aria-label', lockBtn.title);
    lockBtn.innerHTML = state.floatLocked
      ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 7.6-1.8"/></svg>'
      : '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 7.5-2"/></svg>';
  }
  const en = $('#fl-enable'), lk = $('#fl-lock'), wk = $('#fl-wake');
  if (en) en.checked = state.floatOn;
  if (lk) lk.checked = state.floatLocked;
  if (wk) wk.checked = state.floatWake;
  const npFloat = $('#np-float');
  if (npFloat) npFloat.classList.toggle('on', state.floatOn);
  // 跨应用画中画歌词按钮状态
  const pipBtn = $('#fl-pip');
  if (pipBtn) {
    pipBtn.classList.toggle('on', PIP.active);
    pipBtn.setAttribute('aria-pressed', PIP.active ? 'true' : 'false');
    pipBtn.textContent = PIP.active ? '关闭跨应用歌词' : '开启跨应用歌词';
    pipBtn.title = PIP.active
      ? '点击关闭跨应用悬浮歌词'
      : '把歌词悬浮到桌面 / 其他应用之上（画中画 / 全屏歌词备用方式）';
  }
  const pipBar = $('#fl-bar-pip');
  if (pipBar) {
    pipBar.classList.toggle('on', PIP.active);
    pipBar.title = PIP.active ? '关闭跨应用歌词（画中画）' : '跨应用悬浮歌词（画中画）';
    pipBar.setAttribute('aria-label', pipBar.title);
  }
  const pipFsBtn = $('#fl-pip-fs');
  if (pipFsBtn) {
    pipFsBtn.textContent = (PIP.active && PIP.mode === 'fs') ? '退出全屏歌词' : '全屏歌词';
    pipFsBtn.classList.toggle('on', PIP.active && PIP.mode === 'fs');
  }
  updatePipHint();
  applyFloatStyle();
  updateWakeState();
  if (show) { floatApplyPos(); updateFloatLyrics(); }
}

function hexToRgba(hex, a) {
  const h = String(hex || '').replace('#', '');
  const v = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  if (!/^[0-9a-fA-F]{6}$/.test(v)) return 'rgba(255,255,255,' + a + ')';
  const r = parseInt(v.slice(0, 2), 16), g = parseInt(v.slice(2, 4), 16), b = parseInt(v.slice(4, 6), 16);
  return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
}

function renderFloatPresets() {
  const box = $('#fl-presets');
  if (!box) return;
  if (!box.children.length) {
    box.innerHTML = FLOAT_PRESETS.map((p) =>
      '<button class="fl-preset" type="button" data-preset="' + p.id + '" title="' + p.label + '">' +
      '<span class="dot" style="background:linear-gradient(135deg,' + p.played + ',' + p.next + ')"></span>' + p.label + '</button>'
    ).join('');
    box.querySelectorAll('.fl-preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = FLOAT_PRESETS.find((x) => x.id === btn.dataset.preset);
        if (!p) return;
        state.floatStyle.played = p.played;
        state.floatStyle.next = p.next;
        applyFloatStyle();
        saveSettings();
        toast('已应用「' + p.label + '」歌词配色');
      });
    });
  }
  const st = state.floatStyle;
  box.querySelectorAll('.fl-preset').forEach((btn) => {
    const p = FLOAT_PRESETS.find((x) => x.id === btn.dataset.preset);
    btn.classList.toggle('active', !!(p && p.played.toLowerCase() === st.played.toLowerCase() && p.next.toLowerCase() === st.next.toLowerCase()));
  });
}

function applyFloatStyle() {
  const st = Object.assign({}, DEFAULT_FLOAT_STYLE, state.floatStyle || {});
  state.floatStyle = st;
  const el = $('#float-lyrics');
  if (el) {
    el.style.setProperty('--fl-size', String(st.size / 100));
    el.style.setProperty('--fl-bg-a', String(st.alpha / 100));
    el.style.setProperty('--fl-played', st.played);
    el.style.setProperty('--fl-next', hexToRgba(st.next, 0.45));
  }
  const set = (id, v) => { const n = $('#' + id); if (n && document.activeElement !== n) n.value = v; };
  set('fl-size', st.size);
  set('fl-alpha', st.alpha);
  set('fl-played', st.played);
  set('fl-next', st.next);
  const sz = $('#fl-size-val'), al = $('#fl-alpha-val');
  if (sz) sz.textContent = st.size + '%';
  if (al) al.textContent = st.alpha + '%';
  renderFloatPresets();
}

function setFloatOn(v) {
  state.floatOn = !!v;
  saveSettings();
  if (!state.floatOn && PIP.active) pipClose(false);
  updateFloatUI();
  syncWakeLock();
  if (state.floatOn) toast(state.floatLocked ? '已开启悬浮歌词（位置已锁定）' : '已开启悬浮歌词，可拖动标题栏调整位置');
  else toast('已关闭悬浮歌词');
}

function setFloatLocked(v) {
  state.floatLocked = !!v;
  saveSettings();
  updateFloatUI();
  toast(state.floatLocked ? '已锁定歌词位置' : '已解锁，可拖动歌词位置');
}

function setFloatWake(v) {
  state.floatWake = !!v;
  saveSettings();
  updateFloatUI();
  syncWakeLock();
  refreshMediaMeta();
  toast(state.floatWake ? '已开启开屏显示歌词（播放时常亮 + 锁屏歌词）' : '已关闭开屏显示歌词');
}

function bindFloatDrag() {
  const el = $('#float-lyrics'), bar = $('#fl-bar');
  if (!el || !bar) return;
  let drag = null;
  bar.addEventListener('pointerdown', (e) => {
    if (state.floatLocked || e.target.closest('.fl-tool')) return;
    floatApplyPos();
    drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: state.floatPos.x, oy: state.floatPos.y };
    try { bar.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    e.preventDefault();
  });
  bar.addEventListener('pointermove', (e) => {
    if (!drag || drag.id !== e.pointerId || state.floatLocked) return;
    state.floatPos = { x: drag.ox + (e.clientX - drag.sx), y: drag.oy + (e.clientY - drag.sy) };
    floatApplyPos();
  });
  const end = (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    drag = null;
    saveSettings();
  };
  bar.addEventListener('pointerup', end);
  bar.addEventListener('pointercancel', end);
  window.addEventListener('resize', () => { floatApplyPos(); });
}

// ------------------------------------------------------------------ 跨应用悬浮歌词（画中画）
// 把歌词画到 canvas → captureStream() → <video> → 系统悬浮窗：
// - 正常方式：requestPictureInPicture()（桌面 Chrome / Edge、安卓 Chrome 105+ 浏览器标签页）
// - 备用方式：全屏歌词视频，按 Home / 切换应用时由安卓系统自动缩成画中画小窗
//   （安卓「添加到桌面」的独立应用 WebAPK、以及不支持网页画中画接口的 Edge 安卓版/国产浏览器都走这个）
function pipEnv() {
  const ua = navigator.userAgent || '';
  const m = ua.match(/Android\s+(\d+)/i);
  let standalone = false;
  try {
    standalone = !!(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  } catch (e) { /* ignore */ }
  const ios = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const edge = /EdgA\/|EdgiOS\/|Edg\//i.test(ua);
  const hasApi = typeof HTMLVideoElement !== 'undefined' && typeof HTMLVideoElement.prototype.requestPictureInPicture === 'function';
  const enabled = !!document.pictureInPictureEnabled;
  const capture = typeof HTMLCanvasElement !== 'undefined' && typeof HTMLCanvasElement.prototype.captureStream === 'function';
  return {
    ua, android: !!m, androidVer: m ? parseInt(m[1], 10) : 0, ios, standalone, edge,
    hasApi, enabled, capture, api: enabled && hasApi && capture,
  };
}

function pipSupported() { return pipEnv().api; }

// 设置页「环境检测」说明：告诉用户当前设备能不能用画中画，不能用时该怎么走备用方式
function updatePipHint() {
  const note = $('#fl-pip-note');
  const row = $('#fl-pip-fs-row');
  if (!note) return;
  const env = pipEnv();
  if (row) row.hidden = !env.android;
  let t = '';
  if (env.ios) {
    t = '环境检测：iOS 不支持网页画中画。跨应用看歌词请开启「开屏显示歌词」（锁屏 / 通知栏显示当前歌词），或用应用内悬浮歌词。';
  } else if (env.android && env.standalone) {
    t = '环境检测：当前是「添加到桌面」的独立应用' + (env.edge ? '（Edge 安卓版）' : '') + '。安卓会拦截独立应用里的网页画中画浮窗，开启跨应用歌词会自动改用备用方式「全屏歌词」——进入后按 Home 键 / 切换应用，支持自动画中画的浏览器会把它缩成悬浮小窗。若按 Home 没出现浮窗（Edge 常见）：到 系统设置 → 应用 → 特殊权限 → 画中画 允许，或改用 Chrome 打开本页并「添加到主屏幕」。右上角「✕」随时可退出。';
  } else if (env.android && !env.api) {
    t = '环境检测：当前浏览器没有开放网页画中画接口' + (env.edge ? '（Edge 安卓版常见）' : '') + '。点「开启跨应用歌词」会自动改用备用方式「全屏歌词」——进入后按 Home 键 / 切换应用，系统会把它缩成悬浮小窗；也可以在 Chrome 浏览器里直接打开本页使用标准画中画。';
  } else if (env.api) {
    t = '环境检测：画中画接口可用，开启后会直接弹出系统悬浮小窗，切到其他应用也一直在最上层。' +
      (env.android ? '若切到其他应用后没有看到浮窗，请改用下方「备用：全屏歌词」：进入后按 Home 键由系统缩成小窗。' : '');
  } else if (env.android) {
    t = '环境检测：当前浏览器不支持画布画中画，可尝试用备用方式「全屏歌词」：进入后按 Home 键让系统缩成小窗。';
  } else {
    t = '环境检测：当前浏览器不支持画中画，跨应用悬浮需要桌面版 Chrome / Edge。';
  }
  note.textContent = t;
}

function pipFitText(ctx, text, maxW) {
  let s = String(text || '');
  if (ctx.measureText(s).width <= maxW) return s;
  while (s.length > 1 && ctx.measureText(s + '…').width > maxW) s = s.slice(0, -1);
  return s + '…';
}

function pipDraw() {
  const ctx = PIP.ctx, cvs = PIP.canvas;
  if (!ctx || !cvs) return;
  const W = cvs.width, H = cvs.height;
  const k = W / 480; // 480×270 为基准，全屏歌词用 960×540 时等比放大
  const song = state.current;
  const tr = lyricTriplet();
  const st = Object.assign({}, DEFAULT_FLOAT_STYLE, state.floatStyle || {});
  const accent = '#8b6cff';
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#141b2e');
  bg.addColorStop(0.55, '#0d1220');
  bg.addColorStop(1, '#1a1730');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W * 0.2, 0, 0, W * 0.2, 0, W * 0.8);
  glow.addColorStop(0, 'rgba(139,108,255,.30)');
  glow.addColorStop(1, 'rgba(139,108,255,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const font = (weight, px) => weight + ' ' + Math.round(px * k) + 'px "PingFang SC","Microsoft YaHei",system-ui,sans-serif';
  ctx.font = font(600, 15);
  ctx.fillStyle = 'rgba(232,236,250,.72)';
  const head = song ? ((song.title || '未知歌曲') + (song.artist ? ' · ' + song.artist : '')) : '大杂烩 · 离线音乐';
  ctx.fillText(pipFitText(ctx, head, W - 44 * k), W / 2, 34 * k);

  const dim = !tr.has || (tr.timed && tr.beforeFirst);
  if (tr.prev) {
    ctx.font = font(500, 16);
    ctx.fillStyle = hexToRgba(st.next, 0.46);
    ctx.fillText(pipFitText(ctx, tr.prev, W - 48 * k), W / 2, 92 * k);
  }
  if (tr.next) {
    ctx.font = font(500, 16);
    ctx.fillStyle = hexToRgba(st.next, 0.38);
    ctx.fillText(pipFitText(ctx, tr.next, W - 48 * k), W / 2, 204 * k);
  }
  ctx.save();
  ctx.font = font(700, 27);
  ctx.shadowColor = 'rgba(139,108,255,.75)';
  ctx.shadowBlur = 18 * k;
  ctx.fillStyle = dim ? hexToRgba(st.next, 0.7) : st.played;
  ctx.fillText(pipFitText(ctx, tr.cur || '♪', W - 56 * k), W / 2, 148 * k);
  ctx.restore();

  // 底部播放进度
  const dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : ((song && song.duration) || 0);
  const p = dur ? Math.max(0, Math.min(1, (audio.currentTime || 0) / dur)) : 0;
  const bx = 36 * k, bw = W - 72 * k, by = H - 18 * k;
  ctx.fillStyle = 'rgba(255,255,255,.12)';
  ctx.fillRect(bx, by, bw, 4 * k);
  ctx.fillStyle = accent;
  ctx.fillRect(bx, by, Math.max(3 * k, bw * p), 4 * k);
  // 全屏歌词（备用方式）提示：还没有进入画中画时显示操作说明
  if (PIP.mode === 'fs' && !PIP.inPip) {
    ctx.font = font(500, 13);
    ctx.fillStyle = 'rgba(232,236,250,.62)';
    ctx.fillText('按 Home 键 / 切换应用 → 自动缩成悬浮小窗', W / 2, H - 46 * k);
  }
}

function pipTick(force) {
  if (!PIP.active || !PIP.ctx) return;
  const song = state.current;
  const tr = lyricTriplet();
  const st = Object.assign({}, DEFAULT_FLOAT_STYLE, state.floatStyle || {});
  const dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : ((song && song.duration) || 0);
  const p = dur ? Math.floor(Math.min(1, (audio.currentTime || 0) / dur) * 120) : 0;
  const key = [
    song ? song.id : '', song ? song.title : '', song ? song.artist : '',
    tr.has ? 1 : 0, tr.beforeFirst ? 1 : 0, tr.prev || '', tr.cur || '', tr.next || '',
    st.played, st.next, p,
  ].join('|');
  if (!force && key === PIP.lastKey) return;
  PIP.lastKey = key;
  try { pipDraw(); } catch (e) { /* ignore */ }
}

function pipCleanup() {
  clearInterval(PIP.ticker);
  PIP.ticker = 0;
  clearTimeout(pipFsTimer);
  pipFsTimer = 0;
  PIP.pendingFsCleanup = false;
  if (PIP.onFsChange) {
    try { document.removeEventListener('fullscreenchange', PIP.onFsChange); } catch (e) { /* ignore */ }
    PIP.onFsChange = null;
  }
  const v = PIP.video;
  if (v) {
    try { v.pause(); } catch (e) { /* ignore */ }
    try { v.srcObject = null; } catch (e) { /* ignore */ }
    try { v.remove(); } catch (e) { /* ignore */ }
  }
  if (PIP.fsWrap) { try { PIP.fsWrap.remove(); } catch (e) { /* ignore */ } }
  if (PIP.fsBtn && PIP.fsBtn.parentNode) { try { PIP.fsBtn.remove(); } catch (e) { /* ignore */ } }
  if (PIP.stream) {
    try { PIP.stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
  }
  PIP.video = null; PIP.stream = null; PIP.canvas = null; PIP.ctx = null; PIP.fsBtn = null;
  PIP.fsWrap = null;
  PIP.active = false; PIP.mode = ''; PIP.inPip = false; PIP.nativeFs = false; PIP.lastKey = '';
}

function pipClose(withToast) {
  if (!PIP.active) return;
  const mode = PIP.mode;
  try {
    if (document.pictureInPictureElement && document.exitPictureInPicture) {
      const p = document.exitPictureInPicture();
      if (p && p.catch) p.catch(() => {});
    }
  } catch (e) { /* ignore */ }
  if (mode === 'fs') {
    try {
      if (document.fullscreenElement && document.exitFullscreen) {
        const p = document.exitFullscreen();
        if (p && p.catch) p.catch(() => {});
      }
    } catch (e) { /* ignore */ }
  }
  pipCleanup();
  updateFloatUI();
  if (withToast) toast('已关闭跨应用悬浮歌词');
}

function pipFailToast(e) {
  const name = (e && e.name) || '';
  const msg = String((e && e.message) || e || '');
  if (name === 'NotAllowedError' || /gesture|user/i.test(msg)) {
    toast('浏览器要求用户点击后才能开启画中画，请再点一次「开启跨应用歌词」', 3400);
  } else if (name === 'NotSupportedError') {
    toast('当前浏览器不支持画中画（需桌面 Chrome / Edge 或安卓 Chrome 105+）', 3600);
  } else {
    toast('开启跨应用歌词失败：' + (msg || '未知错误'), 3200);
  }
}

async function pipOpen() {
  if (PIP.active) return;
  if (!state.current) { toast('先播放一首歌，再开启跨应用歌词'); return; }
  const env = pipEnv();
  if (env.ios) { toast('iOS 不支持网页画中画，跨应用看歌词请用「开屏显示歌词」（锁屏 / 通知栏）', 4200); return; }
  if (!env.capture) { toast('当前浏览器不支持画布视频，无法开启跨应用歌词；可用应用内悬浮歌词或「开屏显示歌词」', 3800); return; }
  // 安卓「添加到桌面」的独立应用（WebAPK / Edge 桌面快捷方式）会拦截网页画中画浮窗；
  // 没开放画中画接口的浏览器（如 Edge 安卓版）同理 —— 直接走备用方式：全屏歌词 → 按 Home 自动变浮窗
  if (env.android && (env.standalone || !env.api)) {
    await pipOpenFullscreen(true);
    return;
  }
  if (!env.api) { toast('当前浏览器不支持画中画，跨应用悬浮需要桌面版 Chrome / Edge', 3600); return; }
  const cvs = document.createElement('canvas');
  cvs.width = 480; cvs.height = 270;
  cvs.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  document.body.appendChild(cvs);
  const ctx = cvs.getContext('2d');
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  // 留在视口内（2px、透明），部分安卓机型对完全移出屏幕的视频会拒绝进入画中画
  video.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0;pointer-events:none';
  document.body.appendChild(video);
  try {
    const stream = cvs.captureStream(15);
    video.srcObject = stream;
    PIP.canvas = cvs; PIP.ctx = ctx; PIP.video = video; PIP.stream = stream; PIP.lastKey = '';
    try { pipDraw(); } catch (e) { /* ignore */ }
    video.addEventListener('leavepictureinpicture', () => {
      if (!PIP.active || PIP.mode !== 'pip') return;
      pipCleanup();
      updateFloatUI();
      toast('跨应用歌词已关闭');
    });
    // 在点击手势里同步发起：先启动播放（不等待），紧接着请求画中画；首帧未就绪被拒时再补试一次
    const playP = video.play();
    if (playP && playP.catch) playP.catch(() => {});
    let req;
    try { req = video.requestPictureInPicture(); } catch (err) { req = Promise.reject(err); }
    try {
      await req;
    } catch (e1) {
      for (let i = 0; i < 12 && video.readyState < 1; i++) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 60));
      await video.requestPictureInPicture();
    }
    PIP.active = true; PIP.mode = 'pip';
    PIP.ticker = setInterval(() => pipTick(false), 300);
    updateFloatUI();
    toast('已开启跨应用悬浮歌词：切到桌面或其他应用时歌词会一直浮在最上层', 3200);
  } catch (e) {
    try {
      if (PIP.video === video) PIP.video = null;
      try { video.pause(); } catch (err) { /* ignore */ }
      try { video.srcObject = null; } catch (err) { /* ignore */ }
      try { video.remove(); } catch (err) { /* ignore */ }
      try { cvs.remove(); } catch (err) { /* ignore */ }
      if (PIP.stream) PIP.stream.getTracks().forEach((t) => t.stop());
    } catch (err) { /* ignore */ }
    PIP.stream = null; PIP.canvas = null; PIP.ctx = null; PIP.active = false; PIP.mode = '';
    updateFloatUI();
    if (env.android) {
      // 安卓标准画中画被拒 → 自动切换备用方式
      await pipOpenFullscreen(true);
    } else {
      pipFailToast(e);
    }
  }
}

// 备用方式：全屏歌词视频 → 按 Home / 切换应用时由安卓系统自动缩成画中画浮窗
// （不依赖 requestPictureInPicture，安卓「添加到桌面」独立应用也能用）
async function pipOpenFullscreen(auto) {
  if (PIP.active) return;
  if (!state.current) { toast('先播放一首歌，再开启跨应用歌词'); return; }
  const env = pipEnv();
  if (!env.android) { toast('全屏歌词备用方式仅用于安卓；桌面请直接用画中画'); return; }
  if (!env.capture) { toast('当前浏览器不支持画布视频，无法使用全屏歌词备用方式'); return; }
  const cvs = document.createElement('canvas');
  cvs.width = 960; cvs.height = 540;
  const ctx = cvs.getContext('2d');
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  // 关键：video 和退出按钮放进同一个容器，系统全屏请求「容器」而不是 video ——
  // 此前全屏请求在 video 上，按钮留在 body 里不在全屏层内，原生全屏时看不到也点不到；
  // 现在无论走到原生全屏还是应用内全屏，「✕ 退出」都在全屏层内，始终可见可点。
  const wrap = document.createElement('div');
  wrap.id = 'pip-fs-wrap';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:9999;background:#000;display:flex;align-items:center;justify-content:center';
  video.style.cssText = 'width:100vw;height:100vh;object-fit:contain;background:#000';
  wrap.appendChild(video);
  const fsBtn = document.createElement('button');
  fsBtn.id = 'pip-fs-exit';
  fsBtn.type = 'button';
  fsBtn.textContent = '✕ 退出全屏歌词';
  fsBtn.style.cssText = 'position:absolute;top:calc(10px + env(safe-area-inset-top,0px));right:calc(10px + env(safe-area-inset-right,0px));'
    + 'z-index:10000;min-height:44px;padding:10px 18px;border-radius:999px;border:1px solid rgba(255,255,255,.28);'
    + 'background:rgba(12,16,28,.78);color:#e8ecfa;font-size:15px;line-height:1.2;touch-action:manipulation;cursor:pointer';
  // pointerdown + click 双保险：部分安卓浏览器在全屏视频上层会吞掉合成 click
  const exitHandler = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === 'click' && !PIP.active) return; // pointerdown 已处理过，避免重复
    pipClose(true);
  };
  fsBtn.addEventListener('pointerdown', exitHandler);
  fsBtn.addEventListener('click', exitHandler);
  wrap.appendChild(fsBtn);
  document.body.appendChild(wrap);
  PIP.fsWrap = wrap;
  PIP.fsBtn = fsBtn;
  try {
    const stream = cvs.captureStream(15);
    video.srcObject = stream;
    PIP.canvas = cvs; PIP.ctx = ctx; PIP.video = video; PIP.stream = stream; PIP.lastKey = '';
    PIP.mode = 'fs';
    PIP.pendingFsCleanup = false;
    try { pipDraw(); } catch (e) { /* ignore */ }
    video.addEventListener('enterpictureinpicture', () => {
      PIP.inPip = true;
      try { pipTick(true); } catch (e) { /* ignore */ }
    });
    video.addEventListener('leavepictureinpicture', () => {
      if (!PIP.active || PIP.mode !== 'fs') return;
      pipClose(false);
      toast('跨应用歌词已关闭');
    });
    PIP.onFsChange = () => {
      if (!PIP.active || PIP.mode !== 'fs') return;
      if (document.fullscreenElement) return;
      clearTimeout(pipFsTimer);
      // 进入系统自动画中画时也会先退出全屏：稍等一下，若确实进入了画中画就不清理；
      // 若此刻页面已被切到后台（按了 Home），先记账，回到前台再给结论与提示
      pipFsTimer = setTimeout(() => {
        if (!PIP.active || PIP.mode !== 'fs') return;
        if (document.fullscreenElement || document.pictureInPictureElement || PIP.inPip) return;
        if (document.hidden) { PIP.pendingFsCleanup = true; return; }
        pipCleanup();
        updateFloatUI();
        toast('已退出全屏歌词');
      }, 500);
    };
    document.addEventListener('fullscreenchange', PIP.onFsChange);
    PIP.active = true;
    const playP = video.play();
    if (playP && playP.catch) playP.catch(() => {});
    PIP.ticker = setInterval(() => pipTick(false), 300);
    updateFloatUI();
    PIP.nativeFs = false;
    const fsP = wrap.requestFullscreen ? wrap.requestFullscreen() : Promise.reject(new Error('no fullscreen'));
    try {
      await fsP;
      PIP.nativeFs = true;
    } catch (e) {
      // 少数机型不允许对普通容器全屏：退而全屏整个页面，容器仍在屏幕上（退出按钮同样可用）
      try {
        if (document.documentElement.requestFullscreen) {
          await document.documentElement.requestFullscreen();
          PIP.nativeFs = true;
        }
      } catch (e2) { /* 连系统全屏都不允许：保留应用内全屏歌词（有退出按钮），不中断 */ }
    }
    if (PIP.nativeFs) toast('已进入全屏歌词：按 Home 键 / 切换应用，系统会自动把它缩成悬浮小窗', 4200);
    else toast('已进入全屏歌词（当前环境不允许系统全屏）：按 Home 键尝试缩成悬浮小窗，或点右上角退出', 4200);
  } catch (e) {
    try {
      if (PIP.video === video) PIP.video = null;
      try { video.pause(); } catch (err) { /* ignore */ }
      try { video.srcObject = null; } catch (err) { /* ignore */ }
      try { wrap.remove(); } catch (err) { /* ignore */ }
      if (PIP.fsWrap === wrap) PIP.fsWrap = null;
      if (PIP.fsBtn === fsBtn) PIP.fsBtn = null;
      if (PIP.stream) { try { PIP.stream.getTracks().forEach((t) => t.stop()); } catch (err) { /* ignore */ } }
    } catch (err) { /* ignore */ }
    PIP.stream = null; PIP.canvas = null; PIP.ctx = null; PIP.mode = ''; PIP.active = false;
    updateFloatUI();
    toast('开启全屏歌词失败：' + ((e && e.message) || e || '未知错误'), 3400);
  }
}

function togglePip() {
  if (PIP.active) { pipClose(true); return; }
  pipOpen();
}

// 全屏歌词按 Home 后回到前台的结论提示：
// - 系统没生成画中画小窗时（Edge 安卓版常见），给明确原因和替代做法，而不是无声消失
function fsReturnHint() {
  if (!PIP.active || PIP.mode !== 'fs') return;
  if (document.fullscreenElement || document.pictureInPictureElement || PIP.inPip) return;
  const now = Date.now();
  if (now - PIP.lastHintAt < 8000) return;
  PIP.lastHintAt = now;
  if (PIP.pendingFsCleanup) {
    PIP.pendingFsCleanup = false;
    pipCleanup();
    updateFloatUI();
    toast('按 Home 后系统没有生成悬浮小窗：当前浏览器不支持自动画中画（Edge 安卓版常见）。可在 系统设置 → 应用 → 特殊权限 → 画中画 里允许，或改用 Chrome 打开本页并「添加到主屏幕」。', 6200);
  } else {
    toast('若刚才按 Home 没出现悬浮小窗：请到 系统设置 → 应用 → 特殊权限 → 画中画 允许该浏览器，或改用 Chrome 安装本应用。全屏歌词还在，可直接再按 Home 重试。', 6200);
  }
}

function updateProgress() {
  const cur = audio.currentTime || 0;
  const dur = isFinite(audio.duration) ? audio.duration : (state.current ? state.current.duration : 0) || 0;
  $('#np-cur').textContent = fmtTime(cur);
  $('#np-dur').textContent = fmtTime(dur);
  const prog = $('#np-progress');
  if (Date.now() >= state.seekLock) {
    prog.value = dur ? String(Math.round(Math.min(1, cur / dur) * 1000)) : '0';
  }
  $('#mini-bar-fill').style.width = (dur ? Math.min(100, cur / dur * 100) : 0) + '%';
  syncLyric(false);
  if ('mediaSession' in navigator && dur && isFinite(dur) && Date.now() - lastPosStateAt > 900) {
    lastPosStateAt = Date.now();
    try { navigator.mediaSession.setPositionState({ duration: dur, playbackRate: 1, position: Math.min(cur, dur) }); }
    catch (e) { /* ignore */ }
  }
  // 播放中每 3 秒落一次盘：万一应用被系统侧滑/误操作关掉，重开最多损失 3 秒进度
  if (!audio.paused && Date.now() - lastAutoSaveAt > 3000) {
    lastAutoSaveAt = Date.now();
    saveSettings();
  }
  if (PIP.active) pipTick(false);
}
let lastPosStateAt = 0;
let lastAutoSaveAt = 0;

function setMode(mode) {
  state.mode = mode;
  updateModeUI();
  saveSettings();
}

function cycleMode() {
  const order = ['order', 'one', 'shuffle'];
  const next = order[(order.indexOf(state.mode) + 1) % order.length];
  setMode(next);
  const names = { order: '列表循环', one: '单曲循环', shuffle: '随机播放' };
  toast('播放顺序：' + names[next]);
}

function updateModeUI() {
  const icons = {
    order: '<svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M17 2l4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>',
    one: '<svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M17 2l4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/><text x="10.4" y="15.6" font-size="8" font-weight="700" fill="currentColor" stroke="none">1</text></svg>',
    shuffle: '<svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5"/><path d="M4 20L21 3"/><path d="M21 16v5h-5"/><path d="M15 15l6 6"/><path d="M4 4l5 5"/></svg>',
  };
  const names = { order: '列表循环', one: '单曲循环', shuffle: '随机播放' };
  const label = '播放顺序：' + (names[state.mode] || names.order);
  const svg = icons[state.mode] || icons.order;
  ['#np-mode', '#top-mode'].forEach((sel) => {
    const btn = $(sel);
    if (!btn) return;
    btn.innerHTML = svg;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.dataset.mode = state.mode;
  });
}

async function playSongById(id, queueIds, pos, opts = {}) {
  const song = state.byId.get(id);
  if (!song) { toast('歌曲不存在'); return; }
  // 用户直接点播某首歌：从插播队列里移除，避免播完又被插播重播一次
  if (!opts.fromInserted && state.insertedQueue.length) {
    const bi = state.insertedQueue.indexOf(id);
    if (bi >= 0) { state.insertedQueue.splice(bi, 1); }
  }
  if (queueIds && queueIds.length) state.queue = queueIds.slice();
  if (typeof pos === 'number' && pos >= 0 && pos < state.queue.length) state.queuePos = pos;
  else if (!opts.keepQueuePos && state.queue.length) {
    const i = state.queue.indexOf(id);
    if (i >= 0) state.queuePos = i;
    else { state.queue.push(id); state.queuePos = state.queue.length - 1; }
  }
  if (!state.queue.length) { state.queue = [id]; state.queuePos = 0; }
  const token = ++playToken;

  if (state.loadedId === id && audio.src) {
    state.current = song;
    state.lyricOffset = loadLyricOffset(id);
    updateNowPlayingUI(song);
    updateLyricToolUI();
    saveSettings();
    try { await audio.play(); } catch (e) { /* ignore */ }
    return;
  }

  let rec = null;
  try { rec = await dbGet('files', id); } catch (e) { rec = null; }
  if (token !== playToken) return;
  if (!rec || !rec.blob) {
    toast('音频文件缺失，请重新导入这首歌');
    return;
  }

  if (objUrls.audio) {
    try { URL.revokeObjectURL(objUrls.audio); } catch (e) { /* ignore */ }
    objUrls.audio = null;
  }
  objUrls.audio = URL.createObjectURL(rec.blob);

  state.current = song;
  state.loadedId = id;
  state.lyricIdx = -1;
  state.lyricOffset = loadLyricOffset(id);
  audio.src = objUrls.audio;
  try { audio.load(); } catch (e) { /* ignore */ }
  // 断点续播：元数据就绪后跳到上次播放位置
  if (opts.resumeSec && opts.resumeSec > 2) {
    const seekTo = Math.max(0, opts.resumeSec);
    const applySeek = () => {
      try {
        if (isFinite(audio.duration) && audio.duration > 0 && seekTo < audio.duration - 1) audio.currentTime = seekTo;
      } catch (e) { /* ignore */ }
    };
    if (audio.readyState >= 1) applySeek();
    else audio.addEventListener('loadedmetadata', applySeek, { once: true });
  }

  const lyr = await getLyrics(id);
  if (token !== playToken) return;
  setLyricsView(lyr);
  updateLyricToolUI();
  updateNowPlayingUI(song);
  $('#np-progress').value = '0';
  $('#np-cur').textContent = '0:00';
  $('#np-dur').textContent = fmtTime(song.duration || 0);
  saveSettings();
  if (EQ.ctx && EQ.ctx.state === 'suspended') { EQ.ctx.resume().catch(() => {}); }
  try { await audio.play(); } catch (e) {
    if (e && e.name === 'NotAllowedError') {
      toast(opts.resumeSec > 2 ? '已恢复上次播放位置，点一下播放键继续播放' : '请再点一次播放键开始播放');
    } else if (e && e.name !== 'AbortError') {
      toast('播放失败：' + ((e && e.message) || '格式不支持'));
    }
  }
}

function togglePlay() {
  if (!state.current) {
    if (!state.songs.length) { toast('还没有歌曲，先导入一些吧'); return; }
    const first = state.songs[0];
    playSongById(first.id, state.songs.map((s) => s.id), 0);
    return;
  }
  if (state.loadedId !== state.current.id || !audio.src) {
    const pos = state.queuePos >= 0 ? state.queuePos : 0;
    // 上次被关掉时没在播放但进度 >2 秒：这次手动点播放要从原进度继续
    const resumeSec = pendingResume && pendingResume.id === state.current.id ? pendingResume.pos : 0;
    pendingResume = null;
    playSongById(state.current.id, state.queue.length ? null : [state.current.id], pos, { resumeSec });
    return;
  }
  if (audio.paused) {
    audio.play().catch((e) => {
      if (e && e.name === 'NotAllowedError') toast('请再点一次播放键开始播放');
      else toast('播放失败：' + ((e && e.message) || ''));
    });
  } else {
    audio.pause();
  }
}

// 消费插播队列队首（有歌就直接播，主队列位置保持不变，播完继续原来的下一首）
function consumeInserted() {
  while (state.insertedQueue.length) {
    const id = state.insertedQueue.shift();
    if (!state.byId.has(id)) continue;
    saveSettings();
    playSongById(id, null, undefined, { fromInserted: true, keepQueuePos: true });
    return true;
  }
  return false;
}

function nextTrack(auto) {
  // 插播优先：无论列表循环 / 单曲循环 / 随机播放，下一首都先播插播队列里的歌
  if (consumeInserted()) return;
  if (!state.queue.length) {
    if (state.current) { audio.currentTime = 0; audio.play().catch(() => {}); }
    return;
  }
  if (auto && state.mode === 'one') {
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }
  let idx;
  if (state.mode === 'shuffle' && state.queue.length > 1) {
    do { idx = Math.floor(Math.random() * state.queue.length); } while (idx === state.queuePos);
    state.shuffleHistory.push(state.queuePos);
    if (state.shuffleHistory.length > 200) state.shuffleHistory.shift();
  } else {
    idx = (state.queuePos + 1) % state.queue.length;
  }
  playSongById(state.queue[idx], null, idx);
}

function prevTrack() {
  if (!state.queue.length) {
    if (state.current) { audio.currentTime = 0; }
    return;
  }
  if (state.loadedId && audio.currentTime > 3) {
    audio.currentTime = 0;
    return;
  }
  if (state.mode === 'shuffle' && state.shuffleHistory.length) {
    const idx = state.shuffleHistory.pop();
    if (idx >= 0 && idx < state.queue.length) { playSongById(state.queue[idx], null, idx); return; }
  }
  const idx = (state.queuePos - 1 + state.queue.length) % state.queue.length;
  playSongById(state.queue[idx], null, idx);
}

function onEnded() {
  if (state.insertedQueue.length && consumeInserted()) return;
  if (state.mode === 'one') {
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }
  nextTrack(true);
}

// ------------------------------------------------------------------ 均衡器（Web Audio，3 段）
const EQ = { ctx: null, src: null, filters: [], };

const EQ_BANDS = [
  { label: '低音 200Hz', freq: 200, type: 'lowshelf' },
  { label: '中音 1kHz', freq: 1000, type: 'peaking', q: 1 },
  { label: '高音 6kHz', freq: 6000, type: 'highshelf' },
];
const EQ_PRESETS = [
  { id: 'flat', name: '平直', gains: [0, 0, 0] },
  { id: 'pop', name: '流行', gains: [-2, 2, 3] },
  { id: 'rock', name: '摇滚', gains: [4, -1, 3] },
  { id: 'vocal', name: '人声', gains: [-3, 3, 1] },
  { id: 'bass', name: '低音', gains: [7, 1, 0] },
  { id: 'classical', name: '古典', gains: [3, 0, 3] },
];

function ensureEqGraph() {
  if (EQ.ctx) return true;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) { toast('此浏览器不支持均衡器'); return false; }
  try {
    EQ.ctx = new AC();
    EQ.src = EQ.ctx.createMediaElementSource(audio);
    EQ.filters = EQ_BANDS.map((b) => {
      const f = EQ.ctx.createBiquadFilter();
      f.type = b.type;
      f.frequency.value = b.freq;
      if (b.q) f.Q.value = b.q;
      f.gain.value = 0;
      return f;
    });
    EQ.src.connect(EQ.filters[0]);
    for (let i = 0; i < EQ.filters.length - 1; i++) EQ.filters[i].connect(EQ.filters[i + 1]);
    EQ.filters[EQ.filters.length - 1].connect(EQ.ctx.destination);
  } catch (e) {
    EQ.ctx = null;
    toast('均衡器初始化失败');
    return false;
  }
  return true;
}

function applyEqGains() {
  if (!EQ.ctx) return;
  const g = state.eq.enabled ? state.eq.gains : [0, 0, 0];
  EQ.filters.forEach((f, i) => {
    try { f.gain.value = Number(g[i]) || 0; } catch (e) { /* ignore */ }
  });
  if (EQ.ctx.state === 'suspended') EQ.ctx.resume().catch(() => {});
}

function signed(v) { v = Number(v) || 0; return (v > 0 ? '+' : '') + v; }

function renderEqUI() {
  $('#eq-enable').checked = !!state.eq.enabled;
  $('#eq-presets').innerHTML = EQ_PRESETS.map((p) =>
    '<button class="eq-chip' + (p.id === state.eq.preset ? ' active' : '') + '" data-preset="' + p.id + '" type="button">' + p.name + '</button>'
  ).join('');
  $('#eq-sliders').innerHTML = EQ_BANDS.map((b, i) =>
    '<div class="eq-band"><label>' + b.label + '</label>' +
    '<input type="range" min="-12" max="12" step="1" value="' + (Number(state.eq.gains[i]) || 0) + '" data-band="' + i + '">' +
    '<span class="eq-val" data-val="' + i + '">' + signed(state.eq.gains[i]) + '</span></div>'
  ).join('');
  $('#np-eq').classList.toggle('on', !!state.eq.enabled);
}

// ------------------------------------------------------------------ 弹窗（底部 sheet）
function openSheet(title) {
  clearTimeout(toastTimer);
  $('#toast').hidden = true;
  $('#sheet-title').textContent = title || '';
  const body = $('#sheet-body');
  body.innerHTML = '';
  body.onclick = null;
  body.onscroll = null;
  body.scrollTop = 0;
  $('#sheet').classList.remove('sheet-queue');
  $('#q-fabs').classList.remove('show');
  $('#sheet-mask').hidden = false;
  openLayer('sheet');
  updateFloatUI();
}

function closeSheet(fromBack) {
  const wasOpen = !$('#sheet-mask').hidden;
  $('#sheet-mask').hidden = true;
  $('#sheet').classList.remove('sheet-queue');
  const body = $('#sheet-body');
  body.innerHTML = '';
  body.onclick = null;
  body.onscroll = null;
  $('#q-fabs').classList.remove('show');
  if (wasOpen || navLayers.includes('sheet')) closeLayer('sheet', !!fromBack);
  updateFloatUI();
}

function confirmSheet(title, text, okText, onOk) {
  openSheet(title);
  const body = $('#sheet-body');
  body.innerHTML =
    '<div class="sheet-hint" style="padding:4px 6px 10px">' + esc(text) + '</div>' +
    '<div class="sheet-actions"><button class="cancel" id="cf-cancel" type="button">取消</button>' +
    '<button class="ok" id="cf-ok" type="button">' + esc(okText || '确定') + '</button></div>';
  $('#cf-cancel').onclick = () => closeSheet();
  $('#cf-ok').onclick = async () => { closeSheet(); try { await onOk(); } catch (e) { toast('操作失败：' + ((e && e.message) || e)); } };
}

// ------------------------------------------------------------------ 歌曲菜单
function openSongMenu(songId) {
  const song = state.byId.get(songId);
  if (!song) return;
  openSheet(song.title || '歌曲');
  const body = $('#sheet-body');
  const liked = state.liked.has(songId);
  body.innerHTML =
    '<button class="sheet-item" data-act="play" type="button"><span class="si-ico">▶</span><span>播放</span></button>' +
    '<button class="sheet-item" data-act="queue" type="button"><span class="si-ico">＋</span><span>插播（下一首播放）</span></button>' +
    '<button class="sheet-item" data-act="like" type="button"><span class="si-ico">' + (liked ? '💔' : '♥') + '</span><span>' + (liked ? '取消喜欢' : '喜欢（加入我喜欢的音乐）') + '</span></button>' +
    '<button class="sheet-item" data-act="addpl" type="button"><span class="si-ico">📁</span><span>添加到歌单</span></button>' +
    '<button class="sheet-item" data-act="lyrics" type="button"><span class="si-ico">🎤</span><span>查看歌词</span></button>' +
    '<button class="sheet-item" data-act="cover" type="button"><span class="si-ico">🖼</span><span>' + (song.hasCover ? '重新匹配封面（当前封面不对时用）' : '查找并设置封面') + '</span></button>' +
    '<button class="sheet-item danger" data-act="remove" type="button"><span class="si-ico">🗑</span><span>从曲库移除</span></button>';
  body.onclick = async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'play') {
      closeSheet();
      const list = (state.libList && state.libList.some((s) => s.id === songId)) ? state.libList : state.songs;
      const i = list.findIndex((s) => s.id === songId);
      playSongById(songId, list.map((s) => s.id), i >= 0 ? i : 0);
    } else if (act === 'queue') {
      queueNext(songId);
    } else if (act === 'like') {
      closeSheet();
      toggleLike(songId);
    } else if (act === 'addpl') {
      openAddToPlaylist(songId);
    } else if (act === 'lyrics') {
      closeSheet();
      const list = state.songs;
      const i = list.findIndex((s) => s.id === songId);
      playSongById(songId, list.map((s) => s.id), i >= 0 ? i : 0);
      state.npView = 'lyrics';
      openNP();
    } else if (act === 'cover') {
      closeSheet();
      refetchCover(songId);
    } else if (act === 'remove') {
      closeSheet();
      confirmSheet('从曲库移除', '确定从曲库中移除「' + (song.title || '') + '」吗？手机里的原始文件不会被删除。', '移除', () => removeSong(songId));
    }
  };
}

function queueNext(songId) {
  const song = state.byId.get(songId);
  if (!song) return;
  // 插播：只进独立的「下一首播放」队列，不打乱原歌单/播放列表顺序
  state.insertedQueue = state.insertedQueue.filter((x) => x !== songId);
  state.insertedQueue.push(songId);
  saveSettings();
  closeSheet();
  toast('已插播下一首：' + (song.title || '未知歌曲'), 2400);
}

// ------------------------------------------------------------------ 播放列表（当前播放队列）
// 全量显示主队列（不再截断 320 首）+ 顶部「接下来插播」区；列表内自带返回顶部 / 定位在播按钮
function qSheetScrollHandler() {
  const body = $('#sheet-body');
  const fabs = $('#q-fabs');
  if (!body || !fabs) return;
  fabs.classList.toggle('show', body.scrollTop > 140);
  const fc = $('#q-fab-cur');
  if (fc) fc.classList.toggle('no-cur', !state.current);
}

function qScrollToTop() {
  const body = $('#sheet-body');
  if (!body) return;
  try { body.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { body.scrollTop = 0; }
}

function qLocateCurrent(smooth) {
  const cur = state.current;
  if (!cur) { toast('还没有正在播放的歌曲'); return; }
  const body = $('#sheet-body');
  const listEl = $('#q-list');
  if (!body || !listEl) return;
  let row = Array.from($$('#q-list .song-row')).find((el) => el.dataset.id === cur.id);
  if (!row) row = Array.from($$('#q-insert .song-row')).find((el) => el.dataset.id === cur.id);
  if (!row) { toast('当前歌曲不在播放列表中'); return; }
  // 行使用了 content-visibility:auto：定位时临时全部布局，并按数值滚动
  listEl.classList.add('locating');
  const br = body.getBoundingClientRect();
  const rr = row.getBoundingClientRect();
  const raw = body.scrollTop + (rr.top - br.top) - Math.max(0, (body.clientHeight - rr.height) / 2);
  const maxTop = Math.max(0, body.scrollHeight - body.clientHeight);
  const want = Math.max(0, Math.min(raw, maxTop));
  try { body.scrollTo({ top: want, behavior: smooth ? 'smooth' : 'auto' }); }
  catch (e) { body.scrollTop = want; }
  row.classList.remove('locate-flash');
  void row.offsetWidth;
  row.classList.add('locate-flash');
  setTimeout(() => { listEl.classList.remove('locating'); }, 1800);
  setTimeout(() => {
    const r = Array.from($$('#sheet-body .song-row')).find((el) => el.dataset.id === cur.id);
    if (r) r.classList.remove('locate-flash');
  }, 2600);
  qSheetScrollHandler();
}

function openQueueSheet() {
  openSheet('播放列表');
  const sheet = $('#sheet');
  const body = $('#sheet-body');
  sheet.classList.add('sheet-queue');
  const items = [];
  state.queue.forEach((id, qi) => {
    const s = state.byId.get(id);
    if (s) items.push({ id: id, song: s, qi: qi });
  });
  const curId = state.current ? state.current.id : null;
  const insItems = [];
  state.insertedQueue.forEach((id) => {
    const s = state.byId.get(id);
    if (s) insItems.push({ id: id, song: s });
  });
  if (!items.length && !insItems.length) {
    body.innerHTML = '<div class="sheet-hint" style="padding:22px 8px;text-align:center">播放列表还是空的。<br>在曲库里点一首歌开始播放吧。</div>';
    return;
  }
  $('#sheet-title').textContent = '播放列表 · ' + items.length + ' 首' + (insItems.length ? '（插播 ' + insItems.length + ' 首）' : '');
  const curIdx = items.findIndex((it) => it.id === curId);
  const headHtml = state.current
    ? '<div class="sheet-hint q-head">正在播放：' + (curIdx >= 0 ? '第 ' + (curIdx + 1) + ' 首 · ' : '') + esc(state.current.title || '') + '</div>'
    : '';
  const insHtml = insItems.length
    ? '<div class="q-insert" id="q-insert">' +
        '<div class="q-insert-head"><span>接下来插播</span><span class="q-ins-badge">' + insItems.length + ' 首</span></div>' +
        insItems.map((it) => songRowHtml(it.song, -1, { noMore: true, playing: it.id === curId })).join('') +
      '</div>'
    : '';
  body.innerHTML = headHtml + insHtml +
    '<div class="q-list" id="q-list">' +
      items.map((it) => songRowHtml(it.song, it.qi, { noMore: true, playing: it.id === curId })).join('') +
    '</div>';
  // 插播行左侧序号替换成「插」标签
  $$('#q-insert .s-idx').forEach((el) => { el.innerHTML = '<span class="q-ins-tag">插</span>'; });
  applyCovers(body);
  body.onscroll = qSheetScrollHandler;
  body.onclick = (e) => {
    const row = e.target.closest('.song-row');
    if (!row) return;
    const id = row.dataset.id;
    if (row.closest('#q-insert')) {
      // 直接播放插播曲目（从插播队列移出，原列表位置不变）
      closeSheet();
      playSongById(id, null, undefined, {});
      return;
    }
    const it = items.find((x) => x.id === id);
    if (!it) return;
    closeSheet();
    playSongById(it.id, null, it.qi);
  };
  qSheetScrollHandler();
  // 初次打开：把当前在播歌曲定位到列表中间
  setTimeout(() => { try { qLocateCurrent(false); } catch (e) { /* ignore */ } }, 40);
}

// ------------------------------------------------------------------ 歌单操作
function askPlaylistName(pl, presetSongIds) {
  const isNew = !pl;
  openSheet(isNew ? '新建歌单' : '重命名歌单');
  const body = $('#sheet-body');
  const preset = presetSongIds == null ? [] : (Array.isArray(presetSongIds) ? presetSongIds.slice() : [presetSongIds]);
  const defName = isNew ? '我的歌单 ' + (state.playlists.length + 1) : (pl.name || '');
  body.innerHTML =
    '<input id="pl-name-inp" class="sheet-input" maxlength="30" placeholder="歌单名称" value="' + esc(defName) + '">' +
    (isNew && preset.length > 1
      ? '<div class="sheet-hint" style="padding:0 4px 8px">将同时把已选的 ' + preset.length + ' 首歌加入新歌单</div>'
      : '') +
    '<div class="sheet-actions"><button class="cancel" id="pl-name-cancel" type="button">取消</button>' +
    '<button class="ok" id="pl-name-ok" type="button">确定</button></div>';
  const inp = $('#pl-name-inp');
  setTimeout(() => { try { inp.focus(); inp.select(); } catch (e) { /* ignore */ } }, 60);
  const submit = async () => {
    const name = inp.value.trim();
    if (!name) { toast('请输入歌单名称'); return; }
    if (isNew) {
      const rec = {
        id: 'pl_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        name: name,
        songIds: preset,
        createdAt: Date.now(),
      };
      await dbPut('playlists', rec);
      await reloadPlaylists();
      renderPlaylists();
      closeSheet();
      if (preset.length > 1) {
        toast('已新建歌单「' + name + '」并添加 ' + preset.length + ' 首', 2800);
        exitSelectMode(true);
      } else {
        toast('已创建歌单');
      }
    } else {
      pl.name = name;
      await dbPut('playlists', pl);
      await reloadPlaylists();
      renderPlaylists();
      closeSheet();
      toast('已重命名');
    }
  };
  $('#pl-name-ok').onclick = submit;
  $('#pl-name-cancel').onclick = () => closeSheet();
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
}

function openAddToPlaylist(songIds) {
  const raw = Array.isArray(songIds) ? songIds : [songIds];
  const ids = raw.filter((id) => state.byId.has(id));
  if (!ids.length) { toast('请先选择要加入歌单的歌曲'); return; }
  const multi = ids.length > 1;
  openSheet(multi ? '添加 ' + ids.length + ' 首到歌单' : '添加到歌单');
  const body = $('#sheet-body');
  body.innerHTML =
    '<div class="sheet-list">' +
      (state.playlists.length
        ? state.playlists.map((p) => (
            '<button class="sheet-item" data-pid="' + esc(p.id) + '" type="button">' +
              '<span class="si-ico">🎵</span><span>' + esc(p.name) + '</span>' +
              '<span class="si-sub">' + (p.songIds || []).length + ' 首</span></button>'
          )).join('')
        : '<div class="sheet-hint" style="padding:10px 6px">还没有歌单，先新建一个吧。</div>') +
    '</div>' +
    '<button class="sheet-item" id="add-new-pl" type="button"><span class="si-ico">＋</span><span>' + (multi ? '新建歌单并添加这 ' + ids.length + ' 首' : '新建歌单并添加') + '</span></button>';
  body.onclick = async (e) => {
    if (e.target.closest('#add-new-pl')) { askPlaylistName(null, ids); return; }
    const b = e.target.closest('[data-pid]');
    if (!b) return;
    const pl = state.playlists.find((p) => p.id === b.dataset.pid);
    if (!pl) return;
    pl.songIds = pl.songIds || [];
    let added = 0, dup = 0;
    ids.forEach((id) => {
      if (pl.songIds.includes(id)) { dup++; return; }
      pl.songIds.push(id);
      added++;
    });
    if (added) await dbPut('playlists', pl);
    await reloadPlaylists();
    renderPlaylists();
    closeSheet();
    if (multi) {
      if (!added) toast('这 ' + ids.length + ' 首都已经在「' + pl.name + '」里了');
      else toast('已添加 ' + added + ' 首到「' + pl.name + '」' + (dup ? '（' + dup + ' 首原本就在歌单里）' : ''), 2800);
      exitSelectMode(true);
    } else {
      if (!added) toast('这首歌已在歌单里');
      else toast('已添加到「' + pl.name + '」');
    }
  };
}

async function openPlaylist(id) {
  const pl = state.playlists.find((p) => p.id === id);
  if (!pl) return;
  const songs = (pl.songIds || []).map((sid) => state.byId.get(sid)).filter(Boolean);
  openSheet(pl.name);
  const body = $('#sheet-body');
  body.innerHTML =
    '<div class="pld-tools">' +
      '<button class="btn-primary small" id="pld-play" type="button">▶ 播放全部</button>' +
      '<button class="btn-ghost small" id="pld-rename" type="button">重命名</button>' +
      '<button class="btn-ghost small danger" id="pld-del" type="button">删除歌单</button>' +
    '</div>' +
    '<div class="sheet-list" id="pld-list">' +
      (songs.length
        ? songs.map((s, i) => songRowHtml(s, i, { remove: true })).join('')
        : '<div class="sheet-hint" style="padding:22px 8px;text-align:center">歌单里还没有歌曲。<br>在曲库里点歌曲右侧的 ⋮ →「添加到歌单」。</div>') +
    '</div>';
  applyCovers(body);
  body.onclick = async (e) => {
    if (e.target.closest('#pld-play')) {
      if (!songs.length) { toast('歌单是空的'); return; }
      closeSheet();
      playSongById(songs[0].id, songs.map((s) => s.id), 0);
      return;
    }
    if (e.target.closest('#pld-rename')) { askPlaylistName(pl); return; }
    if (e.target.closest('#pld-del')) {
      confirmSheet('删除歌单', '确定删除「' + pl.name + '」吗？歌单里的歌曲不会被删除。', '删除', async () => {
        await dbDel('playlists', pl.id);
        await reloadPlaylists();
        renderPlaylists();
        toast('已删除歌单');
      });
      return;
    }
    const row = e.target.closest('.song-row');
    if (!row) return;
    const sid = row.dataset.id;
    if (e.target.closest('.s-remove')) {
      pl.songIds = (pl.songIds || []).filter((x) => x !== sid);
      await dbPut('playlists', pl);
      await reloadPlaylists();
      renderPlaylists();
      openPlaylist(pl.id);
      toast('已移出歌单');
      return;
    }
    const i = songs.findIndex((s) => s.id === sid);
    closeSheet();
    playSongById(sid, songs.map((s) => s.id), i >= 0 ? i : 0);
  };
}

// ------------------------------------------------------------------ 我喜欢的音乐
function openLiked() {
  const songs = likedSongs();
  openSheet('我喜欢的音乐');
  const body = $('#sheet-body');
  const curId = state.current ? state.current.id : null;
  body.innerHTML =
    '<div class="pld-tools">' +
      '<button class="btn-primary small" id="liked-play" type="button">▶ 播放全部</button>' +
      '<button class="btn-ghost small" id="liked-clear" type="button">清空喜欢</button>' +
    '</div>' +
    '<div class="sheet-list" id="liked-list">' +
      (songs.length
        ? songs.map((s, i) => songRowHtml(s, i, { remove: true, playing: s.id === curId })).join('')
        : '<div class="sheet-hint" style="padding:22px 8px;text-align:center">还没有喜欢的歌曲。<br>点底部播放条或歌曲菜单里的 ♥ 就能收藏到这里。</div>') +
    '</div>';
  applyCovers(body);
  body.onclick = async (e) => {
    if (e.target.closest('#liked-play')) {
      if (!songs.length) { toast('还没有喜欢的歌曲'); return; }
      closeSheet();
      playSongById(songs[0].id, songs.map((s) => s.id), 0);
      return;
    }
    if (e.target.closest('#liked-clear')) {
      if (!songs.length) return;
      confirmSheet('清空喜欢', '确定清空「我喜欢的音乐」里的 ' + songs.length + ' 首歌吗？（只取消喜欢，不会删除歌曲）', '清空', async () => {
        state.liked.clear();
        saveLiked();
        updateLikeUI();
        renderPlaylists();
        toast('已清空喜欢');
      });
      return;
    }
    const row = e.target.closest('.song-row');
    if (!row) return;
    const sid = row.dataset.id;
    if (e.target.closest('.s-remove')) {
      toggleLike(sid, false);
      openLiked();
      return;
    }
    const i = songs.findIndex((s) => s.id === sid);
    closeSheet();
    playSongById(sid, songs.map((s) => s.id), i >= 0 ? i : 0);
  };
}

// ------------------------------------------------------------------ 移除 / 清空
async function removeSong(songId) {
  await dbDel('songs', songId);
  await dbDel('files', songId);
  await dbDel('covers', songId);
  await dbDel('lyrics', songId);
  state.byId.delete(songId);
  state.songs = state.songs.filter((s) => s.id !== songId);
  const cached = state.coverCache.get(songId);
  if (cached) { try { URL.revokeObjectURL(cached); } catch (e) { /* ignore */ } state.coverCache.delete(songId); }

  for (const pl of state.playlists) {
    if (pl.songIds && pl.songIds.includes(songId)) {
      pl.songIds = pl.songIds.filter((x) => x !== songId);
      await dbPut('playlists', pl);
    }
  }
  await reloadPlaylists();
  if (state.liked.delete(songId)) saveLiked();

  const qi = state.queue.indexOf(songId);
  if (qi >= 0) {
    state.queue.splice(qi, 1);
    if (state.queuePos >= qi) state.queuePos = Math.max(0, state.queuePos - 1);
  }
  if (state.current && state.current.id === songId) {
    try { audio.pause(); } catch (e) { /* ignore */ }
    audio.removeAttribute('src');
    try { audio.load(); } catch (e) { /* ignore */ }
    if (objUrls.audio) { try { URL.revokeObjectURL(objUrls.audio); } catch (e) { /* ignore */ } objUrls.audio = null; }
    state.current = null;
    state.loadedId = null;
    setMiniVisible(false);
    closeNP();
    updatePlayIcons();
  }
  refreshAll();
  saveSettings();
  toast('已从曲库移除');
}

async function clearAllData() {
  try { audio.pause(); } catch (e) { /* ignore */ }
  audio.removeAttribute('src');
  try { audio.load(); } catch (e) { /* ignore */ }
  if (objUrls.audio) { try { URL.revokeObjectURL(objUrls.audio); } catch (e) { /* ignore */ } objUrls.audio = null; }
  state.current = null;
  state.loadedId = null;
  state.queue = [];
  state.queuePos = -1;
  state.shuffleHistory = [];
  for (const u of state.coverCache.values()) { try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ } }
  state.coverCache.clear();
  await dbBulkDel('songs', (await dbGetAll('songs')).map((s) => s.id));
  await dbBulkDel('files', (await dbGetAll('files')).map((s) => s.id));
  await dbBulkDel('covers', (await dbGetAll('covers')).map((s) => s.id));
  await dbBulkDel('lyrics', (await dbGetAll('lyrics')).map((s) => s.id));
  await dbBulkDel('playlists', (await dbGetAll('playlists')).map((s) => s.id));
  await dbClear('kv');
  state.liked.clear();
  saveLiked();
  state.selectMode = false;
  state.selected.clear();
  state.coverFailed.clear();
  state.coverAutoDone = false;
  await reloadSongs();
  await reloadPlaylists();
  setMiniVisible(false);
  closeNP();
  refreshAll();
  updatePlayIcons();
  updateFloatUI();
  syncWakeLock();
  saveSettings();
  toast('已清空全部数据');
}

// ------------------------------------------------------------------ 导入
function normItem(it) {
  if (it && it.file) return { file: it.file, path: it.path || it.file.webkitRelativePath || it.file.name };
  return { file: it, path: it.webkitRelativePath || it.name };
}

function probeDuration(file) {
  return new Promise((resolve) => {
    let done = false;
    let url = '';
    let timer = 0;
    const finish = (d) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (url) URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
      resolve(isFinite(d) && d > 0 ? d : 0);
    };
    try {
      url = URL.createObjectURL(file);
      const a = new Audio();
      a.preload = 'metadata';
      a.onloadedmetadata = () => finish(a.duration);
      a.onerror = () => finish(0);
      timer = setTimeout(() => finish(0), 4000);
      a.src = url;
    } catch (e) { finish(0); }
  });
}

async function processAudio(it, lrcByPath, lrcByBase) {
  const file = it.file;
  const path = it.path;
  const id = path;
  const existing = state.byId.get(id);
  if (existing && existing.size === file.size && existing.lastModified === file.lastModified) return 'skip';

  const meta = await parseAudioFile(file, path);
  let duration = meta.duration;
  if (!duration || !isFinite(duration) || duration <= 0) duration = await probeDuration(file);

  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
  const bn = baseName(path);
  const lrcFile = lrcByPath.get((dir + bn).toLowerCase()) || lrcByBase.get(bn.toLowerCase());
  let lyricRec = null;
  if (lrcFile) {
    try {
      const text = await lrcFile.text();
      const lines = parseLrc(text);
      if (lines.length) lyricRec = { id: id, lines: lines };
      else if (text.trim()) lyricRec = { id: id, text: text.trim() };
    } catch (e) { /* ignore */ }
  } else if (meta.lyrics) {
    const lines = parseLrc(meta.lyrics);
    if (lines.length) lyricRec = { id: id, lines: lines };
    else if (String(meta.lyrics).trim()) lyricRec = { id: id, text: String(meta.lyrics).trim() };
  }

  const song = {
    id: id,
    path: path,
    fileName: file.name,
    title: String(meta.title || '').trim() || bn || file.name,
    artist: String(meta.artist || '').trim(),
    album: String(meta.album || '').trim(),
    track: meta.track || 0,
    year: meta.year || '',
    duration: duration || 0,
    size: file.size,
    lastModified: file.lastModified || 0,
    addedAt: existing && existing.addedAt ? existing.addedAt : Date.now(),
    hasCover: !!meta.cover,
    hasLyrics: !!lyricRec,
  };

  await dbPut('files', { id: id, blob: file });
  if (meta.cover) await dbPut('covers', { id: id, blob: meta.cover });
  else if (existing) await dbDel('covers', id);
  if (lyricRec) await dbPut('lyrics', lyricRec);
  else if (existing) await dbDel('lyrics', id);
  await dbPut('songs', song);

  song._s = buildSearchText(song);
  state.byId.set(id, song);
  return 'added';
}

async function importFileList(rawItems) {
  if (state.importing) { toast('正在导入中，请稍候'); return; }
  const items = (rawItems || []).map(normItem);
  const audios = [];
  const lrcByPath = new Map();
  const lrcByBase = new Map();
  for (const it of items) {
    if (isAudioFile(it.path)) { audios.push(it); continue; }
    if (isLrcFile(it.path)) {
      const dir = it.path.includes('/') ? it.path.slice(0, it.path.lastIndexOf('/') + 1) : '';
      const bn = baseName(it.path).toLowerCase();
      lrcByPath.set((dir + bn).toLowerCase(), it.file);
      if (!lrcByBase.has(bn)) lrcByBase.set(bn, it.file);
    }
  }
  if (!audios.length) {
    toast('没有找到音频文件（支持 flac / mp3 / m4a / wav / ogg / opus）');
    return;
  }

  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      const total = audios.reduce((a, it) => a + (it.file.size || 0), 0);
      const remain = (est.quota || 0) - (est.usage || 0);
      if (remain > 0 && total > remain) {
        toast('所选歌曲约 ' + fmtSize(total) + '，剩余空间约 ' + fmtSize(remain) + '，可能放不下', 3600);
      }
    }
  } catch (e) { /* ignore */ }

  state.importing = true;
  state.importCancel = false;
  const total = audios.length;
  let done = 0, added = 0, skipped = 0, failed = 0;
  $('#imp-bar-fill').style.width = '0%';
  $('#imp-title').textContent = '正在导入 0/' + total;
  $('#imp-detail').textContent = '准备中…';
  $('#imp-mask').hidden = false;

  const queue = audios.slice();
  const worker = async () => {
    while (queue.length && !state.importCancel) {
      const it = queue.shift();
      try {
        const r = await processAudio(it, lrcByPath, lrcByBase);
        if (r === 'added') added++; else if (r === 'skip') skipped++;
      } catch (e) {
        if (e && (e.name === 'QuotaExceededError' || /quota/i.test(String(e && e.message)))) {
          failed++;
          state.importCancel = true;
          toast('浏览器存储空间不足，导入已停止', 3200);
        } else {
          failed++;
          console.warn('导入失败：', it.path, e);
        }
      }
      done++;
      const pct = Math.round(done / total * 100);
      $('#imp-bar-fill').style.width = pct + '%';
      $('#imp-title').textContent = '正在导入 ' + done + '/' + total;
      $('#imp-detail').textContent = (it.file && it.file.name ? it.file.name : '') + (failed ? '（失败 ' + failed + '）' : '');
    }
  };

  try {
    await Promise.all([worker(), worker(), worker()]);
  } finally {
    state.importing = false;
    $('#imp-mask').hidden = true;
    await reloadSongs();
    refreshAll();
    saveSettings();
    const msg = '导入完成：新增 ' + added + ' 首' +
      (skipped ? '，跳过 ' + skipped + ' 首' : '') +
      (failed ? '，失败 ' + failed + ' 首' : '') +
      (state.importCancel ? '（已停止）' : '');
    toast(msg, 3600);
  }
}

// 目录选择（Chromium：File System Access API，支持递归）
async function walkDirHandle(dirHandle, prefix, out) {
  try {
    for await (const entry of dirHandle.values()) {
      if (!entry || !entry.name || entry.name.startsWith('.')) continue;
      const path = prefix + '/' + entry.name;
      if (entry.kind === 'file') {
        try { out.push({ file: await entry.getFile(), path: path }); } catch (e) { /* 跳过无权限文件 */ }
      } else if (entry.kind === 'directory') {
        await walkDirHandle(entry, path, out);
      }
    }
  } catch (e) { /* 目录不可读时忽略 */ }
}

async function pickFolder() {
  if (window.showDirectoryPicker) {
    try {
      const dir = await window.showDirectoryPicker();
      const out = [];
      await walkDirHandle(dir, dir.name || '音乐', out);
      if (!out.length) { toast('文件夹里没有找到音频文件'); return; }
      importFileList(out);
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      // 其它错误（如权限/环境不支持）回退到 input
    }
  }
  $('#inp-dir').value = '';
  $('#inp-dir').click();
}

function pickFiles() {
  $('#inp-files').value = '';
  $('#inp-files').click();
}

function pickZip() {
  $('#inp-zip').value = '';
  $('#inp-zip').click();
}

// 从 ZIP 压缩包导入（歌曲 + 同名 .lrc 歌词；音频条目建议为「仅存储」不压缩）
async function importZipFile(file) {
  if (!file) return;
  if (state.importing) { toast('正在导入中，请稍候'); return; }
  if (!/\.zip$/i.test(file.name || '')) { toast('请选择 .zip 压缩包'); return; }

  $('#imp-bar-fill').style.width = '0%';
  $('#imp-title').textContent = '正在读取压缩包…';
  $('#imp-detail').textContent = file.name;
  $('#imp-mask').hidden = false;

  let entries = [];
  try {
    entries = await listZipEntries(file);
  } catch (e) {
    $('#imp-mask').hidden = true;
    toast('读取压缩包失败：' + ((e && e.message) || '不是有效的 ZIP 文件'), 3200);
    return;
  }

  const prefix = (file.name || 'pack').replace(/\.zip$/i, '') + '/';
  const items = [];
  let skippedBig = 0;
  const totalEntries = entries.length;
  let idx = 0;
  for (const en of entries) {
    idx++;
    if (idx % 40 === 0) {
      $('#imp-title').textContent = '正在解包 ' + idx + '/' + totalEntries;
      $('#imp-detail').textContent = en.name;
    }
    if (en.isDir) continue;
    const rawName = String(en.name || '').replace(/\\/g, '/');
    const base = rawName.slice(rawName.lastIndexOf('/') + 1);
    if (!base || base.startsWith('.') || rawName.includes('__MACOSX/')) continue;
    const path = prefix + rawName;
    const mkFile = (blob) => new File([blob], base, { type: '', lastModified: en.lastModified || Date.now() });

    if (isLrcFile(path)) {
      try {
        const blob = await zipEntryBlob(file, en);
        items.push({ file: mkFile(blob), path });
      } catch (e) { /* 单个歌词失败不影响整体 */ }
      continue;
    }
    if (!isAudioFile(path)) continue;
    if (en.method === 0) {
      // 仅存储：直接切片引用，不占内存、不额外复制
      const blob = file.slice(en.dataStart, en.dataStart + en.compSize);
      items.push({ file: mkFile(blob), path });
    } else {
      // 压缩条目：需解压到内存，过大的跳过
      if (en.size > 300 * 1024 * 1024) { skippedBig++; continue; }
      try {
        const blob = await zipEntryBlob(file, en);
        items.push({ file: mkFile(blob), path });
      } catch (e) { skippedBig++; }
    }
  }
  $('#imp-mask').hidden = true;

  if (!items.some((it) => isAudioFile(it.path))) {
    toast('压缩包里没有找到音频文件（支持 flac / mp3 / m4a / wav / ogg / opus）', 3200);
    return;
  }
  if (skippedBig) toast('有 ' + skippedBig + ' 首因压缩包体积限制被跳过，建议用「不压缩」方式打包', 3600);
  await importFileList(items);
}

function openImportSheet() {
  openSheet('导入歌曲');
  const body = $('#sheet-body');
  body.innerHTML =
    '<button class="sheet-item" id="imp-pick-zip" type="button"><span class="si-ico">🗜️</span><span>导入打包文件（.zip，歌曲与歌词一起）</span></button>' +
    '<button class="sheet-item" id="imp-pick-files" type="button"><span class="si-ico">🎵</span><span>选择歌曲文件（可多选）</span></button>' +
    '<button class="sheet-item" id="imp-pick-folder" type="button"><span class="si-ico">📁</span><span>选择整个文件夹（含子目录、同名 .lrc 歌词）</span></button>' +
    '<div class="sheet-hint" style="padding-top:4px">导入后歌曲会复制到浏览器存储里，离线可播；封面与歌词自动从文件里读取，同名 .lrc 歌词文件放在歌曲旁边即可。ZIP 包可一次导入多首，歌词放在歌曲同一目录、同名即可。</div>';
  body.onclick = (e) => {
    if (e.target.closest('#imp-pick-zip')) { closeSheet(); pickZip(); }
    else if (e.target.closest('#imp-pick-files')) { closeSheet(); pickFiles(); }
    else if (e.target.closest('#imp-pick-folder')) { closeSheet(); pickFolder(); }
  };
}

// ------------------------------------------------------------------ 导出歌单
function exportPlaylists() {
  if (!state.playlists.length) { toast('还没有歌单可以导出'); return; }
  const data = {
    app: 'dhh-pwa',
    version: 1,
    exportedAt: new Date().toISOString(),
    playlists: state.playlists.map((p) => ({
      name: p.name,
      songIds: p.songIds || [],
      songTitles: (p.songIds || []).map((id) => (state.byId.get(id) || {}).title || ''),
    })),
  };
  try {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'dhh-playlists-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 3000);
    toast('已导出歌单文件');
  } catch (e) { toast('导出失败'); }
}

// ------------------------------------------------------------------ 全屏播放页
function setNpView(view) {
  state.npView = view === 'lyrics' ? 'lyrics' : 'art';
  $('#np-art').hidden = state.npView !== 'art';
  $('#np-lyrics').hidden = state.npView !== 'lyrics';
  $('#np-view').classList.toggle('on', state.npView === 'lyrics');
  const tools = $('#np-lyric-tools');
  if (tools) tools.hidden = state.npView !== 'lyrics';
  if (state.npView === 'lyrics') {
    state.userScrollUntil = 0;
    setTimeout(() => syncLyric(true), 50);
  } else {
    updateNpPreview();
  }
  updateLyricToolUI();
  saveSettings();
}

function openNP() {
  const np = $('#np');
  np.hidden = false;
  np.classList.remove('open');
  void np.offsetWidth;
  np.classList.add('open');
  openLayer('np');
  setNpView(state.npView);
  updateFabs();
  updateFloatUI();
}

function closeNP(fromBack) {
  const wasOpen = !$('#np').hidden;
  $('#np').classList.remove('open');
  $('#np').hidden = true;
  if (wasOpen || navLayers.includes('np')) closeLayer('np', !!fromBack);
  updateFabs();
  updateFloatUI();
}

// ------------------------------------------------------------------ 音源解锁（iOS 要求用户手势内启动过 audio）
const SILENT_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAYpHqAAIARCwAAABkYXRhBAAAAAAA';
function unlockAudioOnce() {
  if (state.audioUnlocked) return;
  state.audioUnlocked = true;
  if (state.loadedId || state.current) return;
  try {
    audio.src = SILENT_WAV;
    const p = audio.play();
    if (p && p.then) {
      p.then(() => {
        setTimeout(() => {
          if (audio.src === SILENT_WAV && !state.loadedId) {
            try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (e) { /* ignore */ }
          }
        }, 350);
      }).catch(() => {});
    }
  } catch (e) { /* ignore */ }
}

// ------------------------------------------------------------------ 安装 / Service Worker
function isStandalone() {
  return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
}

function updateInstallCard() {
  const card = $('#install-card');
  if (isStandalone()) { card.hidden = true; return; }
  if (state.installEvt) { card.hidden = false; return; }
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) {
    card.hidden = false;
    const hint = card.querySelector('.hint');
    if (hint) hint.innerHTML = '用 Safari 打开本页 → 点底部「分享」按钮 → 选择「添加到主屏幕」，以后即可像 App 一样全屏离线使用。';
    const btn = $('#btn-install');
    if (btn) btn.hidden = true;
  }
}

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  try {
    navigator.serviceWorker.register('./sw.js').then((reg) => { state.swReg = reg; }).catch((e) => console.warn('SW 注册失败', e));
  } catch (e) { /* ignore */ }
}

// ------------------------------------------------------------------ 事件绑定
function bindEvents() {
  // 标签栏
  $$('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => activateTab(btn.dataset.tab));
  });

  // 顶部播放顺序
  $('#top-mode').addEventListener('click', cycleMode);

  // 主视图滚动：显示/隐藏悬浮按钮
  $('#view').addEventListener('scroll', updateFabs, { passive: true });
  $('#fab-top').addEventListener('click', scrollToTop);
  $('#fab-cur').addEventListener('click', jumpToCurrent);
  // 播放列表 sheet 内的悬浮按钮（返回顶部 / 定位在播歌曲）
  $('#q-fab-top').addEventListener('click', qScrollToTop);
  $('#q-fab-cur').addEventListener('click', () => qLocateCurrent(true));
  // 手机返回键：逐层关闭播放页 / 弹窗 / 标签页 / 多选，主页交还给系统（退出或切后台）
  window.addEventListener('popstate', handlePopState);

  // 曲库工具
  $('#lib-search').addEventListener('input', (e) => {
    state.libQuery = e.target.value;
    state.libLimit = 120;
    renderLibrary();
  });
  $('#lib-sort').addEventListener('change', (e) => {
    state.libSort = e.target.value;
    renderLibrary();
  });
  // 曲库多选：进入 / 全选（取消全选）/ 取消（退出并清空已选）/ 批量加入歌单
  $('#btn-select').addEventListener('click', enterSelectMode);
  $('#sel-all').addEventListener('click', toggleSelectAll);
  $('#sel-cancel').addEventListener('click', () => exitSelectMode(false));
  $('#sel-add').addEventListener('click', () => {
    if (!state.selected.size) { toast('请先勾选要加入歌单的歌曲'); return; }
    openAddToPlaylist(Array.from(state.selected));
  });

  // 曲库列表点击
  $('#song-list').addEventListener('click', (e) => {
    if (e.target.closest('#lib-more')) { state.libLimit += 200; renderLibrary(); return; }
    const row = e.target.closest('.song-row');
    if (!row) return;
    if (state.selectMode) { toggleSelectSong(row.dataset.id); return; }
    const more = e.target.closest('.s-more');
    if (more) { openSongMenu(row.dataset.id); return; }
    const list = state.libList || state.songs;
    const i = list.findIndex((s) => s.id === row.dataset.id);
    playSongById(row.dataset.id, list.map((s) => s.id), i >= 0 ? i : 0);
  });

  // 搜索
  let searchTimer = 0;
  $('#global-search').addEventListener('input', (e) => {
    const v = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.searchQuery = v; renderSearch(); }, 160);
  });
  $('#search-results').addEventListener('click', (e) => {
    const more = e.target.closest('.s-more');
    const row = e.target.closest('.song-row');
    if (!row) return;
    if (more) { openSongMenu(row.dataset.id); return; }
    const list = state.searchList || [];
    const i = list.findIndex((s) => s.id === row.dataset.id);
    playSongById(row.dataset.id, list.map((s) => s.id), i >= 0 ? i : 0);
  });

  // 导入入口
  $('#btn-import-top').addEventListener('click', openImportSheet);
  $('#empty-import-files').addEventListener('click', pickFiles);
  $('#empty-import-folder').addEventListener('click', pickFolder);
  $('#set-import-files').addEventListener('click', pickFiles);
  $('#set-import-folder').addEventListener('click', pickFolder);
  if ($('#set-import-zip')) $('#set-import-zip').addEventListener('click', pickZip);
  if ($('#empty-import-zip')) $('#empty-import-zip').addEventListener('click', pickZip);
  $('#inp-zip').addEventListener('change', (e) => {
    const f = (e.target.files || [])[0];
    e.target.value = '';
    if (f) importZipFile(f);
  });
  $('#inp-files').addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length) importFileList(files);
  });
  $('#inp-dir').addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length) importFileList(files);
  });
  $('#inp-lyric').addEventListener('change', (e) => {
    const f = (e.target.files || [])[0];
    e.target.value = '';
    if (f) importLyricFile(f);
  });
  $('#imp-cancel').addEventListener('click', () => {
    state.importCancel = true;
    $('#imp-detail').textContent = '正在停止…';
  });

  // 歌单
  $('#btn-pl-new').addEventListener('click', () => askPlaylistName(null));
  $('#pl-list').addEventListener('click', (e) => {
    if (e.target.closest('.pl-liked-item')) { openLiked(); return; }
    const item = e.target.closest('.pl-item');
    if (item) openPlaylist(item.dataset.id);
  });

  // 设置
  $('#set-export').addEventListener('click', exportPlaylists);
  $('#set-clear').addEventListener('click', () => {
    confirmSheet('清空全部数据', '这会删除已导入的全部歌曲、封面、歌词和歌单（手机里的原始音频文件不会被删除）。确定继续吗？', '清空', clearAllData);
  });
  // 抓取封面
  $('#cover-auto').addEventListener('change', (e) => {
    state.coverAuto = !!e.target.checked;
    saveSettings();
    if (state.coverAuto) maybeAutoFetchCovers();
    updateCoverUI();
  });
  $('#cover-fetch').addEventListener('click', () => runCoverFetch(false, true));
  $('#cover-retry').addEventListener('click', () => runCoverFetch(true, true));
  $('#cover-stop').addEventListener('click', () => {
    state.coverCancel = true;
    $('#cover-prog-n').textContent = '停止中…';
    $('#cover-stop').disabled = true;
  });
  // 网络恢复 / 类型变化时更新网络显示并触发自动抓取
  window.addEventListener('online', () => { updateCoverUI(); maybeAutoFetchCovers(); });
  window.addEventListener('offline', updateCoverUI);
  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (conn && conn.addEventListener) conn.addEventListener('change', () => { updateCoverUI(); maybeAutoFetchCovers(); });

  // 悬浮歌词
  $('#fl-enable').addEventListener('change', (e) => setFloatOn(e.target.checked));
  $('#fl-lock').addEventListener('change', (e) => setFloatLocked(e.target.checked));
  $('#fl-wake').addEventListener('change', (e) => setFloatWake(e.target.checked));
  $('#fl-reset').addEventListener('click', () => {
    state.floatPos = null;
    floatApplyPos();
    saveSettings();
    toast('已重置悬浮歌词位置');
  });
  $('#fl-style-reset').addEventListener('click', () => {
    state.floatStyle = Object.assign({}, DEFAULT_FLOAT_STYLE);
    applyFloatStyle();
    saveSettings();
    toast('已恢复默认歌词样式');
  });
  $('#fl-size').addEventListener('input', (e) => {
    state.floatStyle.size = Number(e.target.value) || 100;
    applyFloatStyle();
    saveSettings();
  });
  $('#fl-alpha').addEventListener('input', (e) => {
    state.floatStyle.alpha = Number(e.target.value);
    applyFloatStyle();
    saveSettings();
  });
  $('#fl-played').addEventListener('input', (e) => {
    state.floatStyle.played = e.target.value;
    applyFloatStyle();
    saveSettings();
  });
  $('#fl-next').addEventListener('input', (e) => {
    state.floatStyle.next = e.target.value;
    applyFloatStyle();
    saveSettings();
  });
  $('#fl-bar-lock').addEventListener('click', () => setFloatLocked(!state.floatLocked));
  $('#fl-close').addEventListener('click', () => setFloatOn(false));
  $('#fl-pip').addEventListener('click', togglePip);
  $('#fl-bar-pip').addEventListener('click', togglePip);
  const pipFsBtn = $('#fl-pip-fs');
  if (pipFsBtn) pipFsBtn.addEventListener('click', () => {
    if (PIP.active) { pipClose(true); return; }
    pipOpenFullscreen(false);
  });
  $('#np-float').addEventListener('click', () => {
    closeNP();
    setFloatOn(!state.floatOn);
  });
  bindFloatDrag();

  // 均衡器
  $('#eq-enable').addEventListener('change', (e) => {
    state.eq.enabled = !!e.target.checked;
    if (state.eq.enabled) { if (!ensureEqGraph()) { state.eq.enabled = false; e.target.checked = false; } }
    applyEqGains();
    $('#np-eq').classList.toggle('on', !!state.eq.enabled);
    saveSettings();
  });
  $('#eq-presets').addEventListener('click', (e) => {
    const chip = e.target.closest('.eq-chip');
    if (!chip) return;
    const p = EQ_PRESETS.find((x) => x.id === chip.dataset.preset);
    if (!p) return;
    state.eq.preset = p.id;
    state.eq.gains = p.gains.slice();
    if (!EQ.ctx && state.eq.enabled) ensureEqGraph();
    applyEqGains();
    renderEqUI();
    saveSettings();
  });
  $('#eq-sliders').addEventListener('input', (e) => {
    const inp = e.target.closest('input[data-band]');
    if (!inp) return;
    const i = Number(inp.dataset.band);
    const v = Number(inp.value) || 0;
    if (!state.eq.gains || state.eq.gains.length !== 3) state.eq.gains = [0, 0, 0];
    state.eq.gains[i] = v;
    const val = $('#eq-sliders [data-val="' + i + '"]');
    if (val) val.textContent = signed(v);
    const match = EQ_PRESETS.find((p) => p.gains[0] === state.eq.gains[0] && p.gains[1] === state.eq.gains[1] && p.gains[2] === state.eq.gains[2]);
    state.eq.preset = match ? match.id : 'custom';
    $$('#eq-presets .eq-chip').forEach((c) => c.classList.toggle('active', c.dataset.preset === state.eq.preset));
    if (state.eq.enabled) applyEqGains();
    saveSettings();
  });

  // 安装 / 更新
  $('#btn-install').addEventListener('click', async () => {
    if (!state.installEvt) return;
    try {
      state.installEvt.prompt();
      await state.installEvt.userChoice;
    } catch (e) { /* ignore */ }
    state.installEvt = null;
    $('#install-card').hidden = true;
  });
  $('#btn-update-sw').addEventListener('click', async () => {
    if (!state.swReg) { toast('离线缓存尚未就绪，请稍后再试'); return; }
    try {
      await state.swReg.update();
      toast('已检查更新，刷新页面即可使用最新版');
    } catch (e) { toast('检查更新失败'); }
  });

  // 迷你播放器（酷狗式底栏）
  $('#mini').addEventListener('click', (e) => {
    if (e.target.closest('#mini-play')) { togglePlay(); return; }
    if (e.target.closest('#mini-like')) {
      if (state.current) toggleLike(state.current.id);
      return;
    }
    if (e.target.closest('#mini-list')) { openQueueSheet(); return; }
    openNP();
  });

  // 全屏播放页
  $('#np-close').addEventListener('click', () => closeNP());
  $('#np-play').addEventListener('click', togglePlay);
  $('#np-prev').addEventListener('click', prevTrack);
  $('#np-next').addEventListener('click', () => nextTrack(false));
  $('#np-mode').addEventListener('click', cycleMode);
  $('#np-view').addEventListener('click', () => setNpView(state.npView === 'lyrics' ? 'art' : 'lyrics'));
  $('#np-art').addEventListener('click', () => setNpView('lyrics'));
  // 歌词工具条：在线查找歌词 + 歌词偏移微调
  $('#ly-search-btn').addEventListener('click', openLyricSearch);
  $('#ly-offset-minus').addEventListener('click', () => shiftLyricOffset(-0.5));
  $('#ly-offset-plus').addEventListener('click', () => shiftLyricOffset(0.5));
  $('#ly-offset-val').addEventListener('click', () => {
    if (!state.current) return;
    if (!state.lyricOffset) { toast('当前歌词没有偏移'); return; }
    setLyricOffset(0);
  });
  $('#np-more').addEventListener('click', () => { if (state.current) openSongMenu(state.current.id); });
  $('#np-addpl').addEventListener('click', () => { if (state.current) openAddToPlaylist(state.current.id); });
  $('#np-eq').addEventListener('click', () => {
    closeNP();
    const tabBtn = document.querySelector('.tab-btn[data-tab="settings"]');
    if (tabBtn) tabBtn.click();
    const card = $('#eq-enable').closest('.set-card');
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  $('#np-progress').addEventListener('input', (e) => {
    const dur = isFinite(audio.duration) ? audio.duration : 0;
    if (!dur || !state.loadedId) return;
    state.seekLock = Date.now() + 600;
    const t = dur * (Number(e.target.value) / 1000);
    try { audio.currentTime = t; } catch (err) { /* ignore */ }
    $('#np-cur').textContent = fmtTime(t);
    syncLyric(true);
  });
  $('#np-lyrics').addEventListener('touchstart', () => { state.userScrollUntil = Date.now() + 4000; }, { passive: true });
  $('#np-lyrics').addEventListener('wheel', () => { state.userScrollUntil = Date.now() + 4000; }, { passive: true });
  $('#np-lyrics-inner').addEventListener('click', (e) => {
    const el = e.target.closest('.ly-line[data-i]');
    if (!el || !state.lyrics || !state.lyrics.lines) return;
    const i = Number(el.dataset.i);
    const line = state.lyrics.lines[i];
    if (!line) return;
    state.userScrollUntil = 0;
    if (state.loadedId) {
      try { audio.currentTime = line.time; } catch (err) { /* ignore */ }
      state.lyricIdx = i;
      syncLyric(true);
    }
  });

  // 弹窗
  $('#sheet-close').addEventListener('click', () => closeSheet());
  $('#sheet-mask').addEventListener('click', (e) => { if (e.target === $('#sheet-mask')) closeSheet(); });

  // 音频事件
  audio.addEventListener('play', () => { updatePlayIcons(); state.userScrollUntil = 0; syncWakeLock(); saveSettings(); });
  audio.addEventListener('pause', () => { updatePlayIcons(); syncWakeLock(); saveSettings(); });
  audio.addEventListener('ended', () => { updatePlayIcons(); onEnded(); });
  audio.addEventListener('loadedmetadata', () => updateProgress());
  audio.addEventListener('durationchange', () => updateProgress());
  audio.addEventListener('timeupdate', () => updateProgress());
  audio.addEventListener('error', () => {
    if (state.loadedId) toast('播放失败：格式不支持或文件损坏');
  });

  // 键盘（电脑打开时）
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    else if (e.code === 'Escape') {
      if (!$('#sheet-mask').hidden) closeSheet();
      else if (!$('#np').hidden) closeNP();
    } else if (e.code === 'ArrowRight') nextTrack(false);
    else if (e.code === 'ArrowLeft') prevTrack();
  });

  // 安装提示
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.installEvt = e;
    updateInstallCard();
  });
  window.addEventListener('appinstalled', () => {
    state.installEvt = null;
    $('#install-card').hidden = true;
    toast('已安装到主屏幕');
  });

  // iOS / 手机手势解锁
  if (navigator.maxTouchPoints > 0 || 'ontouchstart' in window) {
    document.addEventListener('touchend', unlockAudioOnce, { capture: true, passive: true });
  }
  document.addEventListener('click', unlockAudioOnce, { capture: true });
}

// ------------------------------------------------------------------ 恢复上次状态
// 断点续播：上次会话被关掉时正在播的歌与进度（restoreLast 里填充，init/togglePlay 消费）
let pendingResume = null;

function restoreLast(st) {
  const q = Array.isArray(st.queue) ? st.queue.filter((id) => state.byId.has(id)) : [];
  state.queue = q;
  state.shuffleHistory = [];
  state.insertedQueue = Array.isArray(st.insertedQueue)
    ? st.insertedQueue.filter((id) => state.byId.has(id))
    : [];
  if (st.lastSongId && state.byId.has(st.lastSongId)) {
    const song = state.byId.get(st.lastSongId);
    state.current = song;
    state.lyricOffset = loadLyricOffset(song.id);
    state.queuePos = state.queue.indexOf(song.id);
    if (state.queuePos < 0) { state.queue.push(song.id); state.queuePos = state.queue.length - 1; }
    setMiniVisible(true);
    updateNowPlayingUI(song);
    getLyrics(song.id).then((rec) => { if (state.current && state.current.id === song.id) setLyricsView(rec); });
    $('#np-progress').value = '0';
    $('#np-cur').textContent = '0:00';
    $('#np-dur').textContent = fmtTime(song.duration || 0);
    const pos = Number(st.lastPos) || 0;
    if (pos > 2 || st.lastPlaying) pendingResume = { id: song.id, pos, autoplay: !!st.lastPlaying };
  }
  if (st.queuePos >= 0 && st.queuePos < state.queue.length && !state.current) state.queuePos = st.queuePos;
}

// ------------------------------------------------------------------ 启动
async function init() {
  bindEvents();
  // 刷新/重开时先归位：若历史记录里残留旧的层级哨兵，把它还原成普通记录，再统一压入新的主页哨兵
  if (isGuardState()) { try { history.replaceState(null, ''); } catch (e) { /* ignore */ } }
  armHistoryGuard();
  await openDB();
  await loadPinyin();

  const st = readStored();
  state.liked = new Set(readLiked());
  if (typeof st.coverAuto === 'boolean') state.coverAuto = st.coverAuto;
  state.floatOn = !!st.floatOn;
  state.floatLocked = !!st.floatLocked;
  state.floatWake = !!st.floatWake;
  if (st.floatPos && typeof st.floatPos.x === 'number' && typeof st.floatPos.y === 'number') state.floatPos = st.floatPos;
  if (st.floatStyle && typeof st.floatStyle === 'object') {
    const fs = st.floatStyle;
    const clamp = (v, lo, hi, d) => { const n = Number(v); return isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
    state.floatStyle = {
      size: clamp(fs.size, 60, 180, 100),
      alpha: clamp(fs.alpha, 0, 100, 78),
      played: /^#[0-9a-fA-F]{6}$/.test(fs.played || '') ? fs.played : DEFAULT_FLOAT_STYLE.played,
      next: /^#[0-9a-fA-F]{6}$/.test(fs.next || '') ? fs.next : DEFAULT_FLOAT_STYLE.next,
    };
  }
  applyFloatStyle();
  try { state.coverFailed = new Set((await kvGet(COVER_FAILED_KEY, [])) || []); } catch (e) { /* ignore */ }
  if (['order', 'one', 'shuffle'].includes(st.mode)) state.mode = st.mode;
  state.npView = st.npView === 'lyrics' ? 'lyrics' : 'art';
  if (st.eq && typeof st.eq === 'object') {
    state.eq.enabled = !!st.eq.enabled;
    state.eq.preset = st.eq.preset || 'flat';
    state.eq.gains = Array.isArray(st.eq.gains) && st.eq.gains.length === 3
      ? st.eq.gains.map((v) => Number(v) || 0) : [0, 0, 0];
  }

  await reloadSongs();
  await reloadPlaylists();
  // 清理已不在曲库里的“喜欢”记录
  let likedDirty = false;
  Array.from(state.liked).forEach((id) => { if (!state.byId.has(id)) { state.liked.delete(id); likedDirty = true; } });
  if (likedDirty) saveLiked();
  restoreLast(st);
  // 断点续播：上次会话被关掉时正在播 → 重开自动接着播；浏览器拦自动播放时会提示手动点一下
  if (pendingResume && pendingResume.autoplay) {
    const rid = pendingResume.id;
    const rpos = pendingResume.pos;
    pendingResume = null;
    playSongById(rid, null, undefined, { keepQueuePos: true, resumeSec: rpos }).catch(() => {});
  }
  updateModeUI();
  renderEqUI();
  refreshAll();
  setupMediaSession();
  updateInstallCard();
  registerSW();
  updatePlayIcons();
  updateFabs();
  updateCoverUI();
  updateFloatUI();
  updateLyricToolUI();
  updateNpPreview();
  syncWakeLock();
  maybeAutoFetchCovers();

  // 保存页面状态时用；回到前台时重新申请屏幕常亮 + 处理全屏歌词按 Home 后的结论提示
  window.addEventListener('pagehide', saveSettings);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) saveSettings();
    else {
      saveSettings();
      fsReturnHint();
    }
    syncWakeLock();
  });
  // 首次进入有数据但未授权 EQ 的情况下恢复 EQ 设置不做处理
}

init().catch((e) => {
  console.error('init failed', e);
  try { toast('初始化失败：' + ((e && e.message) || e), 4000); } catch (err) { /* ignore */ }
});

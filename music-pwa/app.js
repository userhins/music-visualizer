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

function applyCovers(root) {
  root.querySelectorAll('.s-cover[data-cid]').forEach((el) => {
    if (el.dataset.done) return;
    el.dataset.done = '1';
    const id = el.dataset.cid;
    const song = state.byId.get(id);
    if (!song || !song.hasCover) return;
    coverUrl(id).then((url) => {
      if (!url) return;
      el.innerHTML = '<img alt="" loading="lazy" src="' + url + '">';
    });
  });
}

// ------------------------------------------------------------------ 联网抓取缺失封面
// 思路：只抓没有内嵌封面的歌；用 iTunes Search API（支持 CORS）按歌名+歌手匹配，
// 繁简归一化 + 时长比对挑出最像的结果，取 600px 封面存进 IndexedDB，之后离线可读。
// 网络判断：navigator.connection.type === 'cellular' 或 saveData 视为个人流量，
// 自动抓取会跳过；手动抓取时弹窗确认是否消耗流量。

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

function coverScore(song, r) {
  const nt = coverNorm(song.title), na = coverNorm(song.artist), nalbum = coverNorm(song.album);
  const rt = coverNorm(r.trackName), ra = coverNorm(r.artistName), ral = coverNorm(r.collectionName);
  let sc = 0;
  if (rt === nt) sc += 100;
  else if (rt && nt && (rt.includes(nt) || nt.includes(rt))) sc += 60;
  else {
    const set = new Set(nt);
    let common = 0;
    set.forEach((ch) => { if (rt.includes(ch)) common++; });
    sc += Math.round(common / Math.max(1, set.size) * 45);
  }
  if (na && ra) {
    if (ra === na) sc += 35;
    else if (ra.includes(na) || na.includes(ra)) sc += 20;
    else {
      const pa = coverPinyin(na);
      if (pa && (ra.includes(pa) || pa.includes(ra))) sc += 18;
    }
  }
  if (nalbum && ral && (ral === nalbum || ral.includes(nalbum))) sc += 10;
  const dur = (r.trackTimeMillis || 0) / 1000;
  if (song.duration && dur) {
    const diff = Math.abs(dur - song.duration);
    if (diff <= 2) sc += 25; else if (diff <= 6) sc += 12; else if (diff > 30) sc -= 15;
  }
  return sc;
}

function fetchWithTimeout(url, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal, cache: 'no-store' }).finally(() => clearTimeout(t));
}

async function fetchCoverForSong(song) {
  const title = String(song.title || '').trim();
  if (!title) return null;
  const artist = String(song.artist || '').trim();
  const q = artist ? (title + ' ' + artist) : title;
  const api = 'https://itunes.apple.com/search?term=' + encodeURIComponent(q) + '&media=music&entity=song&limit=6';
  let j;
  try { j = await (await fetchWithTimeout(api, 9000)).json(); } catch (e) { return null; }
  let results = (j && j.results) || [];
  if (!results.length && artist) {
    try {
      const api2 = 'https://itunes.apple.com/search?term=' + encodeURIComponent(title) + '&media=music&entity=song&limit=6';
      j = await (await fetchWithTimeout(api2, 9000)).json();
      results = (j && j.results) || [];
    } catch (e) { /* ignore */ }
  }
  let best = null, bestScore = 0;
  for (const r of results) {
    if (!r.artworkUrl100) continue;
    const sc = coverScore(song, r);
    if (sc > bestScore) { bestScore = sc; best = r; }
  }
  if (!best || bestScore < 45) return null;
  const art = String(best.artworkUrl100).replace(/100x100bb\.(jpg|png)$/i, '600x600bb.$1');
  try {
    const res = await fetchWithTimeout(art, 10000);
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob || blob.size < 1000 || !/^image\//.test(blob.type || '')) return null;
    return blob;
  } catch (e) { return null; }
}

async function saveCoverResult(song, blob) {
  await dbPut('covers', { id: song.id, blob: blob });
  song.hasCover = true;
  await dbPut('songs', song);
  state.coverFailed.delete(song.id);
  const cached = state.coverCache.get(song.id);
  if (cached) { try { URL.revokeObjectURL(cached); } catch (e) { /* ignore */ } state.coverCache.delete(song.id); }
  if (state.current && state.current.id === song.id) updateNowPlayingUI(song);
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
      if (!state.coverCancel) await new Promise((r) => setTimeout(r, 80));
    }
  }
  await Promise.all([worker(), worker()]);
  try { await kvSet('cover_failed_v1', Array.from(state.coverFailed).slice(-3000)); } catch (e) { /* ignore */ }
  state.coverBusy = false;
  updateCoverUI();
  refreshAll();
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
  state.selectMode = true;
  state.selected.clear();
  renderLibrary();
  updateSelectUI();
  toast('多选模式：点歌曲勾选，可全选后批量加入歌单', 2600);
}

function exitSelectMode(silent) {
  const had = state.selected.size;
  if (!state.selectMode && !had) return;
  state.selectMode = false;
  state.selected.clear();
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

// ------------------------------------------------------------------ 顶部标签 / 滚动悬浮按钮（返回顶部、定位当前播放）
function activateTab(name) {
  if (name !== 'library' && state.selectMode) exitSelectMode(true);
  $$('.tab').forEach((el) => el.classList.toggle('active', el.id === 'tab-' + name));
  $$('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $('#view').scrollTop = 0;
  if (name === 'settings') { refreshStats(); updateCoverUI(); }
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
      queue: state.queue.slice(0, 400),
      queuePos: state.queuePos,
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

function setLyricsView(rec) {
  state.lyrics = rec || null;
  state.lyricIdx = -1;
  const inner = $('#np-lyrics-inner');
  inner.innerHTML = '';
  if (!rec || (!rec.lines && !rec.text)) {
    const d = document.createElement('div');
    d.className = 'ly-empty';
    d.textContent = '暂无歌词';
    inner.appendChild(d);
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
  const lines = rec.lines;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].time <= t + 0.15) idx = i; else break;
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
  if (!cur || !prev || !next) return;
  const song = state.current;
  title.textContent = song ? (song.title || '未知歌曲') : '—';
  const rec = state.lyrics;
  const lines = rec && rec.lines ? rec.lines : null;
  const idx = state.lyricIdx;
  const setLine = (el, text, empty) => {
    el.textContent = text || '';
    el.classList.toggle('empty', !!empty);
  };
  if (lines && lines.length) {
    setLine(prev, idx > 0 ? (lines[idx - 1].text || '♪') : '', ! (idx > 0));
    setLine(cur, idx >= 0 ? (lines[idx].text || '♪') : '♪', idx < 0);
    setLine(next, idx + 1 < lines.length ? (lines[idx + 1].text || '♪') : '', ! (idx + 1 < lines.length));
  } else if (rec && rec.text) {
    const first = String(rec.text).split(/\r?\n/).find((x) => x.trim()) || '';
    setLine(prev, '', true);
    setLine(cur, first || '♪', !first);
    setLine(next, '', true);
  } else {
    setLine(prev, '', true);
    setLine(cur, song ? '暂无歌词' : '♪', true);
    setLine(next, '', true);
  }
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
  if ('mediaSession' in navigator && dur && isFinite(dur)) {
    try { navigator.mediaSession.setPositionState({ duration: dur, playbackRate: 1, position: Math.min(cur, dur) }); }
    catch (e) { /* ignore */ }
  }
}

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

async function playSongById(id, queueIds, pos) {
  const song = state.byId.get(id);
  if (!song) { toast('歌曲不存在'); return; }
  if (queueIds && queueIds.length) state.queue = queueIds.slice();
  if (typeof pos === 'number' && pos >= 0 && pos < state.queue.length) state.queuePos = pos;
  else if (state.queue.length) {
    const i = state.queue.indexOf(id);
    if (i >= 0) state.queuePos = i;
    else { state.queue.push(id); state.queuePos = state.queue.length - 1; }
  }
  if (!state.queue.length) { state.queue = [id]; state.queuePos = 0; }
  const token = ++playToken;

  if (state.loadedId === id && audio.src) {
    state.current = song;
    updateNowPlayingUI(song);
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
  audio.src = objUrls.audio;
  try { audio.load(); } catch (e) { /* ignore */ }

  const lyr = await getLyrics(id);
  if (token !== playToken) return;
  setLyricsView(lyr);
  updateNowPlayingUI(song);
  $('#np-progress').value = '0';
  $('#np-cur').textContent = '0:00';
  $('#np-dur').textContent = fmtTime(song.duration || 0);
  saveSettings();
  if (EQ.ctx && EQ.ctx.state === 'suspended') { EQ.ctx.resume().catch(() => {}); }
  try { await audio.play(); } catch (e) {
    if (e && e.name === 'NotAllowedError') {
      toast('请再点一次播放键开始播放');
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
    playSongById(state.current.id, state.queue.length ? null : [state.current.id], pos);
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

function nextTrack(auto) {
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
  $('#sheet-mask').hidden = false;
  updateFloatUI();
}

function closeSheet() {
  $('#sheet-mask').hidden = true;
  $('#sheet-body').innerHTML = '';
  $('#sheet-body').onclick = null;
  updateFloatUI();
}

function confirmSheet(title, text, okText, onOk) {
  openSheet(title);
  const body = $('#sheet-body');
  body.innerHTML =
    '<div class="sheet-hint" style="padding:4px 6px 10px">' + esc(text) + '</div>' +
    '<div class="sheet-actions"><button class="cancel" id="cf-cancel" type="button">取消</button>' +
    '<button class="ok" id="cf-ok" type="button">' + esc(okText || '确定') + '</button></div>';
  $('#cf-cancel').onclick = closeSheet;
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
    '<button class="sheet-item" data-act="queue" type="button"><span class="si-ico">＋</span><span>下一首播放</span></button>' +
    '<button class="sheet-item" data-act="like" type="button"><span class="si-ico">' + (liked ? '💔' : '♥') + '</span><span>' + (liked ? '取消喜欢' : '喜欢（加入我喜欢的音乐）') + '</span></button>' +
    '<button class="sheet-item" data-act="addpl" type="button"><span class="si-ico">📁</span><span>添加到歌单</span></button>' +
    '<button class="sheet-item" data-act="lyrics" type="button"><span class="si-ico">🎤</span><span>查看歌词</span></button>' +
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
    } else if (act === 'remove') {
      closeSheet();
      confirmSheet('从曲库移除', '确定从曲库中移除「' + (song.title || '') + '」吗？手机里的原始文件不会被删除。', '移除', () => removeSong(songId));
    }
  };
}

function queueNext(songId) {
  if (!state.queue.length) {
    state.queue = [songId];
    state.queuePos = -1;
  } else {
    const ex = state.queue.indexOf(songId);
    if (ex >= 0 && ex !== state.queuePos) {
      state.queue.splice(ex, 1);
      if (ex <= state.queuePos) state.queuePos = Math.max(-1, state.queuePos - 1);
    }
    const at = state.queuePos < 0 ? 0 : state.queuePos + 1;
    state.queue.splice(at, 0, songId);
  }
  saveSettings();
  toast('已设为下一首播放');
}

// ------------------------------------------------------------------ 播放列表（当前播放队列）
function openQueueSheet() {
  openSheet('播放列表');
  const body = $('#sheet-body');
  const items = [];
  state.queue.forEach((id, qi) => {
    const s = state.byId.get(id);
    if (s) items.push({ id: id, song: s, qi: qi });
  });
  if (!items.length) {
    body.innerHTML = '<div class="sheet-hint" style="padding:22px 8px;text-align:center">播放列表还是空的。<br>在曲库里点一首歌开始播放吧。</div>';
    return;
  }
  const curId = state.current ? state.current.id : null;
  let pos = items.findIndex((it) => it.id === curId);
  if (pos < 0 && state.queuePos >= 0) pos = items.findIndex((it) => it.qi === state.queuePos);
  if (pos < 0) pos = 0;
  const total = items.length;
  let start = 0, end = total;
  if (total > 320) {
    start = Math.max(0, pos - 100);
    end = Math.min(total, start + 320);
    start = Math.max(0, end - 320);
  }
  const shown = items.slice(start, end);
  const cur = pos >= 0 ? items[pos] : null;
  $('#sheet-title').textContent = '播放列表 · ' + total + ' 首';
  body.innerHTML =
    (total > shown.length
      ? '<div class="sheet-hint q-head">当前第 ' + (pos + 1) + ' 首（' + esc(cur ? (cur.song.title || '') : '') + '），仅显示附近 ' + shown.length + ' 首</div>'
      : '') +
    '<div class="sheet-list" id="q-list">' +
      shown.map((it, i) => songRowHtml(it.song, it.qi, { noMore: true, playing: it.id === curId })).join('') +
    '</div>';
  applyCovers(body);
  body.onclick = (e) => {
    const row = e.target.closest('.song-row');
    if (!row) return;
    const it = items.find((x) => x.id === row.dataset.id);
    if (!it) return;
    closeSheet();
    playSongById(it.id, null, it.qi);
  };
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
  $('#pl-name-cancel').onclick = closeSheet;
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
  if (state.npView === 'lyrics') {
    state.userScrollUntil = 0;
    setTimeout(() => syncLyric(true), 50);
  }
  saveSettings();
}

function openNP() {
  const np = $('#np');
  np.hidden = false;
  np.classList.remove('open');
  void np.offsetWidth;
  np.classList.add('open');
  setNpView(state.npView);
  updateFabs();
  updateFloatUI();
}

function closeNP() {
  $('#np').classList.remove('open');
  $('#np').hidden = true;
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
  $('#np-close').addEventListener('click', closeNP);
  $('#np-play').addEventListener('click', togglePlay);
  $('#np-prev').addEventListener('click', prevTrack);
  $('#np-next').addEventListener('click', () => nextTrack(false));
  $('#np-mode').addEventListener('click', cycleMode);
  $('#np-view').addEventListener('click', () => setNpView(state.npView === 'lyrics' ? 'art' : 'lyrics'));
  $('#np-art').addEventListener('click', () => setNpView('lyrics'));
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
  $('#sheet-close').addEventListener('click', closeSheet);
  $('#sheet-mask').addEventListener('click', (e) => { if (e.target === $('#sheet-mask')) closeSheet(); });

  // 音频事件
  audio.addEventListener('play', () => { updatePlayIcons(); state.userScrollUntil = 0; syncWakeLock(); });
  audio.addEventListener('pause', () => { updatePlayIcons(); syncWakeLock(); });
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
function restoreLast(st) {
  const q = Array.isArray(st.queue) ? st.queue.filter((id) => state.byId.has(id)) : [];
  state.queue = q;
  state.shuffleHistory = [];
  if (st.lastSongId && state.byId.has(st.lastSongId)) {
    const song = state.byId.get(st.lastSongId);
    state.current = song;
    state.queuePos = state.queue.indexOf(song.id);
    if (state.queuePos < 0) { state.queue.push(song.id); state.queuePos = state.queue.length - 1; }
    setMiniVisible(true);
    updateNowPlayingUI(song);
    getLyrics(song.id).then((rec) => { if (state.current && state.current.id === song.id) setLyricsView(rec); });
    $('#np-progress').value = '0';
    $('#np-cur').textContent = '0:00';
    $('#np-dur').textContent = fmtTime(song.duration || 0);
  }
  if (st.queuePos >= 0 && st.queuePos < state.queue.length && !state.current) state.queuePos = st.queuePos;
}

// ------------------------------------------------------------------ 启动
async function init() {
  bindEvents();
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
  try { state.coverFailed = new Set((await kvGet('cover_failed_v1', [])) || []); } catch (e) { /* ignore */ }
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
  syncWakeLock();
  maybeAutoFetchCovers();

  // 保存页面状态时用；回到前台时重新申请屏幕常亮
  window.addEventListener('pagehide', saveSettings);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) saveSettings();
    syncWakeLock();
  });
  // 首次进入有数据但未授权 EQ 的情况下恢复 EQ 设置不做处理
}

init().catch((e) => {
  console.error('init failed', e);
  try { toast('初始化失败：' + ((e && e.message) || e), 4000); } catch (err) { /* ignore */ }
});

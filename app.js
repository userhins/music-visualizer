/* 大杂烩 · 可视化音乐播放界面
   音频解析与播放由浏览器 <audio> 直接完成（本地 HTTP Range 流），无需额外打开 PotPlayer。
   另保留「用 PotPlayer 打开」入口。 */
const $ = id => document.getElementById(id);
const esc = s => (s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtTime = s => {
  s = Math.max(0, Math.floor(s || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
};
const fmtLrcTime = s => {
  s = Math.max(0, Math.floor(s || 0));
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
};
const fmtSize = b => b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : (b / 1024).toFixed(0) + ' KB';

let all = [], view = 'all', artistFilter = '', search = '', sortBy = 'artist';
let shown = [], currentId = null, playing = false, expanded = false;
/* 播放模式与队列：与展示列表 shown 解耦，保证随机顺序稳定、插播不打乱后续 */
let playMode = 'shuffle';   // 'order' 顺序 | 'shuffle' 随机 | 'repeat-one' 单曲循环
let queue = [];             // 播放序列（id 数组）
let qPos = 0;               // 当前曲目在 queue 中的位置
let insertedQueue = [];     // 插播的「下一首」队列（FIFO）：{type:'local',id} 或 {type:'online',meta}
let liked = new Set(JSON.parse(localStorage.getItem('dhh_liked') || '[]'));
let recent = JSON.parse(localStorage.getItem('dhh_recent') || '[]');
let catalogSig = null, syncingCatalog = false;
let lyricLines = [], lyricLoadedFor = null, activeLyricIdx = -1, lyricReqSeq = 0;
let npLyricBrowsing = false, npLyricLockIdx = -1, npLyricIdleTimer = 0;  // 放大页歌词手动浏览 / 锁定句
let audioCtx = null, analyser = null, freqData = null, mediaSource = null;
let audioTrackId = null;      // 当前 audio.src 对应的曲目 id
let lastPos = 0, lastDuration = 0, lastErrReload = 0, lastFatalRebuild = 0, pendingSeekPos = null;
let reloadToken = 0, reloadWatchdog = 0;   // 音频重建令牌 + 恢复看门狗，避免卡死在 error 态
let seekDragging = false;     // 正在拖动进度条：期间到达末尾先不自动切歌，松手后统一处理
let folderLabel = '音乐库';        // 音乐库目录（来自服务端 /api/tracks，用于界面提示）
let importBusy = false;            // 导入进行中
let dlSources = [], dlSourceSel = [];   // 可用取链音源 / 当前勾选（按优先级）
let onlineMode = false, onlineResults = [], onlineCurrentKey = '';  // 在线播放状态
let onlineSearchBusy = false, onlineSearchStamp = '', onlinePollTimer = null, onlinePlayingKey = '';
let onlineCoverToken = 0;  // 切歌令牌：在线封面异步返回时若已切歌则丢弃
let onlineFetchSeq = 0;    // 在线取链代次：切歌后丢弃过期的取链结果（避免旧请求把新播放顶掉）
let audioOnline = false;   // <audio> 当前是否加载在线代理流（与本地曲目隔离）
let audioOnlineInserted = false;  // 当前在线流是否来自「插播队列」（播完要继续本地队列）
let audioSwitching = false;  // 切换音源瞬间屏蔽 error，避免误触发本地重建
/* 合集：左侧栏歌单合集 + 在线试听（流式读取，不下载不保存本地） */
let collections = [];             // 合集摘要 [{id,name,desc,count,cover}]
let currentCollection = null;     // 当前打开的合集（含 songs 明细）
let audioCollection = false;      // <audio> 当前播放的是合集在线试听流
let collPlayingCid = '';          // 正在播放的合集 id（用于切到别的合集时不错误高亮）
let collPlayingIdx = -1;          // 正在播放/加载的合集歌曲序号
let collLoading = false;          // 当前合集歌曲正在在线匹配取链
let collFailed = false;           // 当前合集歌曲取链/播放失败
let previewSeq = 0;               // 合集取链代次：切歌/换歌后丢弃过期结果
let collOpenSeq = 0;              // 合集详情请求代次
const collRetry = {};             // 合集直链失效自动重取次数：'<合集id>#<序号>' -> n
let collNameCtx = null;           // 新建/重命名自建合集弹窗上下文 {mode:'create'|'rename', cid}
let collPickSongs = [];           // 「添加到自建合集」弹窗里要添加的歌曲列表（单首或批量）
let collLocalCid = '';            // 「从本地歌单添加」弹窗对应的自建合集 id
let collLocalAdded = new Set();   // 本次弹窗里已添加的本地曲目 id
let collLocalAddedCount = 0;      // 本次弹窗里新加入的歌曲数
let subtitleOn = false;           // 桌面字幕是否开启（以服务端实际进程状态为准）
let subtitleWatchTimer = 0;       // 轮询桌面字幕是否被右键关闭
let subtitleLastSig = '';         // 上一次推送给桌面字幕的状态签名（避免重复请求）
let selectMode = false;           // 列表多选模式（批量加入合集 / 收藏）
let selected = new Set();         // 多选模式下已勾选的曲目 id

const audio = $('audio');
/* 移动端（iOS Safari 等）音频解锁：首次触摸时用一段极短静音数据把 <audio> 标记为「用户允许播放」，
   之后在线取链等异步流程里的 audio.play() 才不会被浏览器自动播放策略拦截 */
const SILENT_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
const isSilentProbe = () => (audio.getAttribute('src') || '').indexOf('data:') === 0;
let audioUnlocked = false;
function unlockAudioOnce() {
  if (audioUnlocked) return;
  audioUnlocked = true;
  if (audioTrackId !== null || audioOnline || !currentId) return;
  try {
    audio.src = SILENT_WAV;
    const p = audio.play();
    if (p && p.then) p.then(() => {
      setTimeout(() => {
        if (isSilentProbe()) {
          try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (e) {}
        }
      }, 350);
    }).catch(() => {});
  } catch (e) {}
}
if (navigator.maxTouchPoints > 0 || 'ontouchstart' in window) {
  document.addEventListener('touchend', unlockAudioOnce, {capture: true, passive: true});
  document.addEventListener('click', unlockAudioOnce, {capture: true});
}
const cv = $('visualizer'), cx = cv.getContext('2d');
const npCv = $('np-visualizer'), npCx = npCv.getContext('2d');
const BARS = 52, heights = new Array(BARS).fill(0.04);
let phase = 0;

function api(url, opt) { return fetch(url, opt).then(r => r.json()); }
function post(url, data) {
  return api(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data || {})});
}
function toast(msg, ms) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), ms || 2000);
}
function saveLocal() {
  localStorage.setItem('dhh_liked', JSON.stringify([...liked]));
  localStorage.setItem('dhh_recent', JSON.stringify(recent.slice(0, 50)));
}

/* ---------- 列表计算 ---------- */
/* 拼音 token 命中度：3=精确 2=前缀 1=包含 0=未命中 */
function pyTokenHit(str, q) {
  if (!str) return 0;
  const toks = str.split(' ');
  if (toks.some(x => x === q)) return 3;
  if (toks.some(x => x.startsWith(q))) return 2;
  if (toks.some(x => x.includes(q))) return 1;
  return 0;
}
/* 搜索相关性打分：歌名 > 歌名拼音 > 歌手 > 歌手拼音 > 专辑/文件 > 全文拼音 */
function searchScore(t, q) {
  const title = (t.title || '').toLowerCase();
  const artist = (t.artist || '').toLowerCase();
  const album = (t.album || '').toLowerCase();
  const file = (t.file || '').toLowerCase();
  const pyTitleToks = (t.py_title || '').split(' ');
  const pyTitleFull = pyTitleToks[0] || '';   // 整首歌名的全拼连写
  let s = 0;
  if (title === q) s = 100;
  else if (title.startsWith(q)) s = 92;
  else if (title.includes(q)) s = 84;
  // 歌名整体拼音恰好等于输入（如 chen = 衬）优先级最高
  if (pyTitleFull === q) s = Math.max(s, 96);
  else if (pyTitleFull.startsWith(q)) s = Math.max(s, 88);
  const pt = pyTokenHit(t.py_title, q);
  if (pt) s = Math.max(s, pt === 3 ? 80 : pt === 2 ? 76 : 72);
  if (artist.includes(q)) s = Math.max(s, 62);
  const pyArtistFull = (t.py_artist || '').split(' ')[0] || '';
  if (pyArtistFull === q) s = Math.max(s, 66);
  else if (pyArtistFull.startsWith(q)) s = Math.max(s, 60);
  const pa = pyTokenHit(t.py_artist, q);
  if (pa) s = Math.max(s, pa === 3 ? 56 : pa === 2 ? 52 : 48);
  if (album.includes(q) || file.includes(q)) s = Math.max(s, 40);
  if ((t.py || '').includes(q)) s = Math.max(s, 20);
  return s;
}
function computeShown() {
  let list = all.slice();
  if (view === 'liked') list = list.filter(t => liked.has(t.id));
  else if (view === 'recent') {
    const map = new Map(all.map(t => [t.id, t]));
    list = recent.map(id => map.get(id)).filter(Boolean);
  } else if (view === 'artist' && artistFilter) {
    list = list.filter(t => t.artist === artistFilter);
  }
  if (sortBy === 'title') list.sort((a, b) => a.title.localeCompare(b.title, 'zh'));
  else if (sortBy === 'artist') list.sort((a, b) => a.artist.localeCompare(b.artist, 'zh') || a.title.localeCompare(b.title, 'zh'));
  else if (sortBy === 'duration') list.sort((a, b) => b.duration - a.duration);
  else if (sortBy === 'size') list.sort((a, b) => b.size - a.size);
  if (search) {
    const q = search.toLowerCase();
    // 输入含空格时按空格拆词，每个词都需命中（支持「张敬轩 chen」这类组合）
    const terms = q.split(/\s+/).filter(Boolean);
    list = list.map(t => {
      const scores = terms.map(term => searchScore(t, term));
      return {t, s: scores.every(v => v > 0) ? scores.reduce((a, b) => a + b, 0) : 0};
    }).filter(x => x.s > 0).sort((a, b) => b.s - a.s).map(x => x.t);
  }
  shown = list;
  return list;
}

/* ---------- 渲染 ---------- */
function renderArtists() {
  const counts = {};
  all.forEach(t => { if (t.artist) counts[t.artist] = (counts[t.artist] || 0) + 1; });
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 45);
  $('artist-list').innerHTML = top.map(([name, n]) =>
    `<button class="artist-item ${view === 'artist' && artistFilter === name ? 'active' : ''}" data-artist="${esc(name)}">
       <span class="artist-dot"></span><span style="overflow:hidden;text-overflow:ellipsis">${esc(name)}</span><span class="artist-num">${n}</span>
     </button>`).join('');
  $('artist-list').querySelectorAll('.artist-item').forEach(btn => {
    btn.onclick = () => {
      view = 'artist'; artistFilter = btn.dataset.artist;
      document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
      renderArtists(); renderList(); updateMainPanels(); renderCollections();
    };
  });
  $('nav-count-all').textContent = all.length;
  $('nav-count-liked').textContent = liked.size;
  $('nav-count-recent').textContent = recent.length;
}
function coverThumb(t) {
  return t.cover ? `<img src="${t.cover}" loading="lazy" alt="">` : esc(t.title.slice(0, 1));
}
function fallbackStyle(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  const a = h % 360, b = (a + 55) % 360;
  return `linear-gradient(135deg,hsl(${a},55%,48%),hsl(${b},62%,40%))`;
}
/* 插播按钮：播放三角形 + 右下角小加号 */
const NEXT_ICON = `<svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><path d="M2.5 4.2 L12.2 10 L2.5 15.8 Z" fill="currentColor"/><path d="M15.3 11.6 V17.4 M12.4 14.5 H18.2" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>`;
/* 移出歌单（圆圈减号）/ 删除本地歌曲（垃圾桶） */
const HIDE_ICON = `<svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><circle cx="10" cy="10" r="7.1" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M6.4 10h7.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`;
const TRASH_ICON = `<svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><path d="M4.2 6h11.6M8 6V4.3h4V6M5.8 6l.7 8.9c.05.55.5.95 1.05.95h4.9c.55 0 1-.4 1.05-.95L14.2 6M8.5 8.8v4.4M11.5 8.8v4.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
/* 多选勾选图标 */
const CHECK_ICON = `<svg viewBox="0 0 20 20" width="13" height="13" aria-hidden="true"><path d="M4.6 10.4l3.5 3.5 7.3-7.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
/* ---------- 多选（批量加入合集 / 收藏） ---------- */
function syncSelectBar() {
  const bar = $('select-bar');
  if (!bar) return;
  bar.hidden = !all.length;
}
function updateSelectUI() {
  const bar = $('select-bar');
  if (!bar) return;
  bar.classList.toggle('selecting', selectMode);
  $('sel-toggle').hidden = selectMode;
  $('sel-panel').hidden = !selectMode;
  const box = $('track-list');
  if (box) box.classList.toggle('selecting', selectMode);
  const head = $('track-head');
  const thIdx = head ? head.querySelector('.th-idx') : null;
  if (!selectMode) {
    if (thIdx) { thIdx.innerHTML = '#'; thIdx.classList.remove('sel-all'); thIdx.title = ''; }
    return;
  }
  // 清理已不在音乐库里的选中项
  const valid = new Set(all.map(t => t.id));
  selected.forEach(id => { if (!valid.has(id)) selected.delete(id); });
  const list = shown || [];
  const n = selected.size;
  const allOn = list.length > 0 && list.every(t => selected.has(t.id));
  $('sel-count').textContent = '已选 ' + n + ' 首';
  const allBtn = $('sel-all');
  allBtn.textContent = allOn ? '取消全选' : '全选';
  allBtn.disabled = list.length === 0;
  const likeBtn = $('sel-like');
  likeBtn.disabled = n === 0;
  likeBtn.textContent = n ? '♥ 收藏（' + n + '）' : '♥ 收藏';
  const addBtn = $('sel-add');
  addBtn.disabled = n === 0;
  addBtn.textContent = n ? '＋ 加入合集（' + n + '）' : '＋ 加入合集';
  if (thIdx) {
    thIdx.innerHTML = `<span class="sel-check${allOn ? ' on' : ''}">${allOn ? CHECK_ICON : ''}</span>`;
    thIdx.classList.add('sel-all');
    thIdx.title = allOn ? '取消全选' : '全选当前列表';
  }
}
function enterSelect() {
  if (!all.length) { toast('音乐库还是空的，先读取本地歌曲吧'); return; }
  selectMode = true;
  selected.clear();
  renderList();
  updateSelectUI();
  toast('多选模式：点歌曲勾选，可全选后批量加入合集或收藏', 2600);
}
function exitSelect(silent) {
  const had = selected.size;
  if (!selectMode && !had) return;
  selectMode = false;
  selected.clear();
  renderList();
  updateSelectUI();
  if (!silent && had > 0) toast('已取消多选，已选歌曲全部清空');
}
function toggleSelectId(id) {
  if (!selectMode) return;
  if (selected.has(id)) selected.delete(id); else selected.add(id);
  const row = document.querySelector(`.track-row[data-id="${id}"]`);
  if (row) {
    const on = selected.has(id);
    row.classList.toggle('selected', on);
    const c = row.querySelector('.sel-cell');
    if (c) { c.classList.toggle('on', on); c.innerHTML = on ? CHECK_ICON : ''; }
  }
  updateSelectUI();
}
function toggleSelectAll() {
  if (!selectMode) return;
  const list = shown || [];
  if (!list.length) return;
  const allOn = list.every(t => selected.has(t.id));
  if (allOn) selected.clear();
  else list.forEach(t => selected.add(t.id));
  renderList();
  updateSelectUI();
}
function batchLikeSelected() {
  if (!selected.size) { toast('请先勾选歌曲'); return; }
  let added = 0;
  selected.forEach(id => {
    if (all.some(t => t.id === id) && !liked.has(id)) { liked.add(id); added++; }
  });
  saveLocal();
  $('nav-count-liked').textContent = liked.size;
  renderList();
  updateSelectUI();
  toast(added ? `已收藏 ${added} 首` : '选中的歌曲都已在「我喜欢的」里');
}
function batchAddToCollection() {
  if (!selected.size) { toast('请先勾选要加入合集的歌曲'); return; }
  openAddPickMulti(Array.from(selected));
}
function renderList() {
  const list = computeShown();
  const head = $('track-head');
  const box = $('track-list');
  if (!all.length) {
    /* 空音乐库：在列表中间显示「读取歌曲」引导（原地读取，不复制文件） */
    if (head) head.style.display = 'none';
    selectMode = false; selected.clear();
    syncSelectBar(); updateSelectUI();
    box.classList.add('has-empty');
    box.innerHTML = `
      <div class="empty-state" id="empty-state">
        <div class="empty-art">♫</div>
        <div class="empty-title">音乐库还是空的</div>
        <div class="empty-sub">读取你电脑里的歌曲开始聆听，支持 FLAC / MP3 / OGG / WAV / M4A 等格式；歌曲原地读取、不复制不占额外空间；也可以点右上角「搜歌下载」在线获取</div>
        <div class="empty-actions">
          <button class="btn-dl empty-import-btn" id="empty-import-btn"><span class="dl-ico">＋</span> 读取歌曲</button>
          <button class="btn-ghost empty-folder-btn" id="empty-folder-btn" title="选择整个文件夹，原地读取其中的歌曲与同名 .lrc 歌词，不复制文件">读取整个文件夹</button>
        </div>
        <div class="empty-tip">读取的歌曲留在原来的磁盘位置，不占 C 盘空间 · 支持一次多选 · 同名 .lrc 歌词会一起识别</div>
      </div>`;
    $('empty-import-btn').onclick = () => pickAndReference('files');
    $('empty-folder-btn').onclick = () => pickAndReference('folder');
    $('list-foot').textContent = '共 0 首 · 读取歌曲后即可在网页内无损播放（原位置读取，不复制）';
    return;
  }
  if (head) head.style.display = '';
  syncSelectBar();
  if (!list.length) {
    box.classList.add('has-empty');
    const msg = view === 'liked' ? '还没有收藏的歌曲，点歌曲右侧的 ♡ 即可收藏'
      : view === 'recent' ? '还没有播放记录，播放过的歌曲会出现在这里'
      : (view === 'artist' && artistFilter) ? `「${esc(artistFilter)}」下没有可显示的歌曲`
      : search ? `没有找到与「${esc(search)}」匹配的歌曲` : '这里还没有歌曲';
    box.innerHTML = `<div class="empty-state small"><div class="empty-art">⌕</div><div class="empty-title">${msg}</div><div class="empty-sub">换个关键词，或清空搜索 / 筛选条件再试</div></div>`;
    $('list-foot').textContent = `共 0 首 · 音乐库共 ${all.length} 首`;
    updateSelectUI();
    return;
  }
  const frag = document.createDocumentFragment();
  list.forEach((t, idx) => {
    const row = document.createElement('div');
    const isSel = selectMode && selected.has(t.id);
    row.className = 'track-row' + (t.id === currentId ? ' active' : '') + (isSel ? ' selected' : '');
    row.dataset.id = t.id;
    const badge = t.ext.toUpperCase();
    const quality = t.bit_depth && t.sample_rate
      ? `${t.bit_depth}bit / ${(t.sample_rate / 1000).toFixed(1)}kHz` : fmtSize(t.size);
    row.innerHTML = `
      ${selectMode
        ? `<div class="sel-cell${isSel ? ' on' : ''}">${isSel ? CHECK_ICON : ''}</div>`
        : `<div class="idx">${String(idx + 1).padStart(2, '0')}</div>`}
      <div class="t-main">
        <div class="t-thumb" style="${t.cover ? '' : 'background:' + fallbackStyle(t.title)}">${coverThumb(t)}</div>
        <div style="min-width:0">
          <div class="t-title">${esc(t.title)}</div>
          <div class="t-sub">${esc(t.album || t.name || t.file)}</div>
          <div class="t-sub t-sub-m">${esc([t.artist, t.album].filter(Boolean).join(' · ') || t.name || t.file)}</div>
        </div>
      </div>
      <div class="t-cell ${t.artist ? '' : 'empty'}">${esc(t.artist || '未知歌手')}</div>
      <div class="t-cell t-album ${t.album ? '' : 'empty'}">${esc(t.album || '—')}</div>
      <div class="t-fmt"><span class="fmt ${t.ext === 'flac' ? 'lossless' : ''}">${badge}</span></div>
      <div class="t-dur" title="${quality}">${t.duration ? fmtTime(t.duration) : '—'}</div>
      <div class="t-add" data-add="${t.id}" title="加入自建合集">＋</div>
      <div class="t-next ${insertedQueue.some(x => x.type === 'local' && x.id === t.id) ? 'queued' : ''}" data-next="${t.id}" title="插播：下一首播放">${NEXT_ICON}</div>
      <div class="t-like ${liked.has(t.id) ? 'on' : ''}" data-like="${t.id}">${liked.has(t.id) ? '♥' : '♡'}</div>
      <div class="t-hide" data-hide="${t.id}" title="移出歌单（只从歌单隐藏，不删除本地文件，可在 设置 → 已移出歌单 恢复）">${HIDE_ICON}</div>
      <div class="t-del" data-del="${t.id}" title="删除本地歌曲（从读取的文件夹中删除音乐文件）">${TRASH_ICON}</div>`;
    row.onclick = e => {
      if (selectMode) { toggleSelectId(t.id); return; }
      const addEl = e.target.closest('.t-add');
      if (addEl) {
        openAddPick({title: t.title, artist: t.artist || '', album: t.album || '', duration: t.duration || 0, file: t.file});
        return;
      }
      const nextEl = e.target.closest('.t-next');
      if (nextEl) { queueNext(Number(nextEl.dataset.next)); return; }
      const hideEl = e.target.closest('.t-hide');
      if (hideEl) { hideTrack(t); return; }
      const delEl = e.target.closest('.t-del');
      if (delEl) { deleteLocalTrack(t); return; }
      if (e.target.dataset.like) {
        const id = Number(e.target.dataset.like);
        liked.has(id) ? liked.delete(id) : liked.add(id);
        saveLocal();
        e.target.classList.toggle('on', liked.has(id));
        e.target.textContent = liked.has(id) ? '♥' : '♡';
        $('nav-count-liked').textContent = liked.size;
        if (id === currentId) syncLikeBtn();
        return;
      }
      playAt(t.id);
    };
    frag.appendChild(row);
  });
  box.classList.remove('has-empty');
  box.innerHTML = '';
  box.appendChild(frag);
  $('list-foot').textContent = `共 ${list.length} 首 · 总计 ${fmtSize(list.reduce((s, t) => s + t.size, 0))} · 网页内无损直出，也可一键切到 PotPlayer`;
  updateSelectUI();
}

/* ---------- 当前曲目展示 ---------- */
function showTrack(t) {
  if (!t) return;
  onlineCoverToken++;   // 已切回本地曲目：作废还没返回的在线封面请求
  $('now-title').textContent = t.title;
  $('now-artist').textContent = [t.artist, t.album].filter(Boolean).join(' · ') || t.name || t.file;
  const tags = [];
  tags.push(`<span class="tag hi">${t.ext.toUpperCase()}</span>`);
  if (t.sample_rate) tags.push(`<span class="tag">${t.bit_depth}bit / ${(t.sample_rate / 1000).toFixed(1)}kHz</span>`);
  if (t.duration) tags.push(`<span class="tag">${fmtTime(t.duration)}</span>`);
  tags.push(`<span class="tag">${fmtSize(t.size)}</span>`);
  const tagHtml = tags.join('');
  $('now-tags').innerHTML = tagHtml;
  $('np-tags').innerHTML = tagHtml;
  $('np-title').textContent = t.title;
  $('np-artist').textContent = [t.artist, t.album].filter(Boolean).join(' · ') || t.name || t.file;

  const total = t.duration || 0;
  setProgress(0, total || 1);

  // 舞台封面 + 放大页封面（无封面时用渐变占位）
  setPlayerCover(t.cover || '', t.title);
  if (!t.cover) applyFallbackColor(t.title);
  syncLikeBtn();
  if (window.DhhFx) window.DhhFx.onTrack(t);
  loadLyric(t);
}
/* 设置舞台封面与放大页封面（本地曲目、在线歌曲、封面异步到达后共用）；cover 为空时显示渐变占位 */
function setPlayerCover(cover, title) {
  const img = $('cover-img'), fb = $('cover-fallback');
  if (cover) {
    img.src = cover;
    img.onload = () => { img.classList.add('show'); fb.style.display = 'none'; pickColor(img); };
    img.onerror = () => { img.classList.remove('show'); fb.style.display = 'grid'; fb.textContent = title; fb.style.background = fallbackStyle(title); };
  } else {
    img.classList.remove('show');
    if (img.getAttribute('src')) img.removeAttribute('src');
    fb.style.display = 'grid'; fb.textContent = title;
    fb.style.background = fallbackStyle(title);
  }
  const nImg = $('np-cover'), nFb = $('np-cover-fallback');
  if (cover) {
    nImg.src = cover;
    nImg.onload = () => { nImg.classList.add('show'); nFb.style.display = 'none'; $('np-bg').style.backgroundImage = `url(${cover})`; };
    nImg.onerror = () => { nImg.classList.remove('show'); nFb.style.display = 'grid'; nFb.textContent = title; nFb.style.background = fallbackStyle(title); };
  } else {
    nImg.classList.remove('show');
    if (nImg.getAttribute('src')) nImg.removeAttribute('src');
    nFb.style.display = 'grid'; nFb.textContent = title;
    nFb.style.background = fallbackStyle(title);
    $('np-bg').style.backgroundImage = fallbackStyle(title);
  }
}
function applyFallbackColor(str) {
  // 只让舞台光晕跟随封面/占位色变化；主题色（--accent 等）由「设置 → 界面外观」统一控制，不再被封面覆盖
  const c = fallbackStyle(str);
  const h = c.match(/hsl\((\d+)/)[1];
  $('stage-glow').style.background = `radial-gradient(420px 260px at 22% 50%, hsla(${h},65%,58%,.22), transparent 70%)`;
}
function pickColor(img) {
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 24;
    const x = c.getContext('2d');
    x.drawImage(img, 0, 0, 24, 24);
    const d = x.getImageData(0, 0, 24, 24).data;
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] > 180 && (Math.max(d[i], d[i+1], d[i+2]) - Math.min(d[i], d[i+1], d[i+2])) > 25) {
        r += d[i]; g += d[i+1]; b += d[i+2]; n++;
      }
    }
    if (!n) return;
    const hsl = rgbToHsl(Math.round(r/n), Math.round(g/n), Math.round(b/n));
    const h = Math.round(hsl[0] * 360), s = Math.min(72, Math.max(42, Math.round(hsl[1] * 100)));
    $('stage-glow').style.background = `radial-gradient(420px 260px at 22% 50%, hsla(${h},${s}%,58%,.22), transparent 70%)`;
  } catch (e) {}
}
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0, s = 0, l = (mx + mn) / 2;
  if (d) {
    s = d / (1 - Math.abs(2 * l - 1));
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
  }
  return [h, s, l];
}
function syncLikeBtn() {
  const on = !audioOnline && currentId !== null && liked.has(currentId);
  ['btn-like', 'np-like'].forEach(id => {
    $(id).textContent = on ? '♥' : '♡';
    $(id).classList.toggle('liked', on);
  });
}
function setProgress(cur, total) {
  const pct = total > 0 ? Math.min(100, cur / total * 100) : 0;
  ['progress-fill', 'np-progress-fill'].forEach(id => $(id).style.width = pct + '%');
  ['progress-thumb', 'np-progress-thumb'].forEach(id => $(id).style.left = pct + '%');
  ['time-cur', 'np-time-cur'].forEach(id => $(id).textContent = fmtTime(cur));
  ['time-total', 'np-time-total'].forEach(id => $(id).textContent = fmtTime(total));
}
function syncPlayUI() {
  ['vinyl', 'np-vinyl'].forEach(id => $(id).classList.toggle('playing', playing));
  ['tonearm', 'np-tonearm'].forEach(id => $(id).classList.toggle('playing', playing));
  ['btn-play', 'np-play'].forEach(id => $(id).textContent = playing ? '❚❚' : '▶');
  $('live-dot').classList.toggle('on', playing);
  if (audioCollection && !audioOnline) {
    // 合集内本地歌曲：直接读取本地文件播放
    $('now-source').textContent = playing ? '合集播放中 · 读取本地文件' : '合集已暂停 · 本地文件';
    $('engine-status').querySelector('.engine-text').textContent = playing ? '合集播放 · 本地直出' : '合集播放 · 已就绪';
  } else if (audioOnline) {
    if (audioCollection) {
      $('now-source').textContent = playing ? '合集在线试听中 · 不保存本地' : '合集试听已暂停 · 不保存本地';
      $('engine-status').querySelector('.engine-text').textContent = playing ? '合集试听 · 在线流式播放' : '合集试听 · 已就绪';
    } else {
      $('now-source').textContent = playing ? '在线播放中 · 未下载' : '在线试听已暂停';
      $('engine-status').querySelector('.engine-text').textContent = playing ? '在线播放 · 服务端代理' : '在线播放 · 已就绪';
    }
  } else {
    $('now-source').textContent = playing ? '网页内播放中 · 无损直出' : '点击歌曲，网页内直接播放';
    $('engine-status').querySelector('.engine-text').textContent = '网页内播放 · 无损直出';
  }
  // 同步在线列表播放图标
  if (onlineMode) {
    document.querySelectorAll('.online-row').forEach(el => {
      const b = el.querySelector('.ol-play');
      if (!b || el.classList.contains('loading')) return;
      b.textContent = el.classList.contains('active') && playing ? '❚❚' : '▶';
    });
  }
  syncCollRows();
  pushSubtitleState();
}

/* ---------- 播放核心（浏览器内） ---------- */
function ensureAudioGraph() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return;
  }
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AC();
    mediaSource = audioCtx.createMediaElementSource(audio);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 128;
    analyser.smoothingTimeConstant = 0.78;
    freqData = new Uint8Array(analyser.frequencyBinCount);
    mediaSource.connect(analyser);
    analyser.connect(audioCtx.destination);
  } catch (e) {
    console.warn('频谱引擎初始化失败，不影响播放', e);
  }
}
function shuffleArr(arr) {
  const r = arr.slice();
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
}
/* 以当前展示列表为基础重建播放队列；startId 作为当前曲目 */
function rebuildQueue(startId) {
  const ids = shown.map(t => t.id);
  if (!ids.length) { queue = []; qPos = 0; return; }
  if (playMode === 'shuffle') {
    const rest = shuffleArr(ids.filter(id => id !== startId));
    queue = [startId, ...rest];
    qPos = 0;
  } else {
    queue = ids;
    const i = queue.indexOf(startId);
    qPos = i >= 0 ? i : 0;
  }
}
function insertedLabel(item) {
  if (!item) return '';
  return item.type === 'online' ? (item.meta.songname || '在线歌曲') + '（在线）'
    : (all.find(x => x.id === item.id) || {}).title || '';
}
function updateNextHint() {
  const el = $('next-hint');
  const label = insertedLabel(insertedQueue[0]);
  if (label) {
    $('next-hint-text').textContent = '接下来：' + label + (insertedQueue.length > 1 ? ` 等 ${insertedQueue.length} 首` : '');
    el.classList.add('show');
  } else el.classList.remove('show');
}
function updateQueuedRows() {
  document.querySelectorAll('.t-next').forEach(el => {
    el.classList.toggle('queued', insertedQueue.some(x => x.type === 'local' && x.id === Number(el.dataset.next)));
  });
  document.querySelectorAll('.ol-next').forEach(el => {
    el.classList.toggle('queued', insertedQueue.some(x => x.type === 'online' && x.meta.key === el.dataset.insert));
  });
}
function playAt(id, keepQueue, opts) {
  const t = all.find(x => x.id === id);
  if (!t) return;
  const collCtx = opts && opts.collection;
  previewSeq++;   // 丢弃还没返回的合集取链结果
  onlineFetchSeq++;   // 丢弃还没返回的在线取链结果
  audioSwitching = false;   // 本地接管音频，解除上一次在线/合集切换的 error 屏蔽
  audioOnline = false; audioOnlineInserted = false;   // 切回本地曲目
  if (collCtx && collCtx.cid) {
    // 从自建合集里点播的本地歌曲：保留合集上下文，播完/上一首/下一首仍在合集内前进
    audioCollection = true; collPlayingCid = collCtx.cid; collPlayingIdx = collCtx.idx;
    collLoading = false; collFailed = false;
  } else {
    audioCollection = false;
    collPlayingCid = ''; collPlayingIdx = -1; collLoading = false; collFailed = false;
  }
  currentId = id;
  // 点歌只重建主队列；「插播下一首」队列保留（在线插播的歌不会因为点了首本地歌就丢掉），
  // 只移除正在直接播放的这一首，避免播完又被插播队列重播一次
  if (!keepQueue) {
    const before = insertedQueue.length;
    insertedQueue = insertedQueue.filter(x => !(x.type === 'local' && x.id === id));
    rebuildQueue(id);
    if (insertedQueue.length !== before) { updateNextHint(); updateQueuedRows(); }
  }
  showTrack(t);
  ensureAudioGraph();
  // 按文件名定位音频（稳定标识），避免歌单增删导致 id 偏移而播错歌
  audioTrackId = id;
  lastPos = 0; pendingSeekPos = null;
  reloadToken++; clearReloadWatchdog();   // 让之前排队的恢复回调作废
  audio.src = '/audio/' + id + '?file=' + encodeURIComponent(t.file);
  audio.volume = Number($('volume').value);
  audio.play().then(() => {
    playing = true; syncPlayUI();
  }).catch(err => {
    playing = false; syncPlayUI();
    if (audio.error) reloadAudioAt(0, true);   // 元素处于错误状态时自动重载一次
    else toast('播放失败：' + (err && err.message || '未知错误'));
  });
  recent = [id, ...recent.filter(x => x !== id)].slice(0, 50);
  saveLocal();
  $('nav-count-recent').textContent = recent.length;
  highlightRow();
  updateNextHint();
  updateQueuedRows();
  syncCollRows();
}
/* 插播下一首：只入插播队列，不动 queue/qPos，因此插播前后的后续顺序完全不变 */
function queueNext(id) {
  const t = all.find(x => x.id === id);
  if (!t) return;
  insertedQueue = insertedQueue.filter(x => !(x.type === 'local' && x.id === id));
  insertedQueue.push({type: 'local', id});
  updateNextHint();
  updateQueuedRows();
  toast('已插播下一首：' + t.title);
}
/* 在线歌曲插播：把搜索结果里的在线歌插入队列，播完仍回到本地歌单 */
function queueOnlineNext(meta) {
  if (!meta || !meta.key) return;
  insertedQueue = insertedQueue.filter(x => !(x.type === 'online' && x.meta.key === meta.key));
  insertedQueue.push({type: 'online', meta});
  updateNextHint();
  updateQueuedRows();
  toast('已插播下一首（在线）：' + (meta.songname || '未命名'));
}
function updateModeUI() {
  const info = {order:{label:'顺序播放',ico:'≡'}, shuffle:{label:'随机播放',ico:'⤨'}, 'repeat-one':{label:'单曲循环',ico:'↻'}}[playMode];
  $('mode-label').textContent = info.label;
  $('mode-ico').textContent = info.ico;
  document.querySelectorAll('.mode-opt').forEach(o => o.classList.toggle('active', o.dataset.mode === playMode));
}
/* 切换播放模式：以当前歌曲为起点按新模式重建队列 */
function setPlayMode(mode) {
  playMode = mode;
  insertedQueue = [];
  updateModeUI();
  const startId = currentId !== null ? currentId : (shown.length ? shown[0].id : null);
  if (startId !== null) rebuildQueue(startId);
  updateNextHint();
  updateQueuedRows();
  toast('播放模式：' + {order:'顺序播放',shuffle:'随机播放','repeat-one':'单曲循环'}[mode]);
}
/* 消费插播队列队首：本地歌走 playAt，在线歌走在线取链播放（播完继续本地队列） */
function consumeInserted() {
  const item = insertedQueue.shift();
  updateNextHint(); updateQueuedRows();
  if (!item) return;
  if (item.type === 'online') playOnlineInserted(item.meta);
  else playAt(item.id, true);
}
/* 前进 / 后退：合集试听在合集歌曲间切换；本地播放优先消费插播队列，之后沿 queue 移动 */
function step(delta) {
  if (audioCollection) {
    const songs = (currentCollection && currentCollection.songs) || [];
    const n = songs.length;
    if (!n || collPlayingIdx < 0) return;
    let next;
    if (playMode === 'shuffle' && n > 1) {
      do { next = Math.floor(Math.random() * n); } while (next === collPlayingIdx);
    } else {
      next = (collPlayingIdx + delta + n) % n;
    }
    if (next === collPlayingIdx) {
      // 只有一首 / 单曲循环：重播当前
      if (audio.error || collFailed) { playCollectionAt(collPlayingIdx); return; }
      try { audio.currentTime = 0; } catch (e) {}
      audio.play().catch(() => playCollectionAt(collPlayingIdx));
      return;
    }
    playCollectionAt(next);
    return;
  }
  if (audioOnline && !audioOnlineInserted && onlineMode) {
    toast('在线试听不支持切歌，可点「插播」加入播放队列，或切回「自行导入」'); return;
  }
  if (audioOnline && currentId === null && delta > 0 && insertedQueue.length) {
    // 还没有本地播放头（如空歌单 / 只听了在线歌）：优先消费插播队列
    consumeInserted(); return;
  }
  // 在线试听（普通试听或插播在线歌）：允许结束它并继续插播队列 / 本地歌单
  if (audioOnline) {
    if (currentId === null && !shown.length) {
      // 空歌单且没有可播的本地歌：停掉在线试听
      try { audio.pause(); } catch (e) {}
      audioOnline = false; audioOnlineInserted = false;
      playing = false; syncPlayUI();
      return;
    }
    audioOnline = false; audioOnlineInserted = false;
  }
  if (currentId === null) {
    if (shown.length) playAt(shown[0].id);
    else { playing = false; syncPlayUI(); }
    return;
  }
  if (delta > 0) {
    if (insertedQueue.length) { consumeInserted(); return; }
    if (playMode === 'repeat-one') {
      try { audio.currentTime = 0; } catch (e) {}
      audio.play().catch(() => reloadAudioAt(0, true));
      return;
    }
  }
  if (!queue.length) rebuildQueue(currentId);
  qPos += delta;
  if (qPos < 0) qPos = queue.length - 1;
  if (qPos >= queue.length) {
    if (playMode === 'shuffle') rebuildQueue(currentId);
    else qPos = 0;
  }
  const nextId = queue[qPos];
  if (nextId) playAt(nextId, true);
}
function togglePlay() {
  if (audioOnline) {
    // 在线试听：只做播放/暂停，不触发本地曲目重建
    if (!audio.src) return;
    if (audio.paused) audio.play().catch(() => toast('在线播放失败，请重试点选该歌曲'));
    else audio.pause();
    return;
  }
  if (currentId === null) { if (shown.length) playAt(shown[0].id); else toast('歌单为空'); return; }
  ensureAudioGraph();
  // 还没为当前曲目设置过音源（例如页面打开直接点播放按钮）：按当前曲目开始播放
  if (audioTrackId !== currentId || !audio.getAttribute('src')) { playAt(currentId); return; }
  if (audio.error) {
    // 音频元素进入错误状态后 play()/seek 都会失效：强制重建并从安全位置继续
    const d = lastKnownDuration();
    const pos = isFinite(d) && d > 0 ? Math.min(lastPos, Math.max(0, d - 0.8)) : lastPos;
    reloadAudioAt(pos, true);
    return;
  }
  if (audio.paused) {
    if (audio.ended) { try { audio.currentTime = 0; } catch (e) {} }
    audio.play().catch(err => {
      if (audio.error) reloadAudioAt(lastPos, true);
      else toast('播放失败：' + (err && err.message || '未知错误'));
    });
  } else audio.pause();
}
function highlightRow() {
  document.querySelectorAll('.track-row').forEach(r => r.classList.toggle('active', Number(r.dataset.id) === currentId));
  const active = document.querySelector('.track-row.active');
  if (active) active.scrollIntoView({block:'nearest', behavior:'smooth'});
}
/* 音频元素意外进入错误状态（连接中断、服务重启、文件暂时不可用等）后，
   <audio> 会一直拒绝 play()/seek，表现为「卡住、点播放没反应、拖进度条也没用」。
   这里重新 load() 曲目并恢复到中断前的位置继续播放。 */
function currentAudioSrc() {
  // 以当前曲目为准重新拼地址：即使 audio 元素的 src 被改坏/指向失效地址也能恢复
  const t = all.find(x => x.id === currentId);
  if (t) return '/audio/' + t.id + '?file=' + encodeURIComponent(t.file);
  if (audio.getAttribute('src')) return audio.src;
  return '';
}
function lastKnownDuration() {
  return (audio.duration && isFinite(audio.duration)) ? audio.duration : lastDuration;
}
function clearReloadWatchdog() {
  if (reloadWatchdog) { clearTimeout(reloadWatchdog); reloadWatchdog = 0; }
}
/* 强制重建音频管线：从 error/卡死态恢复时，仅 audio.load() 不足以清掉解码器错误，
   必须无条件重设 src（带唯一参数避免浏览器复用旧请求/缓存），与 playAt 的恢复原理一致。 */
function reloadAudioAt(pos, autoplay) {
  if (audioOnline) return false;   // 在线代理流不走本地重建逻辑
  const src = currentAudioSrc();
  if (!src) return false;
  const wantPlay = autoplay !== false;
  const token = ++reloadToken;
  clearReloadWatchdog();
  pendingSeekPos = Math.max(0, Number(pos) || 0);
  const apply = () => {
    if (token !== reloadToken) return;   // 已被更新的一次重载取代
    if (pendingSeekPos != null) {
      const d = audio.duration;
      let p = pendingSeekPos;
      if (isFinite(d) && d > 0) p = Math.min(p, Math.max(0, d - 0.5));
      pendingSeekPos = null;
      try { audio.currentTime = p; } catch (e) {}
      lastPos = p;
    }
    if (wantPlay) {
      audio.play().then(() => { playing = true; syncPlayUI(); }).catch(() => {});
    }
  };
  try {
    const sep = src.includes('?') ? '&' : '?';
    audio.src = src + sep + '_r=' + token;   // 无条件重设，强制重建请求
  } catch (e) {
    return false;
  }
  if (audio.readyState >= 1 && isFinite(audio.duration)) apply();
  else audio.addEventListener('loadedmetadata', apply, { once: true });
  // 看门狗：4 秒后若仍卡在 error/未就绪，直接重开当前曲目兜底，避免永久无响应
  reloadWatchdog = setTimeout(() => {
    if (token !== reloadToken) return;
    if (audio.error || audio.readyState < 2) {
      toast('音频恢复超时，正在重新载入…');
      playAt(currentId);
    }
  }, 4000);
  return true;
}
function seekToRatio(ratio) {
  const r = Math.max(0, Math.min(1, ratio));
  if (audioOnline) {
    // 在线代理流支持 Range，直接 seek；出错时不重建本地 src
    const d = audio.duration;
    if (!d || !isFinite(d)) return;
    try { audio.currentTime = Math.min(r * d, Math.max(0, d - 0.6)); } catch (e) {}
    return;
  }
  // 末尾留足余量：HTTP Range 流 seek 到 seekable 末端附近易触发解码 error/卡死
  const safeTail = d => (isFinite(d) && d > 1 ? d - 0.6 : Math.max(0, (d || 0) * 0.98));
  if (audio.error) {
    // 元素处于错误状态：强制重建后从拖到的位置继续
    const d = lastKnownDuration();
    const target = d > 0 ? Math.min(r * d, safeTail(d)) : lastPos;
    reloadAudioAt(target, true);
    return;
  }
  const d = audio.duration;
  if (!d || !isFinite(d)) return;
  const target = Math.min(r * d, safeTail(d));
  try { audio.currentTime = target; } catch (e) {}
}
function bindSeek(barEl) {
  const calc = e => {
    const r = barEl.getBoundingClientRect();
    return r.width > 0 ? (e.clientX - r.left) / r.width : 0;
  };
  let dragging = false, pid = 0, timer = 0, lastRatio = null;
  let dragWasPlaying = false; // 拖拽前是否在播放：松手后若因到末尾停下要恢复/切歌
  const SEEK_THROTTLE = 90; // 拖动中每 90ms 最多 seek 一次，避免高频 seek 把媒体管线打到 error 状态
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = 0; }
    if (lastRatio != null) { const v = lastRatio; lastRatio = null; seekToRatio(v); }
  };
  const move = ev => {
    if (!dragging || (ev.pointerId != null && ev.pointerId !== pid)) return;
    lastRatio = calc(ev);
    if (!timer) timer = setTimeout(flush, SEEK_THROTTLE);
  };
  const end = ev => {
    if (!dragging) return;
    if (ev && ev.pointerId != null && ev.pointerId !== pid) return;
    dragging = false;
    seekDragging = false;
    if (timer) { clearTimeout(timer); timer = 0; }
    if (lastRatio != null) { const v = lastRatio; lastRatio = null; seekToRatio(v); }
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    window.removeEventListener('blur', end);
    if (audio.error && !audioOnline) {
      // 拖到末尾附近触发了解码错误：松手时主动重建恢复，不等 error 事件（它可能已过去）
      const d = lastKnownDuration();
      const pos = isFinite(d) && d > 0 ? Math.min(lastPos, Math.max(0, d - 0.8)) : lastPos;
      reloadAudioAt(pos, dragWasPlaying);
    } else if (dragWasPlaying) {
      // 拖拽到最末尾时播放可能已在拖拽中停止（ended 被延后），松手后统一处理：停在末尾就正常切下一首
      if (audio.ended) {
        try { step(1); } catch (e) {}
      } else if (audio.paused) {
        audio.play().catch(() => {});
      }
    }
    dragWasPlaying = false;
  };
  barEl.addEventListener('pointerdown', e => {
    if (e.button != null && e.button !== 0) return;
    e.preventDefault();
    if (dragging) end();
    dragging = true;
    seekDragging = true;
    pid = e.pointerId != null ? e.pointerId : 0;
    dragWasPlaying = !audio.paused && !audio.ended && !audio.error;
    try { barEl.setPointerCapture(pid); } catch (err) {}
    seekToRatio(calc(e));
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    window.addEventListener('blur', end);
  });
}

/* ---------- 歌词 ---------- */
function parseLrc(text) {
  const out = [];
  text.split(/\r?\n/).forEach(line => {
    const m = line.match(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/);
    if (m) {
      const t = Number(m[1]) * 60 + Number(m[2]) + Number((m[3] || '0').padEnd(3, '0')) / 1000;
      const content = line.replace(/\[[^\]]+\]/g, '').trim();
      out.push({t, content});
    }
  });
  return out.sort((a, b) => a.t - b.t);
}
function renderLyricBoxes(emptySide, emptyNp) {
  const linesHtml = () => lyricLines.map((l, i) => `<div class="line" data-i="${i}">${esc(l.content) || '&nbsp;'}</div>`).join('');
  $('lyric-body').innerHTML = lyricLines.length ? linesHtml() : emptySide;
  $('np-lyric-lines').innerHTML = lyricLines.length ? linesHtml() : emptyNp;
  syncNpLyricPad();
}
/* 放大页歌词上下留白：让第一句（作词/作曲等）和最后一句（制作人/版权等）也能滚到视觉中心，
   否则首尾行只能贴在被渐隐遮罩盖住的容器边缘，手动滑动永远滑不到它们 */
function syncNpLyricPad() {
  const sc = $('np-lyric-scroll');
  const lines = $('np-lyric-lines');
  if (!sc || !lines) return;
  const h = sc.clientHeight;
  if (!h) return;
  const pad = Math.max(20, Math.round(h / 2 - 24));
  if (lines.style.paddingTop !== pad + 'px') {
    lines.style.paddingTop = pad + 'px';
    lines.style.paddingBottom = pad + 'px';
  }
}
/* ---------- 歌词加载：本地（含子文件夹）/ 在线播放自动匹配 ---------- */
let lyricCtx = null;          // 当前歌曲的歌词归属：本地曲目或在线播放
let lyricResults = [], lyricSearchSeq = 0, lyricModalCtx = null;

function durSec(v) {
  if (typeof v === 'number') return v > 0 ? v : 0;
  const s = String(v || '').trim();
  const m = s.match(/^(\d+):(\d{1,2})(?:\.\d+)?$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  const n = parseFloat(s);
  return isFinite(n) && n > 0 ? n : 0;
}
/* 无歌词时的占位：说明自动查找范围 + 「在线搜索歌词」「导入 .lrc 歌词」按钮 */
function lyricEmptyHtml(side, opts) {
  opts = opts || {};
  const np = side === 'np';
  const cls = np ? 'np-lyric-empty' : 'lyric-empty';
  const title = (lyricCtx && lyricCtx.title) || '';
  const head = opts.head || (title ? `「${esc(title)}」暂无歌词` : '暂无歌词');
  const sub = opts.sub || '会优先读取音频内嵌歌词，并在歌曲所在文件夹及子文件夹、音乐库「歌词」里自动查找同名 .lrc';
  const actions = opts.actions === false ? '' : `
    <div class="lyric-empty-actions">
      <button class="lyric-empty-btn primary" data-lyric-act="search">⌕ 在线搜索歌词</button>
      <button class="lyric-empty-btn" data-lyric-act="import">导入 .lrc 歌词</button>
    </div>`;
  return `<p class="${cls}">${head}<br><span>${sub}</span></p>${actions}`;
}
function lyricNowSec() { return audio.currentTime || lastPos || 0; }

function applyLyricText(lrc, ctxKey) {
  if (ctxKey && (!lyricCtx || lyricCtx.key !== ctxKey)) return false;
  hideLyricLock();
  lyricLines = parseLrc(lrc || '');
  activeLyricIdx = -1;
  if (window.DhhFx) window.DhhFx.onLyric(lyricLines);
  renderLyricBoxes(lyricEmptyHtml('side'), lyricEmptyHtml('np'));
  if (lyricLines.length) syncLyric(lyricNowSec(), true);
  pushSubtitleState();
  return true;
}

function loadLyric(t) {
  // 引用目录曲目的 file 为 @hash/文件名（唯一标识），歌词文件名用真实文件名 name
  const base = (t.name || t.file).replace(/\.[^.]+$/, '');
  const key = t.file;
  lyricCtx = {
    kind: 'local', key: key, file: t.file, base: base,
    title: t.title || base, artist: t.artist || '', album: t.album || '',
    duration: Number(t.duration) || 0
  };
  hideLyricLock();   // 切歌时清除手动浏览锁定态
  const seq = ++lyricReqSeq;   // 请求代次：切歌后旧请求返回时直接丢弃，避免多版本串词
  if (lyricLoadedFor === key) {
    // 同一首歌重播/单曲循环时歌词缓存未变，但特效脚本需要重新挂载时间轴
    if (window.DhhFx) window.DhhFx.onLyric(lyricLines);
    pushSubtitleState();
    return;
  }
  lyricLoadedFor = key;
  activeLyricIdx = -1;
  pushSubtitleState();
  api('/api/lyric?name=' + encodeURIComponent(base) + '&file=' + encodeURIComponent(t.file)).then(d => {
    if (seq !== lyricReqSeq || lyricLoadedFor !== key) return;   // 已被后续切歌取代
    lyricLines = d.lrc ? parseLrc(d.lrc) : [];
    if (window.DhhFx) window.DhhFx.onLyric(lyricLines);
    renderLyricBoxes(lyricEmptyHtml('side'), lyricEmptyHtml('np'));
    if (lyricLines.length) syncLyric(lyricNowSec(), true);
    pushSubtitleState();
  });
}
/* 在线播放：按 歌名+歌手+时长 向服务端查在线歌词（LRCLIB / 网易云），不用下载 */
function loadOnlineLyric(info) {
  const seq = ++lyricReqSeq;
  const key = 'online:' + (info.key || '');
  lyricCtx = {
    kind: 'online', key: key, onlineKey: info.key || '',
    title: info.title || '', artist: info.artist || '',
    album: info.album || '', duration: durSec(info.duration)
  };
  lyricLoadedFor = key;
  activeLyricIdx = -1;
  lyricLines = [];
  hideLyricLock();
  pushSubtitleState();
  renderLyricBoxes(
    '<p class="lyric-empty">正在加载在线歌词…</p>',
    '<p class="np-lyric-empty">正在加载在线歌词…</p>'
  );
  const p = new URLSearchParams({
    title: info.title || '', artist: info.artist || '',
    album: info.album || '', duration: String(info.duration || '')
  });
  api('/api/online/lyric?' + p.toString()).then(d => {
    if (seq !== lyricReqSeq || lyricLoadedFor !== key) return;   // 已切到别的歌
    lyricLines = d && d.lrc ? parseLrc(d.lrc) : [];
    if (window.DhhFx) window.DhhFx.onLyric(lyricLines);
    renderLyricBoxes(
      lyricEmptyHtml('side', { head: '暂无这首歌的在线歌词', sub: '可在线搜索其它版本歌词，或导入本地 .lrc' }),
      lyricEmptyHtml('np', { head: '暂无在线歌词', sub: '可在线搜索其它版本歌词，或导入本地 .lrc' })
    );
    if (lyricLines.length) syncLyric(lyricNowSec(), true);
    pushSubtitleState();
  }).catch(() => {
    if (seq !== lyricReqSeq || lyricLoadedFor !== key) return;
    lyricLines = [];
    renderLyricBoxes(
      lyricEmptyHtml('side', { head: '在线歌词加载失败', sub: '请检查网络，或直接在线搜索歌词' }),
      lyricEmptyHtml('np', { head: '在线歌词加载失败', sub: '请检查网络，或直接在线搜索歌词' })
    );
    pushSubtitleState();
  });
}

/* ---------- 歌词搜索弹窗：显示 歌词、歌手、时长，供用户挑选正确版本 ---------- */
function openLyricModal(prefill) {
  if (!lyricCtx) { toast('请先播放一首歌曲'); return; }
  lyricModalCtx = lyricCtx;
  const m = $('lyric-modal');
  if (!m) return;
  m.hidden = false;
  const kw = $('lyric-keyword');
  kw.value = typeof prefill === 'string' ? prefill : [lyricCtx.title, lyricCtx.artist].filter(Boolean).join(' ');
  $('lyric-msg').textContent = '';
  lyricResults = [];
  renderLyricCurrent();
  runLyricSearch(true);   // 首次自动搜索：不带关键词，结果只保留歌名对得上的版本
  setTimeout(() => { try { kw.focus(); kw.select(); } catch (e) {} }, 40);
}
function closeLyricModal() {
  const m = $('lyric-modal');
  if (m) m.hidden = true;
  lyricSearchSeq++;   // 丢弃还在进行中的搜索结果
  lyricModalCtx = null;
  lyricResults = [];
}
function renderLyricCurrent() {
  const c = lyricModalCtx;
  const el = $('lyric-current');
  if (!el) return;
  if (!c) { el.innerHTML = ''; return; }
  const liveDur = (c.kind === 'local' && lyricCtx && lyricCtx.key === c.key && isFinite(audio.duration) && audio.duration > 0) ? audio.duration : 0;
  const dur = c.duration || liveDur;
  el.innerHTML = `<span class="lyric-current-label">当前歌曲</span>` +
    `<b>${esc(c.title || '未知歌名')}</b>` +
    `<span class="lyric-current-sep">·</span><span>${esc(c.artist || '未知歌手')}</span>` +
    (c.album ? `<span class="lyric-current-sep">·</span><span class="lyric-current-album" title="${esc(c.album)}">${esc(c.album)}</span>` : '') +
    `<span class="lyric-current-sep">·</span><span>时长 <b>${dur ? fmtLrcTime(dur) : '未知'}</b></span>`;
}
async function runLyricSearch(auto) {
  const ctx = lyricModalCtx;
  if (!ctx) return;
  const q = auto ? '' : ($('lyric-keyword').value || '').trim();
  if (!auto && !q) { $('lyric-msg').textContent = '请输入歌名或歌手'; return; }
  const seq = ++lyricSearchSeq;
  const btn = $('lyric-search-btn');
  btn.disabled = true;
  $('lyric-msg').textContent = '';
  $('lyric-results').innerHTML = '<div class="dl-placeholder">正在搜索歌词，并对比歌名、歌手和时长…</div>';
  const p = new URLSearchParams({
    title: ctx.title || '', artist: ctx.artist || '', duration: String(ctx.duration || '')
  });
  if (ctx.kind === 'local' && ctx.file) p.set('file', ctx.file);   // 服务端会把本文件内嵌歌词作为第一条候选
  if (q) p.set('q', q);   // 不带 q 表示自动搜索（服务端会按歌名过滤掉完全不相关的版本）
  try {
    const d = await api('/api/lyric/search?' + p.toString());
    if (seq !== lyricSearchSeq || lyricModalCtx !== ctx) return;
    if (d.error) {
      $('lyric-results').innerHTML = `<div class="dl-placeholder">${esc(d.error)}</div>`;
      return;
    }
    lyricResults = d.items || [];
    renderLyricResults();
  } catch (e) {
    if (seq !== lyricSearchSeq) return;
    $('lyric-results').innerHTML = '<div class="dl-placeholder">搜索失败：无法连接本地服务或网络不可用</div>';
  } finally {
    if (seq === lyricSearchSeq) btn.disabled = false;
  }
}
function renderLyricResults() {
  const ctx = lyricModalCtx;
  const box = $('lyric-results');
  if (!lyricResults.length) {
    box.innerHTML = '<div class="dl-placeholder">没有找到带时间轴的歌词，换个关键词试试（如只搜歌名），或点下方「导入本地 .lrc」</div>';
    return;
  }
  const curDur = (ctx && ctx.duration) || 0;
  box.innerHTML = lyricResults.map((it, i) => {
    const lines = parseLrc(it.lrc).filter(l => (l.content || '').trim());
    const preview = lines.slice(0, 4).map(l => esc(l.content)).join('<br>');
    const full = lines.map(l => `<div class="lyric-res-line"><span class="lyric-res-ts">${fmtLrcTime(l.t)}</span><span>${esc(l.content)}</span></div>`).join('');
    const cd = Number(it.duration) || 0;
    let durHint = '';
    if (curDur && cd) {
      const diff = Math.abs(curDur - cd);
      if (diff <= 2) durHint = ' <em class="ok">✓ 与当前歌曲一致</em>';
      else if (diff <= Math.max(8, curDur * 0.06)) durHint = ` <em class="ok">✓ 与当前歌曲接近（差 ${Math.round(diff)} 秒）</em>`;
      else durHint = ` <em class="diff">与当前歌曲相差 ${fmtLrcTime(diff)}</em>`;
    }
    let badge = '';
    if (it.match === 'embedded') badge = '<span class="lyric-res-badge match">✓ 本文件内嵌歌词</span>';
    else if (it.match === 'strong') badge = '<span class="lyric-res-badge match">✓ 匹配当前歌曲</span>';
    else if (it.match === 'title_artist') badge = '<span class="lyric-res-badge warn">歌名歌手匹配 · 时长不同</span>';
    else if (it.match === 'title') badge = '<span class="lyric-res-badge">歌名匹配</span>';
    const srcLabel = it.source === 'embedded' ? '音频内嵌' : (it.source === 'netease' ? '网易云' : 'LRCLIB');
    const durHtml = it.match === 'embedded'
      ? '<b>随当前音频</b>'
      : `<b>${cd ? fmtLrcTime(cd) : '未知'}</b>${durHint}`;
    const isMatch = it.match === 'strong' || it.match === 'embedded';
    return `
    <div class="lyric-res-item${isMatch ? ' is-match' : ''}" data-i="${i}">
      <div class="lyric-res-head">
        <span class="lyric-res-title">${esc(it.title || '未知歌名')}</span>
        ${badge}
        <span class="lyric-res-badge src">${esc(srcLabel)}</span>
      </div>
      <div class="lyric-res-meta">
        <span>歌手：<b>${esc(it.artist || '未知')}</b></span>
        ${it.album ? `<span>专辑：${esc(it.album)}</span>` : ''}
        <span>时长：${durHtml}</span>
      </div>
      <div class="lyric-res-preview" data-role="preview">${preview || '<span class="muted">（歌词内容为空）</span>'}${lines.length > 4 ? `<div class="lyric-res-more-tip">…共 ${lines.length} 行歌词，可展开查看全部</div>` : ''}</div>
      <div class="lyric-res-full" data-role="full" hidden>${full}</div>
      <div class="lyric-res-actions">
        <button class="btn-ghost lyric-res-toggle">展开全部歌词</button>
        <button class="dl-download-btn lyric-res-use">使用此歌词</button>
      </div>
    </div>`;
  }).join('');
}
async function useLyricCandidate(it, btn) {
  const ctx = lyricModalCtx || lyricCtx;
  if (!ctx || !it) return;
  const msg = $('lyric-msg');
  if (ctx.kind === 'local') {
    let r;
    try {
      r = await post('/api/lyric/apply', { file: ctx.file, lrc: it.lrc });
    } catch (e) {
      msg.textContent = '无法连接本地服务'; if (btn) btn.disabled = false; return;
    }
    if (r.error) { msg.textContent = r.error; if (btn) btn.disabled = false; return; }
    const applied = applyLyricText(r.lrc, ctx.key);
    closeLyricModal();
    toast(applied ? '已应用歌词并保存，下次播放自动加载' : '歌词已保存，切回该歌曲时生效');
  } else {
    const applied = applyLyricText(it.lrc, ctx.key);
    closeLyricModal();
    toast(applied ? '已应用在线歌词' : '歌词未应用：当前歌曲已切换');
  }
}
/* 导入本地 .lrc：弹出原生选择窗口，读取后立即应用；本地曲目同时保存到 歌词/_manual */
async function pickLyricFile() {
  const ctx = lyricModalCtx || lyricCtx;
  if (!ctx) { toast('请先播放一首歌曲'); return; }
  toast('请在弹出的窗口中选择 .lrc 歌词文件…');
  let r;
  try {
    r = await post('/api/lyric/pick', { file: ctx.kind === 'local' ? ctx.file : '' });
  } catch (e) { toast('无法连接本地服务'); return; }
  if (r.cancelled) return;
  if (r.error) { toast(r.error); return; }
  const applied = applyLyricText(r.lrc, ctx.key);
  if (!$('lyric-modal').hidden) closeLyricModal();
  const name = r.filename ? `：${r.filename}` : '';
  if (!applied) toast('歌词已保存，切回该歌曲时生效');
  else toast((r.saved ? '已导入并应用歌词' : '已应用歌词') + name);
}
function bindLyricTools() {
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('.lyric-empty-btn');
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    const act = b.dataset.lyricAct;
    if (act === 'search') openLyricModal();
    else if (act === 'import') pickLyricFile();
  });
  const ds = $('lyric-drawer-search');
  if (ds) ds.onclick = () => openLyricModal();
  const nls = $('np-lyric-search');
  if (nls) nls.onclick = () => openLyricModal();
  const modal = $('lyric-modal');
  if (!modal) return;
  $('lyric-close').onclick = closeLyricModal;
  $('lyric-cancel').onclick = closeLyricModal;
  modal.addEventListener('click', e => { if (e.target === modal) closeLyricModal(); });
  $('lyric-search-btn').onclick = () => runLyricSearch(false);
  $('lyric-keyword').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); runLyricSearch(false); }
  });
  $('lyric-import-btn').onclick = () => pickLyricFile();
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !$('lyric-modal').hidden) closeLyricModal();
  });
  $('lyric-results').addEventListener('click', async e => {
    const itemEl = e.target.closest('.lyric-res-item');
    if (!itemEl) return;
    const it = lyricResults[Number(itemEl.dataset.i)];
    if (!it) return;
    const toggle = e.target.closest('.lyric-res-toggle');
    if (toggle) {
      const prev = itemEl.querySelector('[data-role="preview"]');
      const full = itemEl.querySelector('[data-role="full"]');
      const show = full.hidden;
      full.hidden = !show;
      prev.hidden = show;
      toggle.textContent = show ? '收起歌词' : '展开全部歌词';
      return;
    }
    const use = e.target.closest('.lyric-res-use');
    if (use && !use.disabled) {
      use.disabled = true;
      await useLyricCandidate(it, use);
    }
  });
}

function syncLyric(sec, force) {
  if (!lyricLines.length) return;
  let idx = -1;
  for (let i = 0; i < lyricLines.length; i++) { if (lyricLines[i].t <= sec) idx = i; else break; }
  if (idx === activeLyricIdx && !force) return;
  activeLyricIdx = idx;
  // 歌词关键词特效：唱到「日落」「下雨」「星空」等词时触发对应全屏动画
  if (idx >= 0 && lyricLines[idx].content && window.DhhFx) window.DhhFx.onLine(lyricLines[idx].content);
  pushSubtitleState();   // 桌面字幕跟随当前歌词行
  syncLyricBox('lyric-body', idx);   // 侧边抽屉歌词始终跟随播放
  // 放大页歌词：手动浏览（锁定某句）时暂停自动滚动，避免把歌词拽回当前句
  if (!npLyricBrowsing) syncLyricBox('np-lyric-scroll', idx);
}
function syncLyricBox(containerId, idx) {
  const box = $(containerId);
  if (!box) return;
  box.querySelectorAll('.line').forEach((el, i) => el.classList.toggle('active', i === idx));
  const active = box.querySelector('.line.active');
  if (active) {
    const target = active.offsetTop - box.clientHeight / 2 + active.clientHeight / 2;
    box.scrollTo({top: Math.max(0, target), behavior: 'smooth'});
  }
}

/* ---------- 放大页歌词：滚轮/拖拽手动浏览 + 锁定行指示条 ---------- */
// 找出当前位于滚动容器视觉中心的歌词行
function npLyricCenterIdx() {
  const sc = $('np-lyric-scroll');
  const lines = sc.querySelectorAll('.line');
  if (!lines.length) return -1;
  const center = sc.scrollTop + sc.clientHeight / 2;
  let best = 0, bestDist = Infinity;
  lines.forEach((el, i) => {
    const c = el.offsetTop + el.offsetHeight / 2;
    const d = Math.abs(c - center);
    if (d < bestDist) { bestDist = d; best = i; }
  });
  return best;
}
function showLyricLock(idx) {
  const sc = $('np-lyric-scroll');
  const lines = sc.querySelectorAll('.line');
  if (idx < 0 || idx >= lines.length || !lyricLines[idx]) { hideLyricLock(); return; }
  npLyricLockIdx = idx;
  lines.forEach((el, i) => {
    el.classList.toggle('locked', i === idx);
    el.classList.remove('active');
  });
  $('np-lock-time').textContent = fmtLrcTime(lyricLines[idx].t);
  $('np-lock-text').textContent = lyricLines[idx].content || ' ';
  $('np-lyric-lock').hidden = false;
}
function hideLyricLock() {
  npLyricBrowsing = false;
  npLyricLockIdx = -1;
  if (npLyricIdleTimer) { clearTimeout(npLyricIdleTimer); npLyricIdleTimer = 0; }
  const bar = $('np-lyric-lock');
  if (bar) bar.hidden = true;
  const sc = $('np-lyric-scroll');
  if (sc) sc.querySelectorAll('.line.locked').forEach(el => el.classList.remove('locked'));
}
const LYRIC_BROWSE_IDLE_MS = 3000;   // 停止滑动 3 秒后自动跳回与歌曲匹配的歌词位置
function resetLyricIdle() {
  if (npLyricIdleTimer) clearTimeout(npLyricIdleTimer);
  // 3 秒无再次滑动即自动恢复跟随当前播放句；持续滑动会不断重置计时器
  npLyricIdleTimer = setTimeout(() => exitLyricBrowsing(), LYRIC_BROWSE_IDLE_MS);
}
function enterLyricBrowsing() {
  if (!expanded || !lyricLines.length) return;
  npLyricBrowsing = true;
  syncNpLyricPad();
  const sc = $('np-lyric-scroll');
  sc.scrollTo({top: sc.scrollTop, behavior: 'instant'});   // 打断可能进行中的平滑自动滚动
  showLyricLock(npLyricCenterIdx());
  resetLyricIdle();
}
function exitLyricBrowsing(sec) {
  hideLyricLock();
  activeLyricIdx = -1;
  syncLyric(sec != null ? sec : (audio.currentTime || lastPos), true);
}
function playFromLyric(idx) {
  const l = lyricLines[idx];
  if (!l) return;
  ensureAudioGraph();
  const d = lastKnownDuration();
  const safeTail = isFinite(d) && d > 1 ? d - 0.6 : Math.max(0, (d || 0) * 0.98);
  const target = Math.max(0, isFinite(d) && d > 0 ? Math.min(l.t, safeTail) : l.t);
  if (audio.error) {
    reloadAudioAt(target, true);
  } else {
    try { audio.currentTime = target; } catch (e) {}
    if (audio.paused) audio.play().catch(() => reloadAudioAt(target, true));
  }
  exitLyricBrowsing(target);
  toast('从 ' + fmtLrcTime(l.t) + ' 开始播放');
}
function bindLyricBrowse(box) {
  if (!box) return;
  box.addEventListener('wheel', e => {
    if (!expanded || !lyricLines.length) return;
    e.preventDefault();
    box.scrollTop += e.deltaY;
    enterLyricBrowsing();
  }, {passive: false});
  let dragging = false, startY = 0, startTop = 0, pid = 0;
  box.addEventListener('pointerdown', e => {
    if (!expanded || !lyricLines.length) return;
    if (e.button != null && e.button !== 0) return;
    e.preventDefault();
    dragging = true;
    pid = e.pointerId != null ? e.pointerId : 0;
    startY = e.clientY; startTop = box.scrollTop;
    box.classList.add('dragging');
    try { box.setPointerCapture(pid); } catch (err) {}
    enterLyricBrowsing();
  });
  box.addEventListener('pointermove', e => {
    if (!dragging || (e.pointerId != null && e.pointerId !== pid)) return;
    box.scrollTop = startTop - (e.clientY - startY);
    showLyricLock(npLyricCenterIdx());
    resetLyricIdle();
  });
  const endDrag = e => {
    if (!dragging) return;
    if (e && e.pointerId != null && e.pointerId !== pid) return;
    dragging = false;
    box.classList.remove('dragging');
    showLyricLock(npLyricCenterIdx());
    resetLyricIdle();
  };
  box.addEventListener('pointerup', endDrag);
  box.addEventListener('pointercancel', endDrag);
  box.addEventListener('lostpointercapture', endDrag);
  $('np-lock-play').onclick = e => {
    e.stopPropagation();
    if (npLyricLockIdx >= 0) playFromLyric(npLyricLockIdx);
  };
}

/* ---------- 音频事件 ---------- */
audio.addEventListener('play', () => { if (isSilentProbe()) return; playing = true; syncPlayUI(); });
audio.addEventListener('pause', () => { if (isSilentProbe()) return; playing = false; syncPlayUI(); });
audio.addEventListener('timeupdate', () => {
  if (isSilentProbe()) return;
  const cur = audio.currentTime || 0, total = audio.duration || 0;
  lastPos = cur;
  if (total && isFinite(total)) lastDuration = total;
  setProgress(cur, total);
  if (window.DhhFx) window.DhhFx.onTime(cur);
  syncLyric(cur);
});
audio.addEventListener('seeked', () => { lastPos = audio.currentTime || 0; });
audio.addEventListener('ended', () => {
  if (isSilentProbe()) return;   // 静音解锁片段播完：不当作歌曲结束
  if (audioCollection) {
    // 合集试听：播完自动下一首（单曲循环重播当前；随机模式随机下一首；最后一首播完停下）
    const songs = (currentCollection && currentCollection.songs) || [];
    if (!songs.length || collPlayingIdx < 0) { playing = false; syncPlayUI(); return; }
    if (playMode === 'repeat-one') { playCollectionAt(collPlayingIdx); return; }
    if (playMode === 'shuffle' && songs.length > 1) { step(1); return; }
    if (collPlayingIdx + 1 < songs.length) { playCollectionAt(collPlayingIdx + 1); return; }
    playing = false; syncPlayUI(); syncCollRows();
    return;
  }
  if (audioOnline) {
    if (audioOnlineInserted) {
      // 插播的在线歌播完：清在线标志，继续消费插播队列/本地歌单
      audioOnline = false; audioOnlineInserted = false;
      try { step(1); } catch (e) { console.error('插播续播失败', e); }
    } else if (!onlineMode) {
      // 普通在线试听播完，但已经切回「自行导入」：按本地歌单继续（先消费插播队列）
      audioOnline = false; audioOnlineInserted = false;
      try { step(1); } catch (e) { console.error('在线试听续播失败', e); }
    } else {
      playing = false; syncPlayUI();   // 在线搜索页里的普通试听播完停在末尾，不切本地歌单
    }
    return;
  }
  if (seekDragging) return;   // 拖动进度条时到达末尾不立即切歌，由松手逻辑统一处理
  try { step(1); } catch (e) { console.error('切歌失败', e); }
});
audio.addEventListener('error', () => {
  if (!audio.src || audioSwitching || isSilentProbe()) return;
  playing = false; syncPlayUI();
  if (audioCollection && audioOnline) {
    // 合集试听：直链过期/被拦截时自动重新取链一次，仍失败则标记该行
    collLoading = false;
    const idx = collPlayingIdx;
    const cid = collPlayingCid || (currentCollection ? currentCollection.id : '');
    const sameView = !!(currentCollection && currentCollection.id === cid);
    const song = (sameView && currentCollection.songs) ? currentCollection.songs[idx] : null;
    const rk = cid + '#' + idx;
    if (song && (collRetry[rk] || 0) < 1) {
      collRetry[rk] = (collRetry[rk] || 0) + 1;
      toast('在线直链已失效，正在重新获取…');
      playCollectionAt(idx, { force: true, retry: true, at: lastPos });
      return;
    }
    collFailed = true;
    syncCollRows();
    if (song) toast(`「${song.title}」在线试听失败：直链不可用，可切换试听音质或稍后重试`);
    return;
  }
  if (audioOnline) {
    clearOnlineRowLoading();
    toast('在线音频加载失败：该直链可能已失效或防盗链拦截，可换音质档/音源再试，或点「搜歌下载」');
    return;
  }
  const now = Date.now();
  const d = lastKnownDuration();
  // 接近末尾出错时往往落在解码边界，恢复位置往回退一点，避免反复撞同一个坏点
  const pos = isFinite(d) && d > 0 ? Math.min(lastPos, Math.max(0, d - 0.8)) : lastPos;
  if (now - lastErrReload > 1500) {
    // 首次出错：强制重建音频管线并从安全位置继续（不因短暂断连/末尾 seek 卡死）
    lastErrReload = now;
    toast('音频加载中断，正在恢复播放…');
    reloadAudioAt(pos, true);
  } else if (now - lastFatalRebuild > 4000) {
    // 连续快速失败：直接重开当前曲目兜底，彻底脱离 error 态
    lastFatalRebuild = now;
    toast('音频恢复中，正在重新载入…');
    playAt(currentId);
  } else {
    // 仍在冷却期：提示并同步歌单（之后点播放/拖进度条仍会自动重试）
    toast('音频加载失败：文件可能已被移走或损坏，可点右上角 PotPlayer 打开试试');
    syncCatalog();
  }
});

/* ---------- 频谱动画（真实 + 粒子） ---------- */
const vizGradCache = new WeakMap();
function vizGradient(context, canvasEl) {
  const h = canvasEl.height;
  let c = vizGradCache.get(canvasEl);
  if (!c || c.h !== h) {
    const style = getComputedStyle(document.documentElement);
    const c1 = style.getPropertyValue('--accent').trim() || '#8b6cff';
    const c2 = style.getPropertyValue('--accent2').trim() || '#ff6e9c';
    const grad = context.createLinearGradient(0, h, 0, 0);
    grad.addColorStop(0, c1); grad.addColorStop(1, c2);
    c = { h, grad };
    vizGradCache.set(canvasEl, c);
  }
  return c.grad;
}
function drawBars(context, canvasEl) {
  const w = canvasEl.width, h = canvasEl.height;
  context.clearRect(0, 0, w, h);
  const grad = vizGradient(context, canvasEl);
  if (playing && analyser && freqData) analyser.getByteFrequencyData(freqData);
  for (let i = 0; i < BARS; i++) {
    const center = 1 - Math.abs(i - BARS / 2) / (BARS / 2);
    const env = 0.4 + 0.6 * center;
    let target;
    if (playing && analyser && freqData) {
      const bin = Math.floor(i / BARS * freqData.length);
      target = env * (0.06 + (freqData[bin] / 255) * 0.94);
    } else if (playing) {
      target = env * (0.2 + 0.4 * Math.abs(Math.sin(phase * 1.4 + i * 0.45)));
    } else {
      target = 0.035 + 0.02 * Math.sin(phase + i * 0.3);
    }
    heights[i] += (target - heights[i]) * (playing ? 0.3 : 0.08);
    const bh = Math.max(3, heights[i] * (h - 8));
    const bw = w / BARS - 3;
    context.fillStyle = grad;
    context.globalAlpha = playing ? 0.5 + 0.5 * heights[i] : 0.22;
    context.beginPath();
    context.roundRect(i * (w / BARS) + 1.5, h - bh, bw, bh, [3, 3, 1, 1]);
    context.fill();
  }
  context.globalAlpha = 1;
}
let lastVizTs = 0;
function drawVisualizer(ts) {
  requestAnimationFrame(drawVisualizer);
  if (document.hidden) return;
  // 切到游戏/其他窗口后（页面失焦）降到约 30fps，少和游戏抢显卡
  if (ts && !document.hasFocus() && ts - lastVizTs < 32) return;
  lastVizTs = ts || 0;
  phase += playing ? 0.16 : 0.03;
  drawBars(cx, cv);
  if (expanded) drawBars(npCx, npCv);
}

/* 粒子背景（仅放大页） */
const pCanvas = $('particles'), pCtx = pCanvas.getContext('2d');
let particles = [];
function initParticles() {
  pCanvas.width = window.innerWidth;
  pCanvas.height = window.innerHeight;
  particles = Array.from({length: 56}, () => ({
    x: Math.random() * pCanvas.width,
    y: Math.random() * pCanvas.height,
    r: Math.random() * 2 + 0.6,
    vx: (Math.random() - 0.5) * 0.35,
    vy: -(Math.random() * 0.45 + 0.1),
    a: Math.random() * 0.5 + 0.15
  }));
}
function drawParticles() {
  if (expanded) {
    pCtx.clearRect(0, 0, pCanvas.width, pCanvas.height);
    const color = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#8b6cff';
    const speed = playing ? 1 : 0.35;
    particles.forEach(p => {
      p.x += p.vx * speed; p.y += p.vy * speed;
      if (p.y < -10) { p.y = pCanvas.height + 10; p.x = Math.random() * pCanvas.width; }
      if (p.x < -10) p.x = pCanvas.width + 10;
      if (p.x > pCanvas.width + 10) p.x = -10;
      pCtx.beginPath();
      pCtx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      pCtx.fillStyle = color;
      pCtx.globalAlpha = p.a * (0.65 + 0.35 * Math.sin(phase * 2 + p.x));
      pCtx.fill();
    });
    pCtx.globalAlpha = 1;
  }
  requestAnimationFrame(drawParticles);
}
window.addEventListener('resize', () => {
  if (!expanded) return;
  initParticles();
  syncNpLyricPad();
  if (!npLyricBrowsing && activeLyricIdx >= 0) syncLyricBox('np-lyric-scroll', activeLyricIdx);
});

/* ---------- 单曲放大页 ---------- */
function setExpanded(on) {
  expanded = on;
  $('now-playing').classList.toggle('open', on);
  hideLyricLock();   // 进出放大页都回到默认「跟随当前播放句」
  if (on) {
    initParticles();
    syncNpLyricPad();
    // 仅在听本地歌、且从未选过本地曲目时补默认曲目；在线播放/合集试听时不能覆盖当前歌曲与歌词
    if (currentId === null && all.length && !audioOnline) { currentId = all[0].id; showTrack(all[0]); }
    if (activeLyricIdx >= 0) setTimeout(() => { syncNpLyricPad(); syncLyric(lyricLines[activeLyricIdx].t + 0.01); }, 420);
  }
}

/* ---------- PotPlayer 外部入口 ---------- */
function openInPotPlayer() {
  if (currentId === null) { toast('请先选择一首歌'); return; }
  const files = shown.map(t => t.file);
  const cur = all.find(t => t.id === currentId);
  const index = Math.max(0, files.indexOf(cur ? cur.file : ''));
  post('/api/play', {files: files.length ? files : (cur ? [cur.file] : []), index: files.length ? index : 0})
    .then(res => toast(res.error ? 'PotPlayer 启动失败：' + res.error : '已在 PotPlayer 打开：' + res.title))
    .catch(() => toast('无法连接本地服务'));
}

/* ---------- 在线播放（搜索网络歌曲，不下载不导入即可听） ---------- */
const LOCAL_SEARCH_PLACEHOLDER = '搜索歌名、歌手、专辑… 支持拼音/首字母，如 chen、zjx';
const ONLINE_SEARCH_PLACEHOLDER = '搜索网络歌曲：歌名 / 歌手，回车搜索，点结果即听（不下载）';

function setOnlineMode(on) {
  if (on && selectMode) exitSelect(true);
  onlineMode = !!on;
  $('app').classList.toggle('online-mode', onlineMode);
  // 在线结果区初始带 hidden；切换模式时必须同步显隐，否则在线模式列表区整块空白
  $('online-panel').hidden = !onlineMode;
  document.querySelectorAll('#src-switch .ss-btn').forEach(b =>
    b.classList.toggle('active', (b.dataset.src === 'online') === onlineMode));
  $('search').placeholder = onlineMode ? ONLINE_SEARCH_PLACEHOLDER : LOCAL_SEARCH_PLACEHOLDER;
  $('search').value = '';
  search = '';   // 同步清空本地过滤关键词，否则切回自行导入时列表仍被上次在线搜索词过滤
  $('clear-search').style.display = 'none';
  // 切换来源只切列表 UI，不中断当前音频：
  // 在线歌在「自行导入」下继续播，本地歌也不会被停；只有用户点歌才切换 <audio> 音源
  if (onlineMode) {
    $('online-search-btn').disabled = false;
    $('online-bar-title').textContent = '☁ 在线搜索 · 输入歌名/歌手回车，点结果即听（不下载不导入）';
    if (onlineResults.length) {
      // 保留上次搜索结果并恢复当前在线歌高亮
      onlineRenderResults(onlineResults);
    } else {
      $('online-list').innerHTML = '<div class="online-empty"><span class="oe-ico">☁</span><div class="oe-title">搜一首网络歌曲，直接在线听</div><small>在上方搜索框输入歌名或歌手，回车开始搜索 · 可随时切换「试听音质」</small></div>';
      $('online-foot').textContent = '在线试听走服务端代理（自动处理防盗链与进度拖动），不占用本地音乐库';
    }
    if (!audioOnline) {
      // 当前并非在线歌（本地歌在播或未播放）：清空歌词占位，避免显示本地歌词误导
      lyricLines = []; lyricLoadedFor = null; activeLyricIdx = -1;
      hideLyricLock();
      $('lyric-body').innerHTML = '<p class="lyric-empty">在线歌曲会自动加载同步歌词<br><span style="font-size:11px;opacity:.7">点任意在线结果即可边听边看歌词（无需下载）</span></p>';
      $('np-lyric-lines').innerHTML = '<p class="np-lyric-empty">在线播放会自动加载歌词<br><span>点在线歌曲即可显示逐行歌词</span></p>';
    }
    $('search').focus();
  } else {
    stopOnlinePoll();
    renderList();
    // 仅当前播的是本地曲目时才恢复本地展示；在线歌在播时保持播放头显示在线歌
    if (!audioOnline) {
      const t = all.find(x => x.id === currentId);
      if (t) showTrack(t);
      else if (all.length) { /* 空曲目状态由 renderList 展示 */ }
      else { renderEmptyStage(); }
    }
  }
  updateMainPanels();
  syncPlayUI();
}

function setOnlineSearchBusy(busy) {
  onlineSearchBusy = busy;
  $('online-search-btn').disabled = busy;
  $('online-search-btn').textContent = busy ? '搜索中' : '搜索';
}
function stopOnlinePoll() {
  clearInterval(onlinePollTimer); onlinePollTimer = null;
}
function onlineApplyStatus(st) {
  const s = st.search || {};
  const running = !!st.search_running || s.status === 'searching';
  setOnlineSearchBusy(running);
  $('online-bar-title').textContent = running
    ? (s.message || '正在搜索多个平台…')
    : '☁ 在线搜索 · 输入歌名/歌手回车，点结果即听（不下载不导入）';
  if (!running && s.status === 'done') {
    const stamp = (s.status || '') + '|' + (s.updated || 0);
    if (onlineSearchStamp !== stamp) {
      onlineSearchStamp = stamp;
      onlineResults = s.results || [];
      onlineCurrentKey = '';
      onlineRenderResults(onlineResults);
    }
    stopOnlinePoll();
  } else if (!running && s.status === 'empty') {
    stopOnlinePoll();
    $('online-list').innerHTML = '<div class="online-empty"><span class="oe-ico">⌕</span><div class="oe-title">没有搜到匹配的歌曲</div><small>换个歌名、歌手或去掉多余关键字再试</small></div>';
    $('online-foot').textContent = '';
  }
  return running;
}
function onlinePoll() {
  clearInterval(onlinePollTimer);
  const tick = () => {
    api('/api/dl/status').then(st => {
      if (!onlineMode || !onlineApplyStatus(st)) stopOnlinePoll();
    }).catch(() => {});
  };
  tick();
  onlinePollTimer = setInterval(tick, 700);
}
function onlineDoSearch() {
  if (!onlineMode || onlineSearchBusy) return;
  const kw = $('search').value.trim();
  if (!kw) { toast('请输入要搜索的歌名或歌手'); $('search').focus(); return; }
  onlineSearchStamp = '';
  onlineResults = [];
  onlineCurrentKey = '';
  $('online-list').innerHTML = '<div class="online-empty"><span class="oe-ico">⌕</span><div class="oe-title">正在搜索网络歌曲…</div><small>同时检索网易云 / QQ音乐，请稍候</small></div>';
  $('online-foot').textContent = '';
  setOnlineSearchBusy(true);
  post('/api/dl/search', {keyword: kw}).then(res => {
    if (res.error) { toast(res.error); setOnlineSearchBusy(false); return; }
    onlinePoll();
  }).catch(() => { toast('在线搜索请求失败，请确认本地服务已启动'); setOnlineSearchBusy(false); });
}

function onlineRenderResults(list) {
  if (!list.length) {
    $('online-list').innerHTML = '<div class="online-empty"><span class="oe-ico">⌕</span><div class="oe-title">没有可显示的歌曲</div></div>';
    return;
  }
  $('online-list').innerHTML = list.map((r, i) => {
    const active = r.key === onlineCurrentKey && audioOnline && playing;
    const queued = insertedQueue.some(x => x.type === 'online' && x.meta.key === r.key);
    return `
    <div class="online-row ${active ? 'active' : ''}" data-key="${esc(r.key)}">
      <div class="idx">${String(i + 1).padStart(2, '0')}</div>
      <div style="min-width:0">
        <div class="ol-title">${esc(r.songname)}</div>
        <div class="ol-sub">${esc(r.album && r.album !== 'NULL' ? r.album : '')}</div>
        <div class="ol-sub ol-sub-m">${esc([r.singers, (r.album && r.album !== 'NULL') ? r.album : ''].filter(Boolean).join(' · '))}</div>
      </div>
      <div class="ol-cell">${esc(r.singers)}</div>
      <div class="ol-cell ol-album">${esc(r.album && r.album !== 'NULL' ? r.album : '—')}</div>
      <div class="ol-src">${esc(r.source)}</div>
      <div class="ol-cell">${esc(r.duration || '—')}</div>
      <div class="ol-add" data-add="${esc(r.key)}" title="加入自建合集">＋</div>
      <div class="ol-play" title="在线播放">${active ? '❚❚' : '▶'}</div>
      <div class="ol-next ${queued ? 'queued' : ''}" data-insert="${esc(r.key)}" title="插播：下一首播放（无需下载，播完继续原歌单）">${NEXT_ICON}</div>
    </div>`;
  }).join('');
  $('online-foot').textContent = `共 ${list.length} 个结果 · 点行/▶ 直接在线试听，点 ＋ 加入自建合集，点 ⤭ 插播到下一首（不下载）`;
  $('online-list').querySelectorAll('.online-row').forEach(row => {
    row.onclick = e => {
      if (e.target.closest('.ol-add')) {
        const meta = list.find(x => x.key === row.dataset.key);
        if (meta) openAddPick({title: meta.songname || '', artist: meta.singers || '', album: (meta.album && meta.album !== 'NULL') ? meta.album : '', duration: meta.duration || 0});
        return;
      }
      onlinePlayRow(row.dataset.key, row);
    };
    const ins = row.querySelector('.ol-next');
    if (ins) ins.onclick = e => {
      e.stopPropagation();
      const meta = list.find(x => x.key === row.dataset.key);
      queueOnlineNext(meta);
    };
  });
}
function clearOnlineRowLoading() {
  document.querySelectorAll('.online-row.loading').forEach(el => {
    el.classList.remove('loading');
    const b = el.querySelector('.ol-play');
    if (b) b.textContent = '▶';
  });
}
function showOnlineTrack(res) {
  const title = res.title || '—', artist = res.artist || '未知歌手', album = res.album || '';
  const qlabel = (dlQualityPresets[res.quality] || {}).label || res.quality || '在线';
  const srcLabel = res.source ? res.source.split(/[\\/]/).pop().replace(/\.js$/i, '') : '';
  const tags = `<span class="tag hi">在线</span><span class="tag">${esc(String(qlabel).replace(/（.*/, ''))}</span>` +
    (srcLabel ? `<span class="tag">${esc(srcLabel)}</span>` : '') +
    (res.duration ? `<span class="tag">${esc(res.duration)}</span>` : '');
  $('now-title').textContent = title;
  $('now-artist').textContent = [artist, album && album !== 'NULL' ? album : ''].filter(Boolean).join(' · ');
  $('now-tags').innerHTML = tags;
  $('np-title').textContent = title;
  $('np-artist').textContent = $('now-artist').textContent;
  $('np-tags').innerHTML = tags;
  setPlayerCover('', title);   // 先显示渐变占位，封面稍后由服务端联网抓取并缓存
  applyFallbackColor(title);
  setProgress(0, 1);
  if (window.DhhFx) window.DhhFx.onTrack({title: title, artist: artist});
  // 在线歌曲封面：服务端抓取后缓存在 covers/online_*，同一首歌再次在线播放直接命中
  const ct = ++onlineCoverToken;
  const okey = onlinePlayingKey;
  const cp = new URLSearchParams({ title: title, artist: artist, album: album && album !== 'NULL' ? album : '' });
  api('/api/online/cover?' + cp.toString()).then(d => {
    if (ct !== onlineCoverToken || !audioOnline || onlinePlayingKey !== okey) return;   // 已切歌
    if (d && d.cover) setPlayerCover(d.cover, title);
  }).catch(() => {});
}
/* 在线取链并播放的统一入口：opts.inserted 表示来自插播队列（播完继续本地歌单） */
function fetchOnlinePlay(meta, opts) {
  opts = opts || {};
  const inserted = !!opts.inserted, row = opts.row || null;
  const key = meta && meta.key;
  if (!key) return;
  if (!inserted && !onlineMode) return;
  if (!inserted) {
    // 直接点播某首在线歌：若它还在插播队列里，移除以免播完又被插播重播一次
    const before = insertedQueue.length;
    insertedQueue = insertedQueue.filter(x => !(x.type === 'online' && x.meta.key === key));
    if (insertedQueue.length !== before) { updateNextHint(); updateQueuedRows(); }
  }
  clearOnlineRowLoading();
  if (!inserted && key === onlineCurrentKey && !audio.paused && !audio.error) return;
  previewSeq++;   // 丢弃还没返回的合集取链结果
  const seq = ++onlineFetchSeq;   // 取链代次：期间若切到别的歌（本地/合集/另一首在线）就丢弃本次结果
  audioCollection = false; collPlayingCid = ''; collPlayingIdx = -1; collLoading = false; collFailed = false;
  if (row) {
    row.classList.add('loading');
    const b = row.querySelector('.ol-play');
    if (b) b.textContent = '…';
  }
  audioSwitching = true;
  audioOnline = true;
  audioOnlineInserted = inserted;
  try { audio.pause(); } catch (e) {}
  clearReloadWatchdog();
  reloadToken++;
  post('/api/online/url', {
    key: key, meta: meta, sources: dlSourceSel.slice(), quality: onlineQualityKey
  }).then(res => {
    if (seq !== onlineFetchSeq) return;   // 已经切到别的歌：丢弃过期取链结果
    if (!inserted && !onlineMode) return;
    audioSwitching = false;
    if (res.error) {
      audioOnline = false; audioOnlineInserted = false;
      clearOnlineRowLoading();
      toast(res.error);
      return;
    }
    onlineCurrentKey = key;
    onlinePlayingKey = key;
    showOnlineTrack(res);
    loadOnlineLyric(Object.assign({ key: key }, res));
    ensureAudioGraph();
    audio.src = res.stream;   // 服务端代理流，浏览器同源可播、可拖进度
    audio.volume = Number($('volume').value);
    audio.play().then(() => {
      playing = true; syncPlayUI();
      clearOnlineRowLoading();
      document.querySelectorAll('.online-row').forEach(el => {
        el.classList.toggle('active', el.dataset.key === key);
        const b = el.querySelector('.ol-play');
        if (b) b.textContent = el.classList.contains('active') && playing ? '❚❚' : '▶';
      });
    }).catch(err => {
      if (seq !== onlineFetchSeq) return;
      playing = false; syncPlayUI();
      clearOnlineRowLoading();
      toast('在线播放失败：' + (err && err.message || '直链不可用，可换音质档/音源再试'));
    });
  }).catch(() => {
    if (seq !== onlineFetchSeq) return;
    audioSwitching = false;
    audioOnline = false; audioOnlineInserted = false;
    clearOnlineRowLoading();
    toast('取链请求失败，请确认本地服务已启动');
  });
}
function onlinePlayRow(key, row) {
  const meta = onlineResults.find(x => x.key === key) || {key: key};
  fetchOnlinePlay(meta, {inserted: false, row: row});
}
function playOnlineInserted(meta) {
  fetchOnlinePlay(meta, {inserted: true});
}

/* ---------- 合集：左侧栏歌单合集 + 合集在线试听（流式读取，不保存本地） ---------- */
function loadCollections() {
  return api('/api/collections').then(d => {
    collections = (d && d.collections) || [];
    renderCollections();
  }).catch(() => {});
}
function qualityOptionsHtml() {
  const keys = Object.keys(dlQualityPresets || {});
  if (keys.length) return keys.map(k => `<option value="${esc(k)}">${esc(dlQualityPresets[k].label)}</option>`).join('');
  return '<option value="flac">FLAC 无损（较快）</option><option value="hires">Hi-Res / 无损</option><option value="master">母带优先（最高音质·最慢）</option>';
}
function renderCollections() {
  const box = $('coll-list');
  if (!box) return;
  if (!collections.length) {
    box.innerHTML = '<div class="coll-empty">暂无合集，点「刷新」按当前歌单生成</div>';
    return;
  }
  // 自建合集排在前面（新建后立刻能看到），自动合集保持原顺序
  const ordered = collections.slice().sort((a, b) => (b.custom ? 1 : 0) - (a.custom ? 1 : 0));
  box.innerHTML = ordered.map(c => {
    const active = view === 'collection' && currentCollection && currentCollection.id === c.id;
    const custom = !!c.custom;
    return `<button class="coll-item${active ? ' active' : ''}${custom ? ' custom' : ''}" data-cid="${esc(c.id)}" title="${esc(custom ? '自建合集 · ' + (c.count || 0) + ' 首（点开可添加/移除/重命名/删除）' : (c.desc || c.name || ''))}">
      <span class="coll-ico" style="background:${fallbackStyle(c.name || '合集')}">${esc((c.name || '合').slice(0, 1))}</span>
      <span class="coll-name">${esc(c.name || '未命名合集')}</span>
      <span class="coll-num">${Number(c.count) || 0}</span>
    </button>`;
  }).join('');
  box.querySelectorAll('.coll-item').forEach(btn => {
    btn.onclick = () => openCollection(btn.dataset.cid);
  });
}
/* 主区面板切换：合集试听区 / 本地列表 / 在线搜索面板 三者互不重叠 */
function updateMainPanels() {
  const collVisible = !onlineMode && view === 'collection' && !!currentCollection;
  const cp = $('coll-panel');
  if (cp) cp.hidden = !collVisible;
  $('app').classList.toggle('collection-mode', collVisible);
}
async function openCollection(cid, silent) {
  if (!cid) return;
  closeSidebar();   // 移动端：点合集后收起抽屉
  if (selectMode) { selectMode = false; selected.clear(); updateSelectUI(); }
  const seq = ++collOpenSeq;
  let d;
  try {
    d = await api('/api/collections/detail?id=' + encodeURIComponent(cid));
  } catch (e) {
    if (!silent) toast('读取合集失败，请确认本地服务已启动');
    return;
  }
  if (seq !== collOpenSeq) return;
  if (!d || d.error) {
    if (!silent) { toast((d && d.error) || '合集不存在'); loadCollections(); }
    return;
  }
  currentCollection = d;
  view = 'collection';
  // 正在播的合集歌曲属于别的合集：保持播放（转为普通在线试听），避免在新合集里错误高亮/续播
  if (audioCollection && collPlayingCid && collPlayingCid !== d.id) {
    // 不打断在途取链：若刚点的合集歌还在解析中，让它按普通在线试听继续播放
    audioCollection = false; collPlayingCid = ''; collPlayingIdx = -1; collLoading = false; collFailed = false;
  }
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  renderCollections();
  renderCollectionView();
  updateMainPanels();
  if (onlineMode) setOnlineMode(false);
  const sc = $('coll-songs');
  if (sc) sc.scrollTop = 0;
}
function renderCollectionView() {
  const c = currentCollection;
  if (!c) return;
  const custom = !!c.custom;
  $('coll-title').textContent = c.name || '合集';
  $('coll-sub').textContent = custom
    ? `${c.count} 首 · 自建合集：本地歌曲直接读取本地文件播放，在线歌曲在线试听（流式，不保存本地）`
    : `${c.count} 首 · 点任意歌曲在线试听：流式读取，不下载、不保存到本地`;
  const tools = $('coll-tools');
  if (tools) tools.hidden = !custom;
  const qsel = $('coll-quality');
  if (qsel) {
    qsel.innerHTML = qualityOptionsHtml();
    if ([...qsel.options].some(o => o.value === onlineQualityKey)) qsel.value = onlineQualityKey;
  }
  const box = $('coll-songs');
  if (box) box.classList.toggle('custom', custom);
  const songs = c.songs || [];
  if (!songs.length) {
    box.innerHTML = custom
      ? `<div class="online-empty"><span class="oe-ico">▦</span><div class="oe-title">「${esc(c.name || '合集')}」里还没有歌曲</div><small>可以添加本地歌单里的歌，也可以去在线搜索把喜欢的歌加进来</small>
          <div class="coll-empty-add"><button class="coll-tool-btn" data-empty-act="local">＋ 从本地歌单添加</button> <button class="coll-tool-btn" data-empty-act="online">⌕ 去在线搜索添加</button></div></div>`
      : '<div class="online-empty"><span class="oe-ico">▦</span><div class="oe-title">这个合集还没有歌曲</div><small>点左侧「⟳ 刷新」按当前歌单重新生成合集</small></div>';
    $('coll-foot').textContent = '';
    return;
  }
  box.innerHTML = songs.map((s, i) => {
    const active = audioCollection && collPlayingCid === c.id && collPlayingIdx === i;
    const localT = collLocalTrack(s);
    const cover = s.cover ? `<img src="${esc(s.cover)}" loading="lazy" alt="">` : esc((s.title || '?').slice(0, 1));
    const dur = s.duration ? fmtTime(s.duration) : '—';
    const sub = `<span class="src-tag ${localT ? 'local' : 'online'}">${localT ? '本地' : '在线'}</span>${esc(s.album || (localT ? '读取本地文件播放' : '在线试听 · 不保存本地'))}`;
    const acts = `<div class="coll-acts">${custom
      ? `<div class="coll-del" data-del="${i}" title="移出这个合集（不删除本地歌曲文件）">✕</div>`
      : (localT ? `<div class="coll-del coll-remove" data-remove="${i}" title="移出歌单（只从歌单隐藏，不删除本地文件，可在 设置 → 已移出歌单 恢复）">${HIDE_ICON}</div>` : '')}${localT
      ? `<div class="coll-del coll-del-local" data-del-local="${i}" title="删除本地歌曲（从读取的文件夹中删除音乐文件）">${TRASH_ICON}</div>` : ''}</div>`;
    return `<div class="coll-row${active ? ' active' : ''}${active && collLoading ? ' loading' : ''}${active && collFailed ? ' failed' : ''}" data-i="${i}">
      <div class="idx">${String(i + 1).padStart(2, '0')}</div>
      <div class="t-main">
        <div class="t-thumb" style="${s.cover ? '' : 'background:' + fallbackStyle(s.title || '')}">${cover}</div>
        <div style="min-width:0">
          <div class="t-title">${esc(s.title || '未知歌曲')}</div>
          <div class="t-sub">${sub}</div>
        </div>
      </div>
      <div class="t-cell">${esc(s.artist || '未知歌手')}</div>
      <div class="t-dur">${dur}</div>
      <div class="coll-play">${active ? (collLoading ? '…' : (playing ? '❚❚' : '▶')) : '▶'}</div>
      ${acts}
    </div>`;
  }).join('');
  $('coll-foot').textContent = custom
    ? `共 ${songs.length} 首 · 带「本地」标记的歌曲直接读取本地文件播放（无损）；带「在线」标记的歌曲自动匹配在线音源流式试听，不保存到本地`
    : `共 ${songs.length} 首 · 带「本地」标记的歌曲直接读取本地文件播放（无损），带「在线」标记的歌曲自动匹配在线音源流式试听、不保存到本地；支持上一首/下一首、放大歌词与 FxSound 音效`;
}
function syncCollRows() {
  const box = $('coll-songs');
  if (!box) return;
  const viewCid = currentCollection ? currentCollection.id : '';
  box.querySelectorAll('.coll-row').forEach(row => {
    const i = Number(row.dataset.i);
    const active = audioCollection && collPlayingCid === viewCid && collPlayingIdx === i;
    row.classList.toggle('active', active);
    row.classList.toggle('loading', active && collLoading);
    row.classList.toggle('failed', active && collFailed);
    const b = row.querySelector('.coll-play');
    if (b) b.textContent = active ? (collLoading ? '…' : (playing ? '❚❚' : '▶')) : '▶';
  });
}
/* 切换合集歌曲时立即更新舞台/放大页信息；pending=true 表示还在匹配在线音源 */
function showCollectionTrack(song, res, pending) {
  const title = song.title || '—';
  const artist = song.artist || '未知歌手';
  const album = (song.album && !/^[?？\-—_\s.]+$/.test(song.album)) ? song.album : '';
  const tags = ['<span class="tag hi">合集试听</span>'];
  if (res) {
    const qlabel = (dlQualityPresets[res.quality] || {}).label || res.quality || '';
    if (qlabel) tags.push(`<span class="tag">${esc(String(qlabel).replace(/（.*/, ''))}</span>`);
    const srcLabel = res.source ? String(res.source).split(/[\\/]/).pop().replace(/\.js$/i, '') : '';
    if (srcLabel) tags.push(`<span class="tag">${esc(srcLabel)}</span>`);
  } else {
    tags.push('<span class="tag">正在匹配在线音源…</span>');
  }
  if (song.duration) tags.push(`<span class="tag">${fmtTime(song.duration)}</span>`);
  const tagHtml = tags.join('');
  $('now-title').textContent = title;
  $('now-artist').textContent = [artist, album].filter(Boolean).join(' · ');
  $('now-tags').innerHTML = tagHtml;
  $('np-title').textContent = title;
  $('np-artist').textContent = $('now-artist').textContent;
  $('np-tags').innerHTML = tagHtml;
  if (!pending) {
    setProgress(0, song.duration || 1);
    if (window.DhhFx) window.DhhFx.onTrack({ title, artist });
  }
  setPlayerCover(song.cover || '', title);
  applyFallbackColor(title);
  syncLikeBtn();
  if (pending) return;
  // 在线封面：按 歌名+歌手 抓取并缓存（与在线播放共用缓存），切歌后返回则丢弃
  const ct = ++onlineCoverToken;
  const idxAt = collPlayingIdx;
  const cp = new URLSearchParams({ title, artist, album });
  api('/api/online/cover?' + cp.toString()).then(d => {
    if (ct !== onlineCoverToken || !audioOnline || !audioCollection || collPlayingIdx !== idxAt) return;
    if (d && d.cover) setPlayerCover(d.cover, title);
  }).catch(() => {});
}
/* 播放合集里第 idx 首：本地歌单里有这首歌就直接读取本地文件；否则在线匹配取链 → 代理流式播放（不下载、不保存到本地） */
async function playCollectionAt(idx, opts) {
  opts = opts || {};
  if (!currentCollection) return;
  const songs = currentCollection.songs || [];
  if (idx < 0 || idx >= songs.length) return;
  const song = songs[idx];
  const cid = currentCollection.id;
  const rk = cid + '#' + idx;
  const local = collLocalTrack(song);
  if (local) {
    // 自建合集里的本地歌曲：直接读取本地文件播放（无损、无需在线取链），并保留合集上下文
    if (!opts.retry) collRetry[rk] = 0;
    insertedQueue = [];
    updateNextHint(); updateQueuedRows();
    onlineCurrentKey = '';
    collLoading = false; collFailed = false;
    playAt(local.id, true, { collection: { cid: cid, idx: idx } });
    return;
  }
  const seq = ++previewSeq;
  onlineFetchSeq++;   // 丢弃还没返回的在线取链结果
  if (!opts.retry) collRetry[rk] = 0;
  collPlayingCid = cid;
  collPlayingIdx = idx;
  collLoading = true; collFailed = false;
  audioOnline = true; audioCollection = true; audioOnlineInserted = false;
  audioSwitching = true;
  insertedQueue = [];
  updateNextHint(); updateQueuedRows();
  onlineCurrentKey = '';
  try { audio.pause(); } catch (e) {}
  clearReloadWatchdog(); reloadToken++;
  lastPos = Math.max(0, Number(opts.at) || 0);
  syncCollRows();
  showCollectionTrack(song, null, true);
  let res;
  try {
    res = await post('/api/preview/resolve', {
      title: song.title || '', artist: song.artist || '', album: song.album || '',
      duration: song.duration || 0, quality: onlineQualityKey, sources: dlSourceSel.slice(),
      force: !!opts.force
    });
  } catch (e) {
    res = { error: '无法连接本地服务，请确认播放器服务已启动' };
  }
  if (seq !== previewSeq) return;
  collLoading = false;
  audioSwitching = false;
  if (!res || res.error) {
    collFailed = true; playing = false;
    syncCollRows(); syncPlayUI();
    toast((res && res.error) || '在线取链失败，请重试');
    return;
  }
  onlinePlayingKey = 'coll:' + idx;
  showCollectionTrack(song, res, false);
  loadOnlineLyric({
    key: 'coll:' + cid + ':' + idx + ':' + (song.title || ''),
    title: song.title || '', artist: song.artist || '', album: song.album || '',
    duration: song.duration || res.duration || 0
  });
  ensureAudioGraph();
  audio.src = res.stream;
  audio.volume = Number($('volume').value);
  if (opts.at && isFinite(opts.at) && opts.at > 0.5) {
    // 直链失效后重取：恢复到中断位置继续播放
    const at = opts.at;
    const seekOnce = () => { if (seq === previewSeq) { try { audio.currentTime = at; } catch (e) {} } };
    if (audio.readyState >= 1) seekOnce();
    else audio.addEventListener('loadedmetadata', seekOnce, { once: true });
  }
  audio.play().then(() => {
    if (seq !== previewSeq) return;
    playing = true;
    syncPlayUI(); syncCollRows();
    prefetchNextCollectionSong(idx + 1);   // 预取下一首的在线直链，切歌更快
  }).catch(err => {
    if (seq !== previewSeq) return;
    playing = false; syncPlayUI(); syncCollRows();
    toast('在线试听失败：' + ((err && err.message) || '可直接再点一次重试'));
  });
}
function prefetchNextCollectionSong(idx) {
  if (!currentCollection || currentCollection.id !== collPlayingCid) return;
  const songs = (currentCollection && currentCollection.songs) || [];
  const s = songs[idx];
  if (!s || collLocalTrack(s)) return;   // 下一首是本地歌曲，无需预取在线直链
  post('/api/preview/resolve', {
    title: s.title || '', artist: s.artist || '', album: s.album || '',
    duration: s.duration || 0, quality: onlineQualityKey, sources: dlSourceSel.slice()
  }).catch(() => {});
}
/* ---------- 自建合集：新建/重命名/删除 + 把本地歌曲/在线搜到的歌添加进去 ---------- */
/* 合集条目对应的本地曲目（有 file 且当前歌单里存在同路径曲目才直接读本地，否则在线试听） */
function collLocalTrack(song) {
  if (!song || !song.file) return null;
  const f = String(song.file).toLowerCase();
  return all.find(t => t.file && String(t.file).toLowerCase() === f) || null;
}
/* 服务端合集接口都会返回最新合集摘要列表：有则直接刷新左侧栏，没有则重新拉取 */
function applyCollectionsPayload(r) {
  if (r && Array.isArray(r.collections)) {
    collections = r.collections;
    renderCollections();
  } else {
    loadCollections();
  }
}
function collNorm(s) { return String(s || '').trim().toLowerCase(); }
function collHasSong(song) {
  const c = currentCollection;
  if (!c || !song) return false;
  const f = collNorm(song.file), ti = collNorm(song.title), ar = collNorm(song.artist);
  return (c.songs || []).some(s =>
    (f && s.file && collNorm(s.file) === f) ||
    (ti && collNorm(s.title) === ti && collNorm(s.artist) === ar));
}

/* --- 新建 / 重命名合集弹窗 --- */
function openCollNameModal(opts) {
  opts = opts || {};
  collNameCtx = {mode: opts.mode === 'rename' ? 'rename' : 'create', cid: opts.cid || ''};
  const rename = collNameCtx.mode === 'rename';
  $('coll-name-title').textContent = rename ? '重命名合集' : '新建合集';
  $('coll-name-sub').textContent = rename
    ? '修改这个自建合集的名称，合集里的歌曲不受影响'
    : '给合集起个名字，之后可以把本地歌单里的歌和在线搜到的歌添加进来';
  $('coll-name-ok').textContent = rename ? '保存' : '创建';
  const inp = $('coll-name-input');
  inp.value = rename ? (opts.name || '') : '';
  $('coll-name-msg').textContent = '';
  $('coll-name-modal').hidden = false;
  setTimeout(() => { try { inp.focus(); inp.select(); } catch (e) {} }, 30);
}
function closeCollNameModal() {
  const m = $('coll-name-modal');
  if (m) m.hidden = true;
  collNameCtx = null;
}
async function submitCollName() {
  if (!collNameCtx) return;
  const inp = $('coll-name-input'), msg = $('coll-name-msg');
  const name = inp.value.trim();
  if (!name) { msg.textContent = '请输入合集名称'; try { inp.focus(); } catch (e) {} return; }
  const btn = $('coll-name-ok');
  if (btn.disabled) return;
  const ctx = collNameCtx;
  btn.disabled = true;
  try {
    const r = ctx.mode === 'rename'
      ? await post('/api/collections/rename', {id: ctx.cid, name: name})
      : await post('/api/collections/create', {name: name});
    if (!r || r.error) { msg.textContent = (r && r.error) || '操作失败，请重试'; return; }
    applyCollectionsPayload(r);
    if (ctx.mode === 'rename') {
      if (currentCollection && currentCollection.id === r.id) currentCollection.name = r.name;
      closeCollNameModal();
      toast('已重命名为「' + r.name + '」');
      if (view === 'collection' && currentCollection && currentCollection.id === r.id) await openCollection(r.id, true);
      else renderCollections();
    } else {
      closeCollNameModal();
      toast('已创建合集「' + r.name + '」，可以把歌曲加进来了');
      // 直接打开新建的合集（空合集里有「从本地歌单添加」「去在线搜索添加」入口）
      await openCollection(r.id, true);
    }
  } catch (e) {
    msg.textContent = '无法连接本地服务，请确认播放器已启动';
  } finally {
    btn.disabled = false;
  }
}

/* --- 「添加到自建合集」弹窗（本地曲目 / 在线搜索结果的 ＋ 按钮，以及多选批量加入都走这里） --- */
function pickSongFromTrack(song) {
  const item = {
    title: String(song.title || '').trim(),
    artist: song.artist || '',
    album: (song.album && song.album !== 'NULL') ? song.album : '',
    duration: song.duration || 0
  };
  if (song.file) item.file = song.file;
  return item;
}
function openAddPick(song) {
  if (!song || !String(song.title || '').trim()) { toast('这首歌缺少歌名，无法添加'); return; }
  openAddPickSongs([pickSongFromTrack(song)]);
}
function openAddPickMulti(ids) {
  const songs = (ids || []).map(id => all.find(t => t.id === id)).filter(Boolean);
  if (!songs.length) { toast('请先勾选要加入合集的歌曲'); return; }
  openAddPickSongs(songs.map(pickSongFromTrack));
}
function openAddPickSongs(items) {
  items = (items || []).filter(x => x && String(x.title || '').trim());
  if (!items.length) { toast('选中的歌曲缺少歌名，无法添加'); return; }
  collPickSongs = items;
  const multi = items.length > 1;
  const box = $('coll-pick-song');
  if (multi) {
    const names = items.slice(0, 3).map(x => esc(x.title)).join('、') + (items.length > 3 ? ' 等' : '');
    box.innerHTML = `<span class="coll-pick-tag">＋</span><span class="coll-pick-name">已选 ${items.length} 首歌曲</span><span class="coll-pick-artist">${names}</span>`;
  } else {
    const s = items[0];
    box.innerHTML = `<span class="coll-pick-tag">＋</span><span class="coll-pick-name">${esc(s.title)}</span><span class="coll-pick-artist">${esc(s.artist || '未知歌手')}</span>`;
  }
  $('coll-pick-newname').value = '';
  $('coll-pick-msg').textContent = multi ? `将批量加入 ${items.length} 首` : '';
  renderCollPickList();
  $('coll-pick-modal').hidden = false;
  setTimeout(() => { try { $('coll-pick-newname').focus(); } catch (e) {} }, 30);
}
function renderCollPickList() {
  const box = $('coll-pick-list');
  if (!box) return;
  const custom = collections.filter(c => c.custom);
  if (!custom.length) {
    box.innerHTML = '<div class="coll-pick-empty">还没有自建合集：在上方输入合集名称，点「新建并添加」即可创建并把这首歌放进去</div>';
    return;
  }
  box.innerHTML = custom.map(c => `<button class="coll-pick-item" data-cid="${esc(c.id)}">
      <span class="coll-ico" style="background:${fallbackStyle(c.name || '合集')}">${esc((c.name || '合').slice(0, 1))}</span>
      <span class="coll-pick-item-name">${esc(c.name || '未命名合集')}</span>
      <span class="coll-pick-item-num">${Number(c.count) || 0} 首</span>
      <span class="coll-pick-item-add">＋ 加入</span>
    </button>`).join('');
}
function closeCollPickModal() {
  const m = $('coll-pick-modal');
  if (m) m.hidden = true;
  collPickSongs = [];
}
async function addPickToCollection(cid) {
  if (!collPickSongs.length || !cid) return;
  const msg = $('coll-pick-msg');
  const items = collPickSongs.slice();
  const total = items.length;
  let added = 0, dup = 0, last = null, fail = '';
  msg.textContent = total > 1 ? `正在添加 0/${total}…` : '正在添加…';
  try {
    for (let i = 0; i < total; i++) {
      const r = await post('/api/collections/songs/add', {id: cid, song: items[i]});
      if (!r || r.error) { fail = (r && r.error) || '添加失败，请重试'; break; }
      last = r;
      if (r.duplicate) dup++; else added++;
      if (total > 1) msg.textContent = `正在添加 ${i + 1}/${total}…`;
    }
    if (last) applyCollectionsPayload(last);
    if (!last) { msg.textContent = fail || '添加失败，请重试'; return; }
    const name = last.name || '合集';
    if (total === 1) toast(last.duplicate ? `「${name}」里已经有这首歌了` : `已添加到「${name}」`);
    else toast(`已添加 ${added} 首到「${name}」` + (dup ? `（${dup} 首原本就在合集里）` : '') + (fail ? ` · ${fail}` : ''), 3400);
    if (view === 'collection' && currentCollection && currentCollection.id === cid) openCollection(cid, true);
    closeCollPickModal();
    if (selectMode) exitSelect(true);
  } catch (e) {
    msg.textContent = '无法连接本地服务，请确认播放器已启动';
  }
}
async function createPickCollection() {
  if (!collPickSongs.length) return;
  const inp = $('coll-pick-newname'), msg = $('coll-pick-msg');
  const name = inp.value.trim();
  if (!name) { msg.textContent = '请输入合集名称'; try { inp.focus(); } catch (e) {} return; }
  const btn = $('coll-pick-create');
  if (btn.disabled) return;
  btn.disabled = true;
  msg.textContent = '';
  const items = collPickSongs.slice();
  try {
    const r = await post('/api/collections/create', {name: name, song: items[0]});
    if (!r || r.error) { msg.textContent = (r && r.error) || '创建失败，请重试'; return; }
    let payload = r;
    let added = 1, fail = '';
    if (items.length > 1) {
      for (let i = 1; i < items.length; i++) {
        msg.textContent = `正在添加 ${i + 1}/${items.length}…`;
        const rr = await post('/api/collections/songs/add', {id: r.id, song: items[i]});
        if (!rr || rr.error) { fail = (rr && rr.error) || '部分歌曲添加失败'; break; }
        payload = rr;
        if (!rr.duplicate) added++;
      }
    }
    applyCollectionsPayload(payload);
    toast(items.length > 1
      ? `已新建合集「${r.name}」并添加 ${added} 首` + (fail ? ` · ${fail}` : '')
      : `已新建合集「${r.name}」并添加歌曲`, 3200);
    if (view === 'collection' && currentCollection && currentCollection.id === r.id) openCollection(r.id, true);
    closeCollPickModal();
    if (selectMode) exitSelect(true);
  } catch (e) {
    msg.textContent = '无法连接本地服务，请确认播放器已启动';
  } finally {
    btn.disabled = false;
  }
}

/* --- 「从本地歌单添加歌曲」弹窗（当前自建合集） --- */
function openCollLocalModal() {
  if (!currentCollection || !currentCollection.custom) { toast('请先打开一个自建合集'); return; }
  collLocalCid = currentCollection.id;
  collLocalAdded = new Set();
  collLocalAddedCount = 0;
  $('coll-local-title').textContent = '＋ 从本地歌单添加歌曲 · ' + (currentCollection.name || '');
  $('coll-local-search').value = '';
  $('coll-local-msg').textContent = '已加入 0 首';
  renderCollLocalList();
  $('coll-local-modal').hidden = false;
  setTimeout(() => { try { $('coll-local-search').focus(); } catch (e) {} }, 30);
}
function renderCollLocalList() {
  const box = $('coll-local-list');
  if (!box) return;
  if (!all.length) {
    box.innerHTML = '<div class="coll-pick-empty">本地歌单还没有歌曲：先在「自行导入」读取本地歌曲，再回来添加</div>';
    return;
  }
  const kw = $('coll-local-search').value.trim().toLowerCase();
  let matched;
  if (!kw) {
    matched = all.slice();
  } else {
    const terms = kw.split(/\s+/).filter(Boolean);
    matched = all.map(t => {
      const scores = terms.map(term => searchScore(t, term));
      return {t, s: scores.every(v => v > 0) ? scores.reduce((a, b) => a + b, 0) : 0};
    }).filter(x => x.s > 0).sort((a, b) => b.s - a.s).map(x => x.t);
  }
  const list = matched.slice(0, 120);
  if (!list.length) {
    box.innerHTML = `<div class="coll-pick-empty">没有找到与「${esc(kw)}」匹配的本地歌曲</div>`;
    return;
  }
  box.innerHTML = list.map(t => {
    const added = collHasSong(t) || collLocalAdded.has(t.id);
    const sub = [t.artist || '未知歌手', t.album].filter(Boolean).join(' · ');
    return `<div class="coll-local-row" data-tid="${t.id}">
      <div class="coll-local-info">
        <div class="coll-local-title">${esc(t.title)}</div>
        <div class="coll-local-sub">${esc(sub)}</div>
      </div>
      <span class="coll-local-dur">${t.duration ? fmtTime(t.duration) : ''}</span>
      <button class="coll-local-add${added ? ' added' : ''}" data-tid="${t.id}" ${added ? 'disabled' : ''}>${added ? '已添加' : '＋ 添加'}</button>
    </div>`;
  }).join('') + (matched.length > list.length
    ? `<div class="coll-pick-more">共 ${matched.length} 首，仅显示前 ${list.length} 首；输入歌名/歌手（支持拼音）可缩小范围</div>` : '');
}
async function addLocalSongToColl(tid, btn) {
  const t = all.find(x => x.id === tid);
  if (!t || !collLocalCid) return;
  if (btn) { btn.disabled = true; btn.textContent = '…'; }
  try {
    const r = await post('/api/collections/songs/add', {
      id: collLocalCid,
      song: {title: t.title, artist: t.artist || '', album: t.album || '', duration: t.duration || 0, file: t.file}
    });
    if (!r || r.error) {
      toast((r && r.error) || '添加失败，请重试');
      if (btn) { btn.disabled = false; btn.textContent = '＋ 添加'; }
      return;
    }
    applyCollectionsPayload(r);
    if (!r.duplicate) collLocalAddedCount++;
    collLocalAdded.add(tid);
    if (btn) { btn.classList.add('added'); btn.textContent = '已添加'; }
    $('coll-local-msg').textContent = `已加入 ${collLocalAddedCount} 首` + (r.duplicate ? '（这首原本就在合集里）' : '');
  } catch (e) {
    toast('无法连接本地服务，请确认播放器已启动');
    if (btn) { btn.disabled = false; btn.textContent = '＋ 添加'; }
  }
}
function closeCollLocalModal() {
  const m = $('coll-local-modal');
  if (m) m.hidden = true;
  const cid = collLocalCid;
  const added = collLocalAddedCount;
  collLocalAdded = new Set();
  collLocalAddedCount = 0;
  collLocalCid = '';
  if (added > 0 && cid && view === 'collection' && currentCollection && currentCollection.id === cid) {
    openCollection(cid, true);
  }
}

/* --- 从当前自建合集移除一首歌 / 删除当前自建合集 --- */
async function removeCollSong(cid, idx) {
  const c = currentCollection;
  if (!c || c.id !== cid || !c.custom) return;
  const song = (c.songs || [])[idx];
  if (!song) return;
  try {
    const r = await post('/api/collections/songs/remove', {id: cid, index: idx});
    if (!r || r.error) { toast((r && r.error) || '移除失败，请重试'); return; }
    // 正在播合集里的歌：移除的正是当前曲 → 保持音频继续播，但脱离合集上下文；移除前面的曲 → 序号前移
    if (audioCollection && collPlayingCid === cid) {
      if (collPlayingIdx === idx) {
        audioCollection = false; collPlayingCid = ''; collPlayingIdx = -1; collLoading = false; collFailed = false;
      } else if (collPlayingIdx > idx) {
        collPlayingIdx--;
      }
      syncPlayUI();
    }
    applyCollectionsPayload(r);
    toast('已从合集移除：' + (r.removed && r.removed.title ? r.removed.title : (song.title || '')));
    await openCollection(cid, true);
  } catch (e) {
    toast('无法连接本地服务，请确认播放器已启动');
  }
}
async function deleteCurrentCollection() {
  if (!currentCollection || !currentCollection.custom) return;
  const cid = currentCollection.id, name = currentCollection.name || '这个合集';
  if (!window.confirm(`确定删除自建合集「${name}」吗？\n只删除合集本身，不会删除本地歌曲文件。`)) return;
  try {
    const r = await post('/api/collections/delete', {id: cid});
    if (!r || r.error) { toast((r && r.error) || '删除失败，请重试'); return; }
    if (audioCollection && collPlayingCid === cid) {
      audioCollection = false; collPlayingCid = ''; collPlayingIdx = -1; collLoading = false; collFailed = false;
      syncPlayUI();
    }
    collOpenSeq++;
    currentCollection = null;
    view = 'all';
    document.querySelectorAll('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.view === 'all'));
    applyCollectionsPayload(r);
    updateMainPanels();
    renderList();
    renderCollections();
    toast(`已删除合集「${name}」`);
  } catch (e) {
    toast('无法连接本地服务，请确认播放器已启动');
  }
}

function bindCollectionUI() {
  const box = $('coll-songs');
  if (box) box.addEventListener('click', e => {
    const delLocalEl = e.target.closest('.coll-del-local');
    if (delLocalEl) {
      e.stopPropagation();
      const song = currentCollection && (currentCollection.songs || [])[Number(delLocalEl.dataset.delLocal)];
      const lt = collLocalTrack(song);
      if (!lt) { toast('这首歌的本地文件不存在（可能已删除）'); return; }
      deleteLocalTrack(lt, {collectionId: (currentCollection && currentCollection.custom) ? currentCollection.id : ''});
      return;
    }
    const remAllEl = e.target.closest('.coll-remove');
    if (remAllEl) {
      e.stopPropagation();
      const song = currentCollection && (currentCollection.songs || [])[Number(remAllEl.dataset.remove)];
      const lt = collLocalTrack(song);
      if (!lt) { toast('这首歌已不在歌单里'); return; }
      hideTrack(lt);
      return;
    }
    const delEl = e.target.closest('.coll-del');
    if (delEl) {
      e.stopPropagation();
      if (currentCollection && currentCollection.custom) removeCollSong(currentCollection.id, Number(delEl.dataset.del));
      return;
    }
    const emptyAct = e.target.closest('[data-empty-act]');
    if (emptyAct) {
      if (emptyAct.dataset.emptyAct === 'local') openCollLocalModal();
      else { setOnlineMode(true); try { $('search').focus(); } catch (err) {} }
      return;
    }
    const row = e.target.closest('.coll-row');
    if (!row) return;
    const i = Number(row.dataset.i);
    const curCid = currentCollection ? currentCollection.id : '';
    if (audioCollection && collPlayingCid === curCid && collPlayingIdx === i && !collLoading && !collFailed) { togglePlay(); return; }
    playCollectionAt(i);
  });
  const pa = $('coll-play-all');
  if (pa) pa.onclick = () => {
    if (!currentCollection || !(currentCollection.songs || []).length) { toast('这个合集还没有歌曲'); return; }
    if (currentCollection && audioCollection && collPlayingCid === currentCollection.id && collPlayingIdx === 0 && !audio.paused) { togglePlay(); return; }
    playCollectionAt(0);
  };
  const q = $('coll-quality');
  if (q) q.onchange = () => {
    onlineQualityKey = q.value;
    try { localStorage.setItem(ONLINE_QUALITY_KEY, onlineQualityKey); } catch (e) {}
    const oq = $('online-quality'); if (oq) oq.value = onlineQualityKey;
    toast('合集试听音质：' + ((dlQualityPresets[onlineQualityKey] || {}).label || onlineQualityKey) + '（点歌时生效）');
  };
  const rf = $('btn-coll-refresh');
  if (rf) rf.onclick = async () => {
    if (rf.disabled) return;
    rf.disabled = true;
    try {
      const r = await post('/api/collections/refresh', {});
      if (r.error) { toast(r.error); return; }
      collections = r.collections || [];
      renderCollections();
      if (view === 'collection' && currentCollection) {
        if (collections.some(c => c.id === currentCollection.id)) {
          await openCollection(currentCollection.id, true);
        } else {
          currentCollection = null; view = 'all';
          const navAll = document.querySelector('.nav-item[data-view="all"]');
          if (navAll) navAll.classList.add('active');
          updateMainPanels(); renderList(); renderCollections();
        }
      }
      const nCustom = collections.filter(c => c.custom).length;
      toast(`已按当前歌单刷新合集（自建合集 ${nCustom} 个已保留）`);
    } catch (e) {
      toast('刷新合集失败，请确认本地服务已启动');
    } finally {
      rf.disabled = false;
    }
  };
  // 新建 / 重命名 / 删除 / 从本地歌单添加
  const cn = $('btn-coll-new');
  if (cn) cn.onclick = () => { closeSidebar(); openCollNameModal({mode: 'create'}); };
  const ca = $('coll-add-local');
  if (ca) ca.onclick = openCollLocalModal;
  const cr = $('coll-rename');
  if (cr) cr.onclick = () => {
    if (!currentCollection || !currentCollection.custom) return;
    openCollNameModal({mode: 'rename', cid: currentCollection.id, name: currentCollection.name || ''});
  };
  const cd = $('coll-delete');
  if (cd) cd.onclick = deleteCurrentCollection;

  // 新建/重命名弹窗
  const nm = $('coll-name-modal');
  if (nm) {
    nm.addEventListener('click', e => { if (e.target === nm) closeCollNameModal(); });
    $('coll-name-close').onclick = closeCollNameModal;
    $('coll-name-cancel').onclick = closeCollNameModal;
    $('coll-name-ok').onclick = submitCollName;
    $('coll-name-input').addEventListener('keydown', e => {
      if (e.isComposing) return;
      if (e.key === 'Enter') { e.preventDefault(); submitCollName(); }
      else if (e.key === 'Escape') { e.preventDefault(); closeCollNameModal(); }
    });
  }
  // 添加到自建合集弹窗
  const pk = $('coll-pick-modal');
  if (pk) {
    pk.addEventListener('click', e => { if (e.target === pk) closeCollPickModal(); });
    $('coll-pick-close').onclick = closeCollPickModal;
    $('coll-pick-cancel').onclick = closeCollPickModal;
    $('coll-pick-create').onclick = createPickCollection;
    $('coll-pick-newname').addEventListener('keydown', e => {
      if (e.isComposing) return;
      if (e.key === 'Enter') { e.preventDefault(); createPickCollection(); }
      else if (e.key === 'Escape') { e.preventDefault(); closeCollPickModal(); }
    });
    const pl = $('coll-pick-list');
    if (pl) pl.addEventListener('click', e => {
      const item = e.target.closest('.coll-pick-item');
      if (item) addPickToCollection(item.dataset.cid);
    });
  }
  // 从本地歌单添加弹窗
  const lm = $('coll-local-modal');
  if (lm) {
    lm.addEventListener('click', e => { if (e.target === lm) closeCollLocalModal(); });
    $('coll-local-close').onclick = closeCollLocalModal;
    $('coll-local-done').onclick = closeCollLocalModal;
    const si = $('coll-local-search');
    let searchTmr = 0;
    if (si) {
      si.addEventListener('input', () => { clearTimeout(searchTmr); searchTmr = setTimeout(renderCollLocalList, 120); });
      si.addEventListener('keydown', e => {
        if (e.isComposing) return;
        if (e.key === 'Enter') { e.preventDefault(); clearTimeout(searchTmr); renderCollLocalList(); }
        else if (e.key === 'Escape') { e.preventDefault(); closeCollLocalModal(); }
      });
    }
    const sb = $('coll-local-search-btn');
    if (sb) sb.onclick = () => { clearTimeout(searchTmr); renderCollLocalList(); };
    const ll = $('coll-local-list');
    if (ll) ll.addEventListener('click', e => {
      const btn = e.target.closest('.coll-local-add');
      if (btn && !btn.disabled) addLocalSongToColl(Number(btn.dataset.tid), btn);
    });
  }
}

/* ---------- 桌面字幕（独立悬浮窗由服务端启动/关闭，页面负责把当前歌词推给悬浮窗） ---------- */
function subtitleSetUI() {
  ['btn-subtitle', 'np-subtitle'].forEach(id => {
    const el = $(id);
    if (!el) return;
    el.classList.toggle('active', subtitleOn);
    el.title = subtitleOn
      ? '桌面字幕已开启（点击关闭；字幕窗可拖动 / 滚轮缩放 / 右键关闭）'
      : '桌面字幕：在桌面悬浮显示当前歌词（可拖动 / 滚轮缩放 / 右键关闭）';
  });
  const nb = $('np-subtitle');
  if (nb) nb.textContent = subtitleOn ? '🖥 桌面字幕 · 开' : '🖥 桌面字幕';
}
function subtitlePayload() {
  const idx = activeLyricIdx;
  const line = idx >= 0 && lyricLines[idx] ? (lyricLines[idx].content || '') : '';
  const next = idx >= 0 && lyricLines[idx + 1] ? (lyricLines[idx + 1].content || '') : '';
  let title = '', artist = '';
  if (lyricCtx) { title = lyricCtx.title || ''; artist = lyricCtx.artist || ''; }
  if (!title && currentId !== null) {
    const t = all.find(x => x.id === currentId);
    if (t) { title = t.title || ''; artist = t.artist || ''; }
  }
  return {playing: !!playing, title: title, artist: artist, line: line, next: next, idx: idx};
}
function pushSubtitleState(force) {
  if (!subtitleOn) return;
  const p = subtitlePayload();
  const sig = [p.playing ? 1 : 0, p.title, p.artist, p.line, p.next, p.idx].join('\u0001');
  if (!force && sig === subtitleLastSig) return;
  subtitleLastSig = sig;
  post('/api/subtitle/state', p).then(r => {
    if (r && r.enabled === false && subtitleOn) {
      // 字幕窗已被右键关闭 / 进程退出：同步按钮状态
      subtitleOn = false;
      subtitleSetUI();
      stopSubtitleWatch();
    }
  }).catch(() => {});
}
function stopSubtitleWatch() {
  if (subtitleWatchTimer) { clearInterval(subtitleWatchTimer); subtitleWatchTimer = 0; }
}
function startSubtitleWatch() {
  stopSubtitleWatch();
  subtitleWatchTimer = setInterval(() => {
    if (!subtitleOn) { stopSubtitleWatch(); return; }
    api('/api/subtitle/state').then(s => {
      if (subtitleOn && s && s.enabled === false) {
        subtitleOn = false;
        subtitleSetUI();
        stopSubtitleWatch();
        toast('桌面字幕已关闭');
      }
    }).catch(() => {});
  }, 2000);
}
function syncSubtitleFromServer() {
  api('/api/subtitle/state').then(s => {
    const on = !!(s && s.enabled);
    subtitleOn = on;
    subtitleSetUI();
    if (on) { startSubtitleWatch(); subtitleLastSig = ''; pushSubtitleState(true); }
    else stopSubtitleWatch();
  }).catch(() => {});
}
async function toggleSubtitle() {
  const want = !subtitleOn;
  try {
    const r = await post('/api/subtitle/toggle', {on: want});
    if (r && r.error) { toast('桌面字幕启动失败：' + r.error); return; }
    subtitleOn = !!(r && r.enabled);
    subtitleSetUI();
    if (subtitleOn) {
      subtitleLastSig = '';
      startSubtitleWatch();
      pushSubtitleState(true);
      toast('桌面字幕已开启：拖动移动位置 · 滚轮缩放字号 · 右键关闭');
    } else {
      stopSubtitleWatch();
      toast('桌面字幕已关闭');
    }
  } catch (e) {
    toast('无法连接本地服务，请确认播放器已启动');
  }
}

/* ---------- FxSound 音效调音台（系统级音效，命令行实时调参） ---------- */
const FX_EFFECTS = [
  {key:'clarity', label:'清晰度'},
  {key:'ambience', label:'氛围感'},
  {key:'surround', label:'环绕'},
  {key:'dynamicboost', label:'动态增强'},
  {key:'bass', label:'低音增强'},
];
const FX_MASTER = [
  {key:'master_gain', label:'主增益', min:-20, max:20, step:0.5, unit:'dB'},
  {key:'balance', label:'平衡', min:-20, max:20, step:1, unit:''},
  {key:'volume_leveling', label:'音量均衡', min:0, max:10, step:0.5, unit:''},
  {key:'filter_q', label:'滤波 Q', min:0.5, max:4, step:0.5, unit:''},
];
let fxOpen = false, fxState = null, fxBusy = false, fxDebounce = 0, fxPending = null;

function fxSliderHtml(label, val, min, max, step, attrs, fmt) {
  const shown = fmt ? fmt(val) : (Number(val).toFixed(1));
  return `<div class="fx-slider-row">
    <span class="fx-slider-label" title="${esc(label)}">${esc(label)}</span>
    <input type="range" class="fx-range" min="${min}" max="${max}" step="${step}" value="${val}" ${attrs} data-shown="${esc(shown)}">
    <span class="fx-slider-val">${esc(shown)}</span>
  </div>`;
}
function fxSyncRowVal(input) {
  const row = input.closest('.fx-slider-row, .fx-eq-row');
  if (!row) return;
  const valEl = row.querySelector('.fx-slider-val');
  if (!valEl) return;
  let v = Number(input.value);
  const isDb = input.dataset.fxUnit === 'dB';
  valEl.textContent = isDb ? (v > 0 ? '+' : '') + v.toFixed(1) : v.toFixed(1);
}
function fxRender(state) {
  fxState = state;
  const power = $('fx-power'), powerText = $('fx-power-text');
  power.checked = !!state.power;
  powerText.textContent = state.power ? '开' : '关';
  $('np-fx').classList.toggle('on', !!state.power);

  // 预设下拉
  const sel = $('fx-preset');
  const built = (state.presets && state.presets.built_in) || [];
  const user = (state.presets && state.presets.user_defined) || [];
  const groups = [];
  if (built.length) groups.push(`<optgroup label="内置预设">${built.map(p =>
    `<option value="${esc(p.name)}" ${p.name === state.selected_preset ? 'selected' : ''}>${esc(p.name)}${p.modified ? ' *' : ''}</option>`).join('')}</optgroup>`);
  if (user.length) groups.push(`<optgroup label="自定义预设">${user.map(p =>
    `<option value="${esc(p.name)}" ${p.name === state.selected_preset ? 'selected' : ''}>${esc(p.name)}${p.modified ? ' *' : ''}</option>`).join('')}</optgroup>`);
  sel.innerHTML = groups.join('');

  // 音效增强滑块
  const eff = state.effects || {};
  $('fx-effects').innerHTML = FX_EFFECTS.map(e =>
    fxSliderHtml(e.label, Number(eff[e.key] || 0).toFixed(2), 0, 10, 0.1, `data-fx-group="effect" data-fx-key="${e.key}"`)
  ).join('');

  // 均衡器 EQ
  const eq = state.equalizer || {};
  const bands = eq.bands || [];
  $('fx-eq-hint').textContent = bands.length ? `${bands.length} 段` : '';
  $('fx-eq').innerHTML = bands.map(b =>
    `<div class="fx-eq-row">
      <span class="fx-eq-freq">${b.frequency >= 1000 ? (b.frequency / 1000).toFixed(b.frequency % 1000 ? 1 : 0) + 'k' : Math.round(b.frequency)}</span>
      <input type="range" class="fx-range" min="-12" max="12" step="0.5" value="${Number(b.gain || 0)}" data-fx-group="band" data-fx-key="${b.index}">
      <span class="fx-slider-val">${Number(b.gain || 0) > 0 ? '+' : ''}${Number(b.gain || 0).toFixed(1)}</span>
    </div>`).join('');

  // 主控滑块
  $('fx-master').innerHTML = FX_MASTER.map(m =>
    fxSliderHtml(m.label, Number(eq[m.key] || 0).toFixed(1), m.min, m.max, m.step,
      `data-fx-group="master" data-fx-key="${m.key}" data-fx-unit="${m.unit}"`,
      v => (m.unit === 'dB' && Number(v) > 0 ? '+' : '') + Number(v).toFixed(1))
  ).join('');

  // 输出设备
  const outs = state.output_devices || [];
  $('fx-output').innerHTML = outs.map(d =>
    `<option value="${esc(d)}" ${d === state.selected_output ? 'selected' : ''}>${esc(d)}</option>`).join('');
}
function fxShowNotice(html) {
  const n = $('fx-notice');
  n.innerHTML = html;
  n.hidden = false;
}
function fxSend(body, opts) {
  opts = opts || {};
  if (fxBusy) { fxPending = {body, opts}; return; }
  fxBusy = true;
  post('/api/fx/control', body).then(res => {
    fxBusy = false;
    if (res.error) { toast('FxSound：' + res.error); return; }
    if (res.fx && res.fx.state) {
      if (opts.full !== false) fxRender(res.fx.state);
      else { fxState = res.fx.state; $('fx-power').checked = !!res.fx.state.power; $('fx-power-text').textContent = res.fx.state.power ? '开' : '关'; $('np-fx').classList.toggle('on', !!res.fx.state.power); }
    }
    if (opts.toast) toast(opts.toast);
  }).catch(() => {
    fxBusy = false;
    toast('FxSound 控制失败，请确认本地服务已启动');
  }).finally(() => {
    if (fxPending) { const p = fxPending; fxPending = null; fxSend(p.body, p.opts); }
  });
}
function fxQueueSlider(input) {
  // 合并同一时间窗内的连续拖动，减少命令行调用次数
  const group = input.dataset.fxGroup, key = input.dataset.fxKey;
  const val = Number(input.value);
  clearTimeout(fxDebounce);
  fxDebounce = setTimeout(() => {
    if (group === 'effect') fxSend({set_effect: key + ':' + val.toFixed(2)}, {full: false});
    else if (group === 'band') fxSend({set_band_gain: key + ':' + val.toFixed(1)}, {full: false});
    else if (group === 'master') fxSend({[key]: val.toFixed(1)}, {full: false});
  }, 160);
}
let fxSetupTimer = null, fxLaunchTimer = null, fxSetupAutoTried = false;

function fxClearTimers() {
  if (fxSetupTimer) { clearInterval(fxSetupTimer); fxSetupTimer = null; }
  if (fxLaunchTimer) { clearInterval(fxLaunchTimer); fxLaunchTimer = null; }
}
function fxNoticeBox(html) {
  fxShowNotice(html);
  $('fx-body').style.opacity = '.4';
}
function fxBindBtn(id, fn) {
  const b = $(id);
  if (b) b.onclick = fn;
}
function fxSetupNotice(st) {
  st = st || {};
  const tip = (st.phase === 'start' || st.phase === 'elevate' || !st.phase)
    ? ' 请在弹出的系统提示中点击 <b>「是」</b>。' : '';
  fxNoticeBox('正在自动准备 FxSound 音效驱动（仅首次）…<br>' + esc(st.msg || '正在请求管理员权限…') + tip);
}
function fxSetupFailed(msg) {
  fxClearTimers();
  fxNoticeBox('音效驱动尚未就绪：' + esc(msg || '安装未完成') + '<br><button id="fx-setup-btn">重新一键启用音效</button>');
  fxBindBtn('fx-setup-btn', fxStartSetup);
}
function fxStartSetup() {
  fxClearTimers();
  fxNoticeBox('首次启用音效需要安装一次 FxSound 虚拟声卡驱动（Windows 系统限制，只需一次）。<br>正在请求管理员权限，请在弹出的系统提示中点击 <b>「是」</b>…');
  post('/api/fx/setup', {}).then(res => {
    if (res.error) { fxSetupFailed(res.error); return; }
    if (res.driver) { fxLaunchAndWait(); return; }
    if (res.setup) fxSetupNotice(res.setup);
    fxPollSetup();
  }).catch(() => fxSetupFailed('请求本地服务失败'));
}
function fxPollSetup() {
  if (fxSetupTimer) clearInterval(fxSetupTimer);
  const t0 = Date.now();
  fxSetupTimer = setInterval(() => {
    api('/api/fx/status').then(res => {
      if (res.driver) { fxClearTimers(); fxLaunchAndWait(); return; }
      const st = res.setup || {};
      if (st.state === 'error') { fxSetupFailed(st.msg); return; }
      if (st.state === 'done') { fxSetupFailed('驱动已安装但尚未生效，请重启电脑后再试'); return; }
      if (Date.now() - t0 > 240000) { fxSetupFailed('等待超时，请重试'); return; }
      if (st.state === 'running') fxSetupNotice(st);
    }).catch(() => {});
  }, 1000);
}
function fxShowPanelState(state) {
  $('fx-notice').hidden = true;
  $('fx-notice').innerHTML = '';
  $('fx-body').style.opacity = '';
  fxRender(state);
}
function fxPollUntilRunning(t0) {
  if (fxLaunchTimer) clearInterval(fxLaunchTimer);
  fxLaunchTimer = setInterval(() => {
    api('/api/fx/status').then(s => {
      if (s.running && s.state) { fxClearTimers(); fxShowPanelState(s.state); return; }
      if (Date.now() - t0 > 25000) {
        fxClearTimers();
        fxNoticeBox('FxSound 启动超时。<br><button id="fx-launch-btn">重试启动</button>');
        fxBindBtn('fx-launch-btn', fxLaunchAndWait);
      }
    }).catch(() => {});
  }, 900);
}
function fxLaunchAndWait() {
  fxClearTimers();
  fxNoticeBox('正在启动 FxSound…');
  post('/api/fx/launch', {}).then(res => {
    if (res.need_setup) { fxPollSetup(); return; }
    if (res.error) {
      fxNoticeBox('启动 FxSound 失败：' + esc(res.error) + '<br><button id="fx-launch-btn">重试启动</button>');
      fxBindBtn('fx-launch-btn', fxLaunchAndWait);
      return;
    }
    fxPollUntilRunning(Date.now());
  }).catch(() => fxSetupFailed('请求本地服务失败'));
}
function fxLoad() {
  api('/api/fx/status').then(res => {
    if (!res.installed) {
      fxNoticeBox('未检测到 FxSound 程序，请确认压缩包完整（FxSound 文件夹不能删）。');
      return;
    }
    if (res.running && res.state) { fxClearTimers(); fxShowPanelState(res.state); return; }
    if (res.running) { fxNoticeBox('FxSound 正在启动，请稍候…'); fxPollUntilRunning(Date.now()); return; }
    if (!res.driver) {
      const st = res.setup || {};
      if (st.state === 'running') { fxSetupNotice(st); fxPollSetup(); return; }
      if (st.state === 'error') { fxSetupFailed(st.msg); return; }
      if (!fxSetupAutoTried) { fxSetupAutoTried = true; fxStartSetup(); return; }
      fxNoticeBox('启用 FxSound 音效需先安装一次虚拟声卡驱动（仅首次，需要管理员确认）。<br><button id="fx-setup-btn">一键启用音效</button>');
      fxBindBtn('fx-setup-btn', fxStartSetup);
      return;
    }
    fxNoticeBox('FxSound 当前未运行，点下面按钮启动后即可在此调音：<br><button id="fx-launch-btn">启动 FxSound</button>');
    fxBindBtn('fx-launch-btn', fxLaunchAndWait);
  }).catch(() => toast('读取 FxSound 状态失败'));
}
function toggleFxPanel(force) {
  fxOpen = force != null ? !!force : !fxOpen;
  $('fx-panel').hidden = !fxOpen;
  if (fxOpen) fxLoad(); else fxClearTimers();
}

function bindFx() {
  $('np-fx').onclick = () => toggleFxPanel();
  $('fx-close').onclick = () => toggleFxPanel(false);
  $('fx-power').onchange = e => fxSend({power: e.target.checked ? 1 : 0});
  $('fx-preset').onchange = e => fxSend({preset: e.target.value});
  $('fx-output').onchange = e => fxSend({output: e.target.value});
  $('fx-undo').onclick = () => fxSend({undo_preset: 1}, {toast: '已撤销未保存的改动'});
  $('fx-save').onclick = () => {
    const name = prompt('输入新预设名称：', '我的音效');
    if (!name || !name.trim()) return;
    fxSend({save_preset: name.trim()}, {toast: '已保存预设：' + name.trim()});
  };
  // 滑块事件委托：拖动时实时更新数值 + 防抖发送；松手立即提交最终值
  ['fx-effects', 'fx-eq', 'fx-master'].forEach(id => {
    const box = $(id);
    box.addEventListener('input', e => {
      if (!e.target.classList.contains('fx-range')) return;
      fxSyncRowVal(e.target);
      fxQueueSlider(e.target);
    });
    box.addEventListener('change', e => {
      if (!e.target.classList.contains('fx-range')) return;
      clearTimeout(fxDebounce);
      const group = e.target.dataset.fxGroup, key = e.target.dataset.fxKey, val = Number(e.target.value);
      if (group === 'effect') fxSend({set_effect: key + ':' + val.toFixed(2)}, {full: false});
      else if (group === 'band') fxSend({set_band_gain: key + ':' + val.toFixed(1)}, {full: false});
      else if (group === 'master') fxSend({[key]: val.toFixed(1)}, {full: false});
    });
  });
}

/* ---------- 事件绑定 ---------- */
/* ---------- 移动端：侧栏抽屉 + 手机访问弹窗 ---------- */
function openSidebar() { const a = $('app'); if (a) a.classList.add('nav-open'); }
function closeSidebar() { const a = $('app'); if (a) a.classList.remove('nav-open'); }

function closeLanModal() { const m = $('lan-modal'); if (m) m.hidden = true; }
function fallbackCopy(text, done) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    done(ok);
  } catch (e) { done(false); }
}
function copyText(text, msgEl) {
  const done = ok => {
    if (msgEl) msgEl.textContent = ok ? '已复制：' + text : '复制失败，请手动输入上面显示的地址';
    if (ok) toast('已复制地址：' + text);
  };
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(() => done(true)).catch(() => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}
function openLanModal() {
  const modal = $('lan-modal');
  if (!modal) return;
  modal.hidden = false;
  $('lan-msg').textContent = '';
  $('lan-qr').innerHTML = '<div class="lan-qr-loading">正在生成二维码…</div>';
  $('lan-urls').innerHTML = '';
  $('lan-tip').textContent = '';
  api('/api/lan').then(d => {
    if (!d || d.error) throw new Error((d && d.error) || '读取失败');
    const urls = d.urls || [];
    if (!d.enabled) {
      $('lan-qr').innerHTML = '<div class="lan-qr-off">未开启手机访问</div>';
      $('lan-tip').textContent = '当前仅允许本机访问：在程序目录的 config.json 中设置 "lan": true（或删除 "lan": false）后重启程序，即可用手机访问。';
      return;
    }
    if (!urls.length) {
      $('lan-qr').innerHTML = '<div class="lan-qr-off">未检测到局域网地址</div>';
      $('lan-tip').textContent = '没有检测到局域网地址，请确认电脑已经连上 Wi-Fi 或网线后再打开这个窗口。';
      return;
    }
    $('lan-qr').innerHTML = d.qr_svg || '<div class="lan-qr-off">二维码生成失败</div>';
    $('lan-urls').innerHTML = urls.map(u => `<button class="lan-url" data-url="${esc(u)}" title="点击复制地址"><span class="lan-url-text">${esc(u)}</span><span class="lan-url-copy">复制</span></button>`).join('');
    $('lan-urls').querySelectorAll('.lan-url').forEach(btn => {
      btn.onclick = () => copyText(btn.dataset.url, $('lan-msg'));
    });
    $('lan-tip').textContent = '用手机扫描上面的二维码，或在手机浏览器地址栏输入上面的地址。电脑和手机必须在同一个 Wi-Fi / 局域网内。';
  }).catch(() => {
    $('lan-qr').innerHTML = '<div class="lan-qr-off">获取失败</div>';
    $('lan-tip').textContent = '无法读取局域网地址，请确认程序服务正在运行。';
  });
}

function bind() {
  bindFx();
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.onclick = () => {
      if (selectMode) { selectMode = false; selected.clear(); }
      view = btn.dataset.view;
      closeSidebar();
      document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
      btn.classList.add('active');
      renderArtists(); renderList(); updateMainPanels(); renderCollections();
    };
  });
  // 列表多选：进入 / 全选（取消全选）/ 收藏 / 加入合集 / 取消（退出并清空已选）
  $('sel-toggle').onclick = enterSelect;
  $('sel-cancel').onclick = () => exitSelect(false);
  $('sel-all').onclick = toggleSelectAll;
  $('sel-like').onclick = batchLikeSelected;
  $('sel-add').onclick = batchAddToCollection;
  $('track-head').addEventListener('click', e => {
    if (selectMode && e.target.closest('.th-idx')) toggleSelectAll();
  });
  $('search').oninput = e => {
    $('clear-search').style.display = e.target.value.trim() ? 'block' : 'none';
    if (onlineMode) return;   // 在线模式搜索词只用于网络搜歌，不写入本地过滤变量
    search = e.target.value.trim();
    renderList();
  };
  $('search').onkeydown = e => {
    if (onlineMode && e.key === 'Enter') { e.preventDefault(); onlineDoSearch(); }
  };
  $('online-search-btn').onclick = onlineDoSearch;
  $('clear-search').onclick = () => {
    $('search').value = ''; search = ''; $('clear-search').style.display = 'none';
    if (!onlineMode) renderList();
  };
  document.querySelectorAll('#src-switch .ss-btn').forEach(btn => {
    btn.onclick = () => setOnlineMode(btn.dataset.src === 'online');
  });
  $('sort').onchange = e => { sortBy = e.target.value; renderList(); };
  $('btn-play-mode').onclick = e => { e.stopPropagation(); $('mode-wrap').classList.toggle('open'); };
  $('mode-menu').querySelectorAll('.mode-opt').forEach(opt => {
    opt.onclick = e => { e.stopPropagation(); setPlayMode(opt.dataset.mode); $('mode-wrap').classList.remove('open'); };
  });
  document.addEventListener('click', e => {
    if (!e.target.closest('#mode-wrap')) $('mode-wrap').classList.remove('open');
  });
  $('btn-open-pot').onclick = openInPotPlayer;
  $('np-pot').onclick = openInPotPlayer;
  $('btn-prev').onclick = () => step(-1);
  $('btn-next').onclick = () => step(1);
  $('btn-play').onclick = togglePlay;
  $('np-prev').onclick = () => step(-1);
  $('np-next').onclick = () => step(1);
  $('np-play').onclick = togglePlay;
  const toggleLike = () => {
    if (audioOnline) { toast('在线试听不写入本地歌单，暂不支持收藏'); return; }
    if (currentId === null) return;
    liked.has(currentId) ? liked.delete(currentId) : liked.add(currentId);
    saveLocal(); syncLikeBtn(); renderList();
    $('nav-count-liked').textContent = liked.size;
  };
  $('btn-like').onclick = toggleLike;
  $('np-like').onclick = toggleLike;
  // 单曲放大：在线播放 / 合集试听时即使本地音乐库为空也要能进入（放大歌词 + FxSound 音效都在放大页）
  const tryExpand = () => {
    if (!audioOnline && !all.length) { toast('音乐库为空：先播放一首在线歌曲，或读取本地歌曲'); return; }
    setExpanded(true);
  };
  $('btn-expand').onclick = tryExpand;
  $('vinyl-wrap').onclick = tryExpand;
  $('np-back').onclick = () => setExpanded(false);
  $('btn-lyric').onclick = () => $('lyric-drawer').classList.toggle('open');
  $('close-lyric').onclick = () => $('lyric-drawer').classList.remove('open');
  const sbMain = $('btn-subtitle'), sbNp = $('np-subtitle');
  if (sbMain) sbMain.onclick = toggleSubtitle;
  if (sbNp) sbNp.onclick = toggleSubtitle;
  subtitleSetUI();
  bindSeek($('progress'));
  bindSeek($('np-progress'));
  bindLyricBrowse($('np-lyric-scroll'));
  ['volume', 'np-volume'].forEach(id => {
    $(id).oninput = e => {
      audio.volume = Number(e.target.value);
      $('volume').value = $('np-volume').value = e.target.value;
    };
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if ($('app').classList.contains('nav-open')) { closeSidebar(); return; }
      if (!$('lan-modal').hidden) { closeLanModal(); return; }
      if (!$('confirm-modal').hidden) { closeConfirmDialog(false); return; }
      if (!$('uninstall-modal').hidden) { closeUninstallModal(); return; }
      if (!$('settings-modal').hidden) { closeSettingsModal(); return; }
      if (!$('dl-modal').hidden) { closeDlModal(); return; }
      if (expanded) { setExpanded(false); return; }
    }
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    else if (e.code === 'ArrowRight') step(1);
    else if (e.code === 'ArrowLeft') step(-1);
  });
  // 读取本地歌曲（原地引用，不复制）：顶部按钮直接弹出选择窗口；拖拽仍可复制进音乐库
  $('btn-import').onclick = () => pickAndReference('files');
  $('btn-storage') && ($('btn-storage').onclick = () => { closeSidebar(); openSettingsModal(); });
  // 移动端抽屉与「手机访问」弹窗
  const navToggle = $('nav-toggle');
  if (navToggle) navToggle.onclick = openSidebar;
  const navBackdrop = $('nav-backdrop');
  if (navBackdrop) navBackdrop.onclick = closeSidebar;
  const sidebarClose = $('sidebar-close');
  if (sidebarClose) sidebarClose.onclick = closeSidebar;
  ['btn-lan', 'btn-lan-side'].forEach(id => {
    const b = $(id);
    if (b) b.onclick = () => { closeSidebar(); openLanModal(); };
  });
  const lanClose = $('lan-close'), lanDone = $('lan-done'), lanModal = $('lan-modal');
  if (lanClose) lanClose.onclick = closeLanModal;
  if (lanDone) lanDone.onclick = closeLanModal;
  if (lanModal) lanModal.addEventListener('click', e => { if (e.target === lanModal) closeLanModal(); });
  $('import-files').onchange = e => { const fs = [...(e.target.files || [])]; e.target.value = ''; importFiles(fs); };
  $('import-folder').onchange = e => { const fs = [...(e.target.files || [])]; e.target.value = ''; importFiles(fs); };
  const dropZone = $('track-section');
  if (dropZone) {
    ['dragenter', 'dragover'].forEach(ev => dropZone.addEventListener(ev, e => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
        e.preventDefault();
        dropZone.classList.add('drop-hover');
      }
    }));
    dropZone.addEventListener('dragleave', e => {
      if (!e.relatedTarget || !dropZone.contains(e.relatedTarget)) dropZone.classList.remove('drop-hover');
    });
    dropZone.addEventListener('drop', e => {
      e.preventDefault();
      dropZone.classList.remove('drop-hover');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) importFiles([...e.dataTransfer.files]);
    });
  }
  loadSources();
  bindDownload();
}

/* ---------- 搜索下载弹窗（在线搜歌 + 洛雪音源取链，多任务并行下载） ---------- */
let dlResults = [], dlSelected = new Set();
let dlPollTimer = null, dlSearchBusy = false, dlStarting = false, dlSearchWatch = false;
let dlLastSearchStamp = '';
let dlJobs = [];                  // 最近一次状态里的下载任务（按创建时间倒序）
const dlJobSeen = new Map();      // jobId -> 上次状态，用于状态变化时只提示一次
const dlCancelPending = new Set(); // 已点击「取消」、等待服务端确认的任务

function openDlModal() {
  $('dl-modal').hidden = false;
  $('dl-keyword').focus();
  if (!dlSources.length) loadSources();
  // 打开时主动向服务端同步真实状态：若任务仍在跑恢复轮询，否则确保按钮/搜索可点
  dlSync(true);
}
function closeDlModal() {
  $('dl-modal').hidden = true;
  // 弹窗关闭后任务继续在后台运行；轮询会继续以更新顶部按钮上的下载数量/进度
}
function dlSetSearchBusy(busy) {
  dlSearchBusy = busy;
  $('dl-search-btn').disabled = busy;
  $('dl-search-btn').textContent = busy ? '搜索中…' : '搜索';
  $('btn-dl').classList.toggle('searching', busy);
}
// 切屏回来 / 窗口重新聚焦时主动同步，避免后台节流导致轮询中断、按钮卡在 busy
function dlSync(allowPoll) {
  api('/api/dl/status').then(st => {
    const active = dlApplyStatus(st);
    if (active && allowPoll) dlStartPoll();
    else if (!active) dlStopPoll();
  }).catch(() => {});
}
function dlShowProgress(msg, pct) {
  $('dl-progress').hidden = false;
  $('dl-progress-msg').textContent = msg;
  $('dl-progress-pct').textContent = pct != null ? Math.round(pct) + '%' : '';
  $('dl-progress-fill').style.width = (pct != null ? Math.max(0, Math.min(100, pct)) : 0) + '%';
}
function dlHideProgress() { $('dl-progress').hidden = true; }
function dlStopPoll() {
  clearInterval(dlPollTimer); dlPollTimer = null;
}

function dlRenderResults(list) {
  $('dl-result-head').hidden = list.length === 0;
  if (!list.length) return;
  const rows = list.map(r => {
    const badge = r.ext === 'flac' ? 'flac' : (r.ext === 'mp3' ? 'mp3' : 'other');
    const sel = dlSelected.has(r.key);
    return `<tr class="${sel ? 'selected' : ''}" data-key="${esc(r.key)}">
      <td class="c-check"><input type="checkbox" ${sel ? 'checked' : ''}></td>
      <td class="c-id">${r.id}</td>
      <td class="c-song" title="${esc(r.songname)}">${esc(r.songname)}</td>
      <td title="${esc(r.singers)}">${esc(r.singers)}</td>
      <td title="${esc(r.album)}">${esc(r.album)}</td>
      <td class="c-size">${esc(r.filesize)}</td>
      <td class="c-dur">${esc(r.duration)}</td>
      <td class="c-src"><span class="dl-src-tag">${esc(r.source)}</span></td>
      <td><span class="dl-badge ${badge}">${esc((r.ext || '?').toUpperCase())}</span></td>
    </tr>`;
  }).join('');
  $('dl-results').innerHTML = `<table class="dl-table"><thead><tr>
    <th class="c-check"></th><th class="c-id">#</th><th>歌名</th><th>歌手</th><th>专辑</th>
    <th>大小</th><th>时长</th><th>来源</th><th>格式</th>
  </tr></thead><tbody>${rows}</tbody></table>`;
  $('dl-result-count').textContent = `共 ${list.length} 个结果`;
  $('dl-check-all').checked = dlResults.length > 0 && dlSelected.size === dlResults.length;
  $('dl-results').querySelectorAll('tbody tr').forEach(tr => {
    tr.onclick = e => {
      const key = tr.dataset.key;
      const cb = tr.querySelector('input');
      if (e.target.tagName === 'INPUT') {
        e.target.checked ? dlSelected.add(key) : dlSelected.delete(key);
      } else {
        dlSelected.has(key) ? dlSelected.delete(key) : dlSelected.add(key);
        if (cb) cb.checked = dlSelected.has(key);
      }
      tr.classList.toggle('selected', dlSelected.has(key));
      $('dl-check-all').checked = dlResults.length > 0 && dlSelected.size === dlResults.length;
      dlUpdateSelected();
    };
  });
}

function dlUpdateSelected() {
  const n = dlSelected.size;
  $('dl-selected').textContent = `已选 ${n} 首`;
  const btn = $('dl-download-btn');
  btn.disabled = n === 0 || dlStarting;
  btn.textContent = dlStarting ? '提交中…' : (n ? `下载所选 (${n})` : '下载所选');
}

function dlShowEmpty(msg) {
  $('dl-result-head').hidden = true;
  $('dl-results').innerHTML = `<div class="dl-empty"><span class="dl-empty-ico">⌕</span>${esc(msg)}<small>换个歌名、歌手或去掉多余关键字再试</small></div>`;
}

/* ---------- 并行下载任务卡片 ---------- */
function dlJobTitle(j) {
  const items = j.items || [];
  if (items.length === 1) {
    const it = items[0];
    return (it.title || '未命名') + (it.artist ? ' — ' + it.artist : '');
  }
  if (items.length > 1) return `批量下载 ${items.length} 首`;
  return '下载任务';
}
function dlJobDetail(j) {
  const items = j.items || [];
  const files = j.files || [];
  if (j.status === 'done') {
    if (files.length === 1) {
      const f = files[0];
      return `已存入音乐库：${f.name} · ${f.size} MB · ${f.source}${f.lyric ? ' · 含歌词' : ''}`;
    }
    const fails = items.filter(it => it.status === 'failed');
    let s = `完成：成功 ${files.length} 首`;
    if (fails.length) s += `，失败 ${fails.length} 首（${fails[0].title}${fails.length > 1 ? ' 等' : ''}）`;
    if (files.length) s += ` · ${files.slice(0, 2).map(f => f.name).join('、')}${files.length > 2 ? ' 等' : ''}`;
    return s;
  }
  if (j.status === 'cancelled') return '已取消下载';
  if (j.status === 'error') return j.message || '下载任务出错';
  const working = items.filter(it => it.status === 'working');
  const doneN = items.filter(it => it.status === 'done').length;
  if (items.length === 1) {
    const it = working[0] || items[0] || {};
    let msg = it.message || '准备中…';
    if (it.quality && !String(msg).includes(it.quality)) msg += ' · ' + it.quality;
    return `${it.title || '下载中'} · ${msg}`;
  }
  if (working.length) {
    return `正在下载 ${working.length} 首：${working.slice(0, 2).map(w => w.title).join('、')}${working.length > 2 ? ' 等' : ''}（已完成 ${doneN}/${items.length}）`;
  }
  return j.message || '正在准备…';
}
function dlJobCard() {
  const card = document.createElement('div');
  card.className = 'dl-job';
  card.innerHTML = `<div class="dl-job-top">
      <span class="dl-job-ico"></span>
      <span class="dl-job-title"></span>
      <span class="dl-job-pct"></span>
      <span class="dl-job-act"></span>
    </div>
    <div class="dl-job-track"><div class="dl-job-fill"></div></div>
    <div class="dl-job-msg"></div>`;
  return card;
}
function dlUpdateJobCard(card, j) {
  const active = !!(j.running && j.status === 'downloading');
  const status = active ? 'running' : (j.status || 'done');
  if (card.dataset.status !== status) card.dataset.status = status;
  const pct = active ? Math.max(0, Math.min(100, Number(j.pct) || 0)) : (status === 'done' ? 100 : 0);
  const ico = card.querySelector('.dl-job-ico');
  const icoTxt = status === 'done' ? '✓' : status === 'cancelled' ? '⊘' : status === 'error' ? '!' : '⬇';
  if (ico.textContent !== icoTxt) ico.textContent = icoTxt;
  const title = dlJobTitle(j);
  const tEl = card.querySelector('.dl-job-title');
  if (tEl.textContent !== title) { tEl.textContent = title; tEl.title = title; }
  const pctEl = card.querySelector('.dl-job-pct');
  const pctTxt = active ? Math.round(pct) + '%' : '';
  if (pctEl.textContent !== pctTxt) pctEl.textContent = pctTxt;
  card.querySelector('.dl-job-fill').style.width = pct + '%';
  const msg = dlJobDetail(j);
  const mEl = card.querySelector('.dl-job-msg');
  if (mEl.textContent !== msg) { mEl.textContent = msg; mEl.title = msg; }
  const act = card.querySelector('.dl-job-act');
  const cancelling = dlCancelPending.has(j.id);
  const mode = active ? (cancelling ? 'cancelling' : 'cancel') : 'dismiss';
  if (act.dataset.mode !== mode) {
    act.dataset.mode = mode;
    if (mode === 'dismiss') {
      act.innerHTML = `<button class="dl-job-close" title="移除记录">×</button>`;
      act.querySelector('button').onclick = () => dlDismissJob(j.id);
    } else {
      act.innerHTML = `<button class="dl-job-cancel">取消</button>`;
      const b = act.querySelector('button');
      b.onclick = () => dlCancelJob(j.id);
    }
  }
  if (mode !== 'dismiss') {
    const b = act.querySelector('button');
    if (b) {
      b.disabled = cancelling;
      const txt = cancelling ? '取消中…' : '取消';
      if (b.textContent !== txt) b.textContent = txt;
    }
  }
}
function dlRenderJobs() {
  const box = $('dl-jobs');
  if (!box) return;
  if (!dlJobs.length) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  if (!box.querySelector('.dl-jobs-list')) {
    box.innerHTML = `<div class="dl-jobs-head"><span class="dl-jobs-title">下载任务</span><span class="dl-jobs-count" id="dl-jobs-count"></span></div><div class="dl-jobs-list" id="dl-jobs-list"></div>`;
  }
  const activeN = dlJobs.filter(j => j.running && j.status === 'downloading').length;
  $('dl-jobs-count').textContent = activeN
    ? `${activeN} 个进行中 · 可继续搜索并下载其他歌曲`
    : `共 ${dlJobs.length} 个 · 可继续下载新歌曲`;
  const list = $('dl-jobs-list');
  [...list.children].forEach(el => { if (!dlJobs.some(j => j.id === el.dataset.job)) el.remove(); });
  dlJobs.forEach((j, idx) => {
    let card = null;
    for (const el of list.children) { if (el.dataset.job === j.id) { card = el; break; } }
    if (!card) { card = dlJobCard(); card.dataset.job = j.id; }
    if (list.children[idx] !== card) list.insertBefore(card, list.children[idx] || null);
    dlUpdateJobCard(card, j);
  });
}
function dlCancelJob(id) {
  if (dlCancelPending.has(id)) return;
  dlCancelPending.add(id);
  dlRenderJobs();
  post('/api/dl/cancel', {id: id}).then(res => {
    if (res.error) { dlCancelPending.delete(id); toast(res.error); dlRenderJobs(); }
    dlSync(true);
  }).catch(() => { dlCancelPending.delete(id); toast('取消请求失败'); dlRenderJobs(); });
}
function dlDismissJob(id) {
  post('/api/dl/dismiss', {id: id}).then(() => dlSync(true)).catch(() => {});
}
function dlUpdateTopBadge(activeJobs, searching) {
  const btn = $('btn-dl');
  if (!btn) return;
  btn.classList.toggle('busy', searching || activeJobs > 0);
  const badge = $('dl-badge-count');
  if (badge) {
    badge.hidden = !(activeJobs > 0);
    badge.textContent = activeJobs > 0 ? String(activeJobs) : '';
  }
  btn.title = activeJobs > 0
    ? `正在下载 ${activeJobs} 个任务（点开查看进度或取消）`
    : '在线搜索歌曲并下载到音乐库';
}

// 统一处理服务端状态：搜索与下载任务互相独立，可同时进行
// 返回 true 表示仍有进行中的搜索或下载任务（需要继续轮询）
function dlApplyStatus(st) {
  const s = st.search || {};
  const sRunning = !!st.search_running;
  // ---- 搜索状态 ----
  if (sRunning || s.status === 'searching') {
    dlSearchWatch = true;
    dlSetSearchBusy(true);
    dlShowProgress(s.message || '正在搜索…',
      s.total_sources ? (s.done_sources || 0) / s.total_sources * 100 : 0);
  } else {
    dlSetSearchBusy(false);
    dlHideProgress();
    const stamp = (s.status || '') + '|' + (s.updated || 0);
    if (dlSearchWatch && stamp !== dlLastSearchStamp) {
      dlLastSearchStamp = stamp;
      dlSearchWatch = false;
      if (s.status === 'done') {
        dlResults = s.results || [];
        dlSelected = new Set();
        dlRenderResults(dlResults);
        dlUpdateSelected();
        toast('搜索完成，勾选想下载的版本');
      } else if (s.status === 'empty') {
        dlResults = [];
        dlSelected = new Set();
        dlShowEmpty(s.message || '没有搜到匹配的歌曲');
        dlUpdateSelected();
      }
    }
  }

  // ---- 下载任务 ----
  const jobs = Array.isArray(st.jobs) ? st.jobs : [];
  dlJobs = jobs;
  for (const j of jobs) {
    const key = j.status + (j.running ? '*' : '');
    const prev = dlJobSeen.get(j.id);
    if (prev === key) continue;
    dlJobSeen.set(j.id, key);
    if (prev === undefined) continue;   // 首次见到（例如刷新页面）不弹提示
    if (j.status === 'done') {
      dlCancelPending.delete(j.id);
      const okN = (j.files || []).length;
      toast(`下载完成：成功 ${okN} 首` + (j.failed ? `，失败 ${j.failed} 首` : ''));
      syncCatalog();
      setTimeout(syncCatalog, 1500);   // 等服务端重建歌单后再刷新一次
    } else if (j.status === 'cancelled') {
      dlCancelPending.delete(j.id);
      toast('已取消下载');
      syncCatalog();
      setTimeout(syncCatalog, 800);
    } else if (j.status === 'error') {
      dlCancelPending.delete(j.id);
      toast(j.message || '下载任务出错');
      syncCatalog();
    }
  }
  const ids = new Set(jobs.map(j => j.id));
  for (const id of [...dlJobSeen.keys()]) if (!ids.has(id)) dlJobSeen.delete(id);
  for (const id of [...dlCancelPending]) if (!ids.has(id)) dlCancelPending.delete(id);
  const activeJobs = jobs.filter(j => j.running && j.status === 'downloading').length;
  dlUpdateTopBadge(activeJobs, sRunning);
  dlRenderJobs();
  dlUpdateSelected();
  return sRunning || activeJobs > 0;
}

function dlStartPoll() {
  clearInterval(dlPollTimer);
  const tick = () => {
    api('/api/dl/status').then(st => {
      if (!dlApplyStatus(st)) dlStopPoll();
    }).catch(() => {});
  };
  tick();
  dlPollTimer = setInterval(tick, 700);
}

function dlDoSearch() {
  if (dlSearchBusy) return;
  const kw = $('dl-keyword').value.trim();
  if (!kw) { toast('请输入歌名或歌手'); $('dl-keyword').focus(); return; }
  dlSearchWatch = true;
  dlResults = []; dlSelected = new Set();
  $('dl-results').innerHTML = '<div class="dl-placeholder">正在搜索多个平台，请稍候…</div>';
  $('dl-result-head').hidden = true;
  dlUpdateSelected();
  dlSetSearchBusy(true);
  post('/api/dl/search', {keyword: kw}).then(res => {
    if (res.error) { toast(res.error); dlSetSearchBusy(false); dlHideProgress(); return; }
    dlStartPoll();
  }).catch(() => { toast('搜索请求失败'); dlSetSearchBusy(false); });
}

function dlDoDownload() {
  if (dlStarting || !dlSelected.size) return;
  const keys = [...dlSelected];
  dlStarting = true;
  dlUpdateSelected();
  const q = dlQualityKey;
  post('/api/dl/download', {keys: keys, sources: dlSourceSel.slice(), quality: q}).then(res => {
    dlStarting = false;
    if (res.error) { toast(res.error); dlUpdateSelected(); return; }
    dlSelected = new Set();
    dlRenderResults(dlResults);
    dlUpdateSelected();
    const qlabel = (dlQualityPresets[q] || {}).label || '';
    toast(`已开始下载 ${keys.length} 首` + (qlabel ? `（${qlabel}）` : '') + ' · 可继续搜索并下载其他歌曲');
    dlStartPoll();
  }).catch(() => { dlStarting = false; toast('下载请求失败'); dlUpdateSelected(); });
}

/* ---------- 取链音源选择（可多选，记住上次选择） ---------- */
const DL_SRC_KEY = 'dhh_dl_sources_v2';
const DL_QUALITY_KEY = 'dhh_dl_quality';
const ONLINE_QUALITY_KEY = 'dhh_online_quality';
let dlQualityPresets = {}, dlQualityKey = 'master', onlineQualityKey = 'flac';

function renderQualityPicker(data) {
  const sel = $('dl-quality');
  if (!sel) return;
  dlQualityPresets = (data && data.quality_presets) || {};
  const def = (data && data.default_quality) || 'master';
  let saved = '';
  try { saved = localStorage.getItem(DL_QUALITY_KEY) || ''; } catch (e) {}
  // 旧版本可能记住了已移除的 320k/128k，这里按当前可用档位回退
  dlQualityKey = dlQualityPresets[saved] ? saved
    : (dlQualityPresets[def] ? def : (dlQualityPresets['master'] ? 'master' : (Object.keys(dlQualityPresets)[0] || 'master')));
  let savedOnline = '';
  try { savedOnline = localStorage.getItem(ONLINE_QUALITY_KEY) || ''; } catch (e) {}
  // 在线试听默认 FLAC（母带体积大、取链慢；低码率档已移除）
  onlineQualityKey = dlQualityPresets[savedOnline] ? savedOnline
    : (dlQualityPresets['flac'] ? 'flac' : dlQualityKey);
  const opts = Object.keys(dlQualityPresets).map(k =>
    `<option value="${esc(k)}">${esc(dlQualityPresets[k].label)}</option>`).join('');
  const dlSel = $('dl-quality');
  if (dlSel) {
    dlSel.innerHTML = opts;
    dlSel.value = dlQualityKey;
    dlSel.onchange = () => {
      dlQualityKey = dlSel.value;
      try { localStorage.setItem(DL_QUALITY_KEY, dlQualityKey); } catch (e) {}
      toast('下载优先音质：' + (dlQualityPresets[dlQualityKey] || {}).label + '（仅影响之后新开始的任务）');
    };
  }
  const onSel = $('online-quality');
  if (onSel) {
    onSel.innerHTML = opts;
    onSel.value = onlineQualityKey;
    onSel.onchange = () => {
      onlineQualityKey = onSel.value;
      try { localStorage.setItem(ONLINE_QUALITY_KEY, onlineQualityKey); } catch (e) {}
      const cq = $('coll-quality'); if (cq) cq.value = onlineQualityKey;
      toast('在线试听音质：' + (dlQualityPresets[onlineQualityKey] || {}).label + '（点选歌曲时生效）');
    };
  }
  const cq = $('coll-quality');
  if (cq) {
    cq.innerHTML = opts;
    if ([...cq.options].some(o => o.value === onlineQualityKey)) cq.value = onlineQualityKey;
  }
}

function loadSources() {
  api('/api/dl/sources').then(d => {
    dlSources = (d && d.sources) || [];
    renderQualityPicker(d);
    let saved = [];
    try { saved = JSON.parse(localStorage.getItem(DL_SRC_KEY) || '[]') || []; } catch (e) {}
    const valid = saved.filter(f => dlSources.some(s => s.file === f));
    dlSourceSel = valid.length ? valid : ((d && d.default) || []).filter(f => dlSources.some(s => s.file === f));
    if (!dlSourceSel.length && dlSources.length) dlSourceSel = [dlSources[0].file];
    renderSourcePicker(d);
  }).catch(() => {
    $('dl-source-list').innerHTML = '<span class="dl-sources-empty">读取音源失败，请确认本地服务已启动</span>';
  });
}

function renderSourcePicker(data) {
  const box = $('dl-source-list');
  if (!box) return;
  if (!dlSources.length) {
    const err = data && data.error ? '（' + data.error + '）' : '';
    box.innerHTML = `<span class="dl-sources-empty">没有找到可用音源${esc(err)}，请检查「音源」文件夹</span>`;
    $('dl-sources-hint').textContent = '音源文件夹为空或 Node 运行时缺失，暂时无法下载歌曲';
    return;
  }
  box.innerHTML = dlSources.map(s => {
    const on = dlSourceSel.includes(s.file);
    return `<button class="dl-src-chip${on ? ' on' : ''}" data-src="${esc(s.file)}" title="${esc(s.file)} · 支持平台：${esc((s.platforms || []).join('、'))}"><span class="dl-src-dot"></span>${esc(s.label)}</button>`;
  }).join('');
  box.querySelectorAll('.dl-src-chip').forEach(btn => {
    btn.onclick = () => {
      const f = btn.dataset.src;
      if (dlSourceSel.includes(f)) {
        if (dlSourceSel.length <= 1) { toast('至少保留一个音源'); return; }
        dlSourceSel = dlSourceSel.filter(x => x !== f);
      } else {
        dlSourceSel.push(f);
      }
      try { localStorage.setItem(DL_SRC_KEY, JSON.stringify(dlSourceSel)); } catch (e) {}
      renderSourcePicker();
    };
  });
  const hint = $('dl-sources-hint');
  if (hint) {
    const q = (dlQualityPresets[dlQualityKey] || {}).label || '母带优先';
    hint.textContent = `已选 ${dlSourceSel.length} 个音源 · 优先音质「${q}」；按勾选顺序依次尝试取链（已移除 320k/128k 低码率档，避免串歌或取不到）。下载与搜索互不阻塞，可边下边搜、同时开多个任务（不影响已在下载的任务）`;
  }
}

/* ---------- 导入本地歌曲：音频进音乐库，.lrc 进 音乐库\歌词 ---------- */
const IMPORT_AUDIO_EXTS = ['flac', 'mp3', 'ogg', 'opus', 'wav', 'm4a', 'ape', 'aac'];

function importPanelShow(msg, pct) {
  const p = $('import-panel');
  if (!p) return;
  clearTimeout(importPanelHide._t);
  p.hidden = false;
  $('import-panel-msg').textContent = msg;
  $('import-panel-pct').textContent = pct != null ? Math.round(pct) + '%' : '';
  $('import-panel-fill').style.width = (pct != null ? Math.max(0, Math.min(100, pct)) : 0) + '%';
}
function importPanelHide(delay) {
  clearTimeout(importPanelHide._t);
  importPanelHide._t = setTimeout(() => { const p = $('import-panel'); if (p) p.hidden = true; }, delay || 0);
}

function importFiles(fileList) {
  if (importBusy) { toast('正在导入中，请稍候…'); return; }
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const todo = [];
  let ignored = 0;
  for (const f of files) {
    const nm = f.name || '';
    const ext = nm.includes('.') ? nm.split('.').pop().toLowerCase() : '';
    if (IMPORT_AUDIO_EXTS.includes(ext) || ext === 'lrc') todo.push(f);
    else ignored++;
  }
  if (!todo.length) {
    toast('没有可导入的歌曲文件（支持 FLAC / MP3 / OGG / OPUS / WAV / M4A / APE / AAC 以及 .lrc 歌词）');
    return;
  }
  importBusy = true;
  let okSongs = 0, okLyrics = 0, skipN = 0, failN = 0;
  const total = todo.length;
  (async () => {
    try {
      for (let i = 0; i < total; i++) {
        const f = todo[i];
        const isLrc = /\.lrc$/i.test(f.name);
        const label = `正在导入 ${i + 1}/${total} · ${f.name}${isLrc ? '（歌词）' : ''}`;
        importPanelShow(label, 0);
        try {
          const r = await uploadImportFile(f, pct => importPanelShow(label, pct));
          if (r && r.ok) {
            if (r.skipped) skipN++;
            else if (r.kind === 'lyric' || isLrc) okLyrics++;
            else okSongs++;
          } else { failN++; console.warn('导入失败：', f.name, r && r.error); }
        } catch (e) {
          failN++; console.warn('导入失败：', f.name, e);
        }
      }
      importPanelShow('正在更新歌单…', 100);
      try {
        await post('/api/rescan', {});
        await syncCatalog();
      } catch (e) {}
      const parts = [];
      if (okSongs) parts.push(`新增 ${okSongs} 首歌曲`);
      if (okLyrics) parts.push(`新增 ${okLyrics} 个歌词`);
      if (!parts.length) parts.push('没有新增文件');
      if (skipN) parts.push(`已存在跳过 ${skipN}`);
      if (failN) parts.push(`失败 ${failN}`);
      if (ignored) parts.push(`忽略不支持的文件 ${ignored} 个`);
      toast('导入完成：' + parts.join(' · '));
    } finally {
      importBusy = false;
      importPanelHide(1200);
    }
  })();
}

function uploadImportFile(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/import?name=' + encodeURIComponent(file.name));
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress(e.loaded / e.total * 100); };
    xhr.onload = () => {
      try { resolve(JSON.parse(xhr.responseText || '{}')); }
      catch (e) { reject(new Error('响应解析失败')); }
    };
    xhr.onerror = () => reject(new Error('网络错误'));
    xhr.send(file);
  });
}

function bindDownload() {
  $('btn-dl').onclick = openDlModal;
  $('dl-close').onclick = closeDlModal;
  $('dl-cancel').onclick = closeDlModal;
  $('dl-modal').onclick = e => { if (e.target === $('dl-modal')) closeDlModal(); };
  $('dl-search-btn').onclick = dlDoSearch;
  $('dl-keyword').addEventListener('keydown', e => { if (e.key === 'Enter') dlDoSearch(); });
  $('dl-check-all').onchange = e => {
    if (e.target.checked) dlSelected = new Set(dlResults.map(r => r.key));
    else dlSelected = new Set();
    dlRenderResults(dlResults);
    dlUpdateSelected();
  };
  $('dl-download-btn').onclick = dlDoDownload;
  // 从其它标签/窗口切回来时，同步服务端状态并恢复轮询，防止按钮卡在 busy
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { dlSync(true); syncCatalog(); }
  });
  window.addEventListener('focus', () => { dlSync(true); syncCatalog(); });
  // 页面刚打开时也同步一次：如果之前有任务仍在后台下载，顶部按钮能看到数量并继续轮询进度
  dlSync(true);
}

/* ---------- 歌单签名同步：歌单增删后按文件名重新对齐 id，避免序号偏移播错歌 ---------- */
function syncCatalog() {
  if (syncingCatalog) return Promise.resolve();
  syncingCatalog = true;
  return api('/api/tracks').then(d => {
    const sig = d.sig || '';
    const newAll = d.tracks || [];
    applyFolder(d.folder);
    // 首次拿到签名，或签名未变，只记录不打断
    if (catalogSig && sig === catalogSig) { catalogSig = sig; return; }
    if (catalogSig) {
      // 用文件名做锚点，把旧 id 映射到新 id；已移出歌单/删除的曲目返回 null（丢弃，避免错位到别的歌）
      const oldById = new Map(all.map(t => [t.id, t.file]));
      const newByFile = new Map(newAll.map(t => [t.file, t.id]));
      const remap = id => {
        const f = oldById.get(id);
        if (f === undefined) return id;
        return newByFile.has(f) ? newByFile.get(f) : null;
      };
      currentId = currentId !== null ? remap(currentId) : null;
      queue = queue.map(remap).filter(x => x !== null);
      insertedQueue = insertedQueue.map(x => {
        if (x.type !== 'local') return x;
        const nid = remap(x.id);
        return nid === null ? null : {type: 'local', id: nid};
      }).filter(Boolean);
      // 播放中若当前曲目还在，不重载 audio（其 src 已按文件名定位），只更新高亮/信息
      liked = new Set([...liked].map(remap).filter(x => x !== null));
      recent = recent.map(remap).filter(x => x !== null);
      if (selectMode) selected = new Set([...selected].map(remap).filter(x => x !== null));
      saveLocal();
      $('nav-count-liked').textContent = liked.size;
      $('nav-count-recent').textContent = recent.length;
    }
    catalogSig = sig;
    all = newAll;
    $('nav-count-all').textContent = all.length;
    renderArtists();
    renderList();
    // 播放中不重置当前曲目的进度/歌词，只同步列表与高亮
    // （在线播放/合集试听中 currentId 可能为 null 或指向别的本地曲目，不能覆盖播放头信息）
    if (currentId === null && all.length && !audioOnline) {
      currentId = all[0].id;
      rebuildQueue(all[0].id);
      showTrack(all[0]);
    } else if (!all.length && !audioOnline) {
      currentId = null; queue = []; qPos = 0;
      renderEmptyStage();
      syncPlayUI();
    }
    highlightRow();
    updateNextHint();
    updateQueuedRows();
    // 歌单变化后刷新合集（当前正打开合集则同步重新加载明细）
    if (view === 'collection' && currentCollection) openCollection(currentCollection.id, true);
    else loadCollections();
    pollCovers();
  }).catch(() => {}).finally(() => { syncingCatalog = false; });
}

function applyFolder(folder) {
  if (!folder) return;
  folderLabel = folder;
  const el = $('folder-path');
  if (el) { el.textContent = folder; el.title = folder; }
  const sub = $('dl-modal-sub');
  if (sub) sub.textContent = `多平台检索 · 音质可选 · 可边下边搜 · 歌曲存 ${folder}，歌词存 ${folder}\\歌词`;
}

function renderEmptyStage() {
  $('now-title').textContent = '还没有歌曲';
  $('now-artist').textContent = '导入本地歌曲，或点右上角「搜歌下载」在线获取';
  $('now-tags').innerHTML = '';
  $('cover-img').classList.remove('show');
  const fb = $('cover-fallback');
  fb.style.display = 'grid'; fb.textContent = '♫'; fb.style.background = fallbackStyle('empty-library');
  applyFallbackColor('empty-library');
}

/* ---------- 歌单歌曲：移出歌单（只隐藏不删文件）/ 从已移出清单恢复 / 删除本地歌曲文件 ---------- */
function trackPathLabel(t) {
  return (t && (t.path || t.file)) || '';
}

/* 当前本地曲目被移出/删除前先停掉并释放音频文件句柄，避免 Windows 上文件被占用导致删不掉 */
function detachCurrentTrack() {
  reloadToken++;
  clearReloadWatchdog();
  try { audio.pause(); } catch (e) {}
  audioOnline = false; audioOnlineInserted = false; audioCollection = false;
  collPlayingCid = ''; collPlayingIdx = -1; collLoading = false; collFailed = false;
  currentId = null; audioTrackId = null; playing = false;
  lastPos = 0; lastDuration = 0;
  try { audio.removeAttribute('src'); audio.load(); } catch (e) {}
  syncPlayUI();
}

/* 通用确认弹窗：返回 Promise<boolean> */
let confirmResolve = null;
function openConfirmDialog(opt) {
  opt = opt || {};
  return new Promise(resolve => {
    if (confirmResolve) { const prev = confirmResolve; confirmResolve = null; prev(false); }
    confirmResolve = resolve;
    $('confirm-title').textContent = opt.title || '请确认';
    $('confirm-sub').textContent = opt.sub || '';
    $('confirm-body').innerHTML = opt.html || '';
    $('confirm-msg').textContent = '';
    const ok = $('confirm-ok');
    ok.textContent = opt.okText || '确定';
    ok.className = 'set-btn ' + (opt.okClass || 'danger');
    ok.disabled = false;
    $('confirm-modal').hidden = false;
    setTimeout(() => { try { ok.focus(); } catch (e) {} }, 40);
  });
}
function closeConfirmDialog(result) {
  $('confirm-modal').hidden = true;
  const r = confirmResolve;
  confirmResolve = null;
  if (r) r(!!result);
}

/* 移出歌单：只记入隐藏清单（文件仍在原位置），可在 设置 → 已移出歌单 恢复 */
async function hideTrack(t) {
  if (!t) return;
  let r;
  try {
    r = await post('/api/playlist/remove', {id: t.id, file: t.file, path: t.path || ''});
  } catch (e) {
    toast('无法连接本地服务，请确认播放器已启动');
    return;
  }
  if (!r || r.error) { toast((r && r.error) || '移出失败，请重试', 3000); return; }
  if (!audioOnline && currentId === t.id) detachCurrentTrack();
  await syncCatalog();
  toast(`已移出歌单：${r.title || t.title || ''}（文件保留在原位置，可在 设置 → 已移出歌单 恢复）`, 3600);
  if (!$('settings-modal').hidden) { refreshHiddenInfo(); refreshStorage(); }
}

function buildDeleteConfirmHtml(t) {
  const metaLine = [t.artist, t.album].filter(Boolean).join(' · ') || t.name || '';
  return `
    <div class="confirm-song">
      <div class="confirm-song-title">${esc(t.title || t.name || '未命名歌曲')}</div>
      <div class="confirm-song-meta">${esc(metaLine)}</div>
    </div>
    <div class="confirm-path" title="歌曲文件位置">${esc(trackPathLabel(t))}</div>
    <div class="confirm-warn">将从读取的文件夹中永久删除这个音频文件（不进回收站），并从歌单中移除；删除后无法恢复。</div>`;
}

/* 删除本地歌曲：先弹窗确认，确认后从读取的文件夹 / 音乐库中删除音频文件
   opts.collectionId：从自建合集里删除时，同时把该条目从合集移除 */
async function deleteLocalTrack(t, opts) {
  opts = opts || {};
  if (!t) return;
  const ok = await openConfirmDialog({
    title: '删除本地歌曲',
    sub: '这首歌在本地有文件，请确认是否删除',
    html: buildDeleteConfirmHtml(t),
    okText: '删除本地歌曲',
    okClass: 'danger',
  });
  if (!ok) return;
  const wasCur = !audioOnline && currentId === t.id;
  if (wasCur) {
    detachCurrentTrack();
    await new Promise(r => setTimeout(r, 160));   // 等浏览器释放音频文件句柄
  }
  let r;
  try {
    r = await post('/api/tracks/delete', {
      id: t.id, file: t.file, path: t.path || '',
      collection_id: opts.collectionId || '',
    });
  } catch (e) {
    toast('无法连接本地服务，请确认播放器已启动');
    return;
  }
  if (!r || r.error) {
    toast((r && r.error) || '删除失败，请重试', 3600);
    if (wasCur) await syncCatalog();
    return;
  }
  toast(`已删除本地歌曲：${r.title || t.title || ''}（已从读取的文件夹中移除）`, 3400);
  await syncCatalog();
  if (!$('settings-modal').hidden) { refreshStorage(); refreshHiddenInfo(); }
}

/* 设置 → 已移出歌单的歌曲：列表 + 恢复 */
function refreshHiddenInfo() {
  return api('/api/playlist/hidden').then(d => {
    renderHiddenList((d && d.items) || []);
  }).catch(() => {});
}
function renderHiddenList(items) {
  const box = $('hidden-list');
  if (!box) return;
  const cnt = $('hidden-count');
  if (cnt) cnt.textContent = items.length ? `${items.length} 首` : '暂无';
  const act = $('hidden-actions');
  if (act) act.hidden = !items.length;
  if (!items.length) {
    box.innerHTML = '<div class="storage-refs-empty">还没有被移出歌单的歌曲。在歌单里点歌曲右侧的「移出」即可把歌移到这里（不会删除文件）。</div>';
    return;
  }
  box.innerHTML = items.map(it => `
    <div class="storage-ref-row">
      <span class="storage-ref-ico">♪</span>
      <span class="storage-ref-main">
        <span class="storage-ref-path" title="${esc(it.title || it.name || '')}">${esc(it.title || it.name || '未命名歌曲')}${it.artist ? ` <span class="hidden-artist">— ${esc(it.artist)}</span>` : ''}</span>
        <span class="storage-ref-sub" title="${esc(it.path || '')}">${esc(it.path || it.file || '')}</span>
      </span>
      <button class="storage-ref-restore" data-key="${esc(it.key)}" title="恢复到歌单（不移动文件）">恢复</button>
    </div>`).join('');
  box.querySelectorAll('.storage-ref-restore').forEach(btn => {
    btn.onclick = () => {
      btn.disabled = true;
      post('/api/playlist/restore', {key: btn.dataset.key}).then(res => {
        if (!res || res.error) { btn.disabled = false; toast((res && res.error) || '恢复失败，请重试'); return; }
        return syncCatalog().then(() => {
          refreshHiddenInfo();
          if (!$('settings-modal').hidden) refreshStorage();
          toast('已恢复到歌单：' + (res.restored || 1) + ' 首');
        });
      }).catch(() => { btn.disabled = false; toast('操作失败，请重试'); });
    };
  });
}
async function restoreAllHidden() {
  try {
    const r = await post('/api/playlist/restore', {all: true});
    if (!r || r.error) { toast((r && r.error) || '恢复失败，请重试'); return; }
    await syncCatalog();
    refreshHiddenInfo();
    if (!$('settings-modal').hidden) refreshStorage();
    toast(r.restored ? `已恢复 ${r.restored} 首歌曲到歌单` : '没有需要恢复的歌曲');
  } catch (e) { toast('操作失败，请重试'); }
}

/* ---------- 设置：界面外观（配色/字体/字号）、桌面歌词、专辑封面一键抓取、文件保存路径、一键删除 ---------- */
const DEFAULT_UI = { preset: 'violet', bg: '#0b0e17', bg2: '#111626', accent: '#8b6cff', accent2: '#ff6e9c', text: '#eef1f8', font_scale: 1 };
const UI_PRESETS = {
  violet: { label: '紫夜', bg: '#0b0e17', bg2: '#111626', accent: '#8b6cff', accent2: '#ff6e9c' },
  ocean:  { label: '星蓝', bg: '#07121d', bg2: '#0e1d2c', accent: '#3b9eff', accent2: '#33d6c4' },
  forest: { label: '森绿', bg: '#08140f', bg2: '#0f2118', accent: '#37c97a', accent2: '#f0c24b' },
  sakura: { label: '绯樱', bg: '#150b12', bg2: '#21111c', accent: '#ff6e9c', accent2: '#ffb36b' },
  amber:  { label: '琥珀', bg: '#130e08', bg2: '#1f1710', accent: '#f0a23b', accent2: '#ff6b57' },
};
const DEFAULT_SUB = { played_color: '#ffffff', next_color: '#e8ecfa', scale: 1, locked: false };
const SUB_PRESETS = [
  { id: 'classic', label: '经典白', played_color: '#ffffff', next_color: '#e8ecfa' },
  { id: 'amber',   label: '暖金',   played_color: '#ffe6a8', next_color: '#c9b48a' },
  { id: 'sakura',  label: '樱粉',   played_color: '#ffd0e4', next_color: '#d9a8c2' },
  { id: 'ocean',   label: '星蓝',   played_color: '#bfe4ff', next_color: '#9ab8d4' },
  { id: 'forest',  label: '森绿',   played_color: '#b9f5cf', next_color: '#96c9ab' },
  { id: 'neon',    label: '荧光',   played_color: '#7dffb3', next_color: '#5cb8a0' },
];
let uiSettings = Object.assign({}, DEFAULT_UI);
let subSettings = Object.assign({}, DEFAULT_SUB);
let settingsInfo = null;     // 服务端 /api/settings 返回（含 defaults）
let storageInfo = null;

function hexRgb(hex) {
  const h = String(hex || '').replace('#', '');
  const v = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  if (!/^[0-9a-fA-F]{6}$/.test(v)) return { r: 139, g: 108, b: 255 };
  return { r: parseInt(v.slice(0, 2), 16), g: parseInt(v.slice(2, 4), 16), b: parseInt(v.slice(4, 6), 16) };
}
function rgbHex(r, g, b) {
  const t = n => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return '#' + t(r) + t(g) + t(b);
}
/* 颜色混合：a 占 (1-t)，b 占 t */
function mixHex(a, b, t) {
  const A = hexRgb(a), B = hexRgb(b);
  return rgbHex(A.r * (1 - t) + B.r * t, A.g * (1 - t) + B.g * t, A.b * (1 - t) + B.b * t);
}
/* 把界面设置写成 CSS 变量（界面颜色 / 字体颜色 / 字号），并缓存到 localStorage 便于下次秒生效 */
function applyUiSettings(ui, remember) {
  ui = Object.assign({}, DEFAULT_UI, ui || {});
  uiSettings = ui;
  const root = document.documentElement.style;
  const a = hexRgb(ui.accent), a2 = hexRgb(ui.accent2), bg = hexRgb(ui.bg);
  root.setProperty('--bg', ui.bg);
  root.setProperty('--bg2', ui.bg2);
  root.setProperty('--text', ui.text);
  root.setProperty('--accent', ui.accent);
  root.setProperty('--accent2', ui.accent2);
  root.setProperty('--accent-rgb', `${a.r},${a.g},${a.b}`);
  root.setProperty('--accent2-rgb', `${a2.r},${a2.g},${a2.b}`);
  root.setProperty('--accent-soft', `rgba(${a.r},${a.g},${a.b},.18)`);
  root.setProperty('--sub', mixHex(ui.text, ui.bg, 0.36));
  root.setProperty('--muted', mixHex(ui.text, ui.bg, 0.62));
  root.setProperty('--sidebar-bg', `rgba(${Math.round(bg.r * 0.78)},${Math.round(bg.g * 0.78)},${Math.round(bg.b * 0.78)},.72)`);
  root.setProperty('--sidebar-solid', `rgb(${Math.round(bg.r * 0.78)},${Math.round(bg.g * 0.78)},${Math.round(bg.b * 0.78)})`);
  root.setProperty('--backdrop', `rgba(${Math.round(bg.r * 0.45)},${Math.round(bg.g * 0.45)},${Math.round(bg.b * 0.45)},.72)`);
  root.setProperty('--fs', String(ui.font_scale || 1));
  if (remember !== false) {
    try { localStorage.setItem('dhh_ui', JSON.stringify(ui)); } catch (e) {}
  }
}
/* 页面加载时先用上次缓存的界面设置，避免等待服务端返回时闪一下默认配色 */
(function initCachedUi() {
  try {
    const cached = JSON.parse(localStorage.getItem('dhh_ui') || 'null');
    if (cached && typeof cached === 'object') applyUiSettings(cached, false);
  } catch (e) {}
})();

let uiSaveTimer = 0, subSaveTimer = 0;
function saveUiSettings() {
  clearTimeout(uiSaveTimer);
  uiSaveTimer = setTimeout(() => {
    post('/api/settings', { ui: uiSettings }).catch(() => {});
  }, 200);
}
function saveSubSettings() {
  clearTimeout(subSaveTimer);
  subSaveTimer = setTimeout(() => {
    post('/api/settings', { subtitle: subSettings }).catch(() => {});
  }, 150);
}
function loadSettings() {
  return api('/api/settings').then(d => {
    if (!d || d.error) return;
    settingsInfo = d;
    uiSettings = Object.assign({}, DEFAULT_UI, d.ui || {});
    subSettings = Object.assign({}, DEFAULT_SUB, d.subtitle || {});
    applyUiSettings(uiSettings);
    renderSettingsControls();
  }).catch(() => {});
}

function renderPresetChips() {
  const box = $('set-presets');
  if (!box) return;
  if (!box.children.length) {
    box.innerHTML = Object.keys(UI_PRESETS).map(k => {
      const p = UI_PRESETS[k];
      return `<button class="set-preset" data-preset="${k}" title="${p.label}配色"><span class="set-dot" style="background:linear-gradient(135deg,${p.accent},${p.accent2})"></span>${p.label}</button>`;
    }).join('');
    box.querySelectorAll('.set-preset').forEach(btn => {
      btn.onclick = () => {
        const p = UI_PRESETS[btn.dataset.preset];
        if (!p) return;
        applyUiSettings(Object.assign({}, uiSettings, {
          preset: btn.dataset.preset, bg: p.bg, bg2: p.bg2, accent: p.accent, accent2: p.accent2,
        }));
        renderSettingsControls();
        saveUiSettings();
      };
    });
  }
}

/* 桌面歌词配色预设 chips（一键设定已播放 / 未播放颜色，实时同步字幕窗） */
function renderSubPresetChips() {
  const box = $('set-sub-presets');
  if (!box) return;
  if (!box.children.length) {
    box.innerHTML = SUB_PRESETS.map(p =>
      `<button class="set-preset" data-subpreset="${p.id}" title="${p.label}配色"><span class="set-dot" style="background:linear-gradient(135deg,${p.played_color},${p.next_color})"></span>${p.label}</button>`
    ).join('');
    box.querySelectorAll('.set-preset').forEach(btn => {
      btn.onclick = () => {
        const p = SUB_PRESETS.find(x => x.id === btn.dataset.subpreset);
        if (!p) return;
        subSettings.played_color = p.played_color;
        subSettings.next_color = p.next_color;
        renderSettingsControls();
        saveSubSettings();
        toast('已应用「' + p.label + '」桌面歌词配色');
      };
    });
  }
  const sub = subSettings;
  box.querySelectorAll('.set-preset').forEach(b => {
    const p = SUB_PRESETS.find(x => x.id === b.dataset.subpreset);
    b.classList.toggle('active', !!(p && p.played_color.toLowerCase() === String(sub.played_color).toLowerCase()
      && p.next_color.toLowerCase() === String(sub.next_color).toLowerCase()));
  });
}

/* 把当前 uiSettings / subSettings 回填到设置弹窗里的各个控件 */
function renderSettingsControls() {
  if (!$('settings-modal')) return;
  renderPresetChips();
  renderSubPresetChips();
  const ui = uiSettings, sub = subSettings;
  document.querySelectorAll('#set-presets .set-preset').forEach(b => b.classList.toggle('active', b.dataset.preset === ui.preset));
  const set = (id, v) => { const el = $(id); if (el && document.activeElement !== el) el.value = v; };
  set('set-bg', ui.bg); set('set-accent', ui.accent); set('set-text', ui.text);
  $('set-bg-hex').textContent = ui.bg; $('set-accent-hex').textContent = ui.accent; $('set-text-hex').textContent = ui.text;
  const fsPct = Math.round((ui.font_scale || 1) * 100);
  set('set-fs', fsPct);
  $('set-fs-val').textContent = fsPct + '%';
  set('set-sub-played', sub.played_color); set('set-sub-next', sub.next_color);
  $('set-sub-played-hex').textContent = sub.played_color;
  $('set-sub-next-hex').textContent = sub.next_color;
  const spPct = Math.round((sub.scale || 1) * 100);
  set('set-sub-scale', spPct);
  $('set-sub-scale-val').textContent = spPct + '%';
  $('set-sub-lock').checked = !!sub.locked;
}

function openSettingsModal() {
  $('settings-modal').hidden = false;
  $('settings-msg').textContent = '';
  renderSettingsControls();
  refreshStorage();
  refreshHiddenInfo();
  loadSettings();
  refreshCoverInfo();
}
function closeSettingsModal() { $('settings-modal').hidden = true; }

/* ---------- 文件保存路径（缓存/下载目录 + 原地读取的引用目录，不复制歌曲） ---------- */
function refreshStorage() {
  return api('/api/storage').then(d => {
    if (d && d.error) { toast(d.error); return; }
    storageInfo = d;
    renderStorage();
  }).catch(() => { $('settings-msg').textContent = '无法读取存储设置'; });
}

function renderStorage() {
  const d = storageInfo;
  if (!d) return;
  const libPath = $('storage-lib-path');
  libPath.textContent = d.music_folder || '';
  libPath.title = d.music_folder || '';
  $('storage-lib-count').textContent = `${d.lib_count || 0} 首`;
  const refs = d.extra_paths || [];
  const box = $('storage-refs');
  $('storage-ref-count').textContent = refs.length ? `${refs.length} 个位置 · ${d.ref_count || 0} 首` : '还没有';
  if (!refs.length) {
    box.innerHTML = '<div class="storage-refs-empty">还没有读取任何文件夹或歌曲。点下方按钮选择后，歌曲会从原位置直接读取，不复制、不占额外空间。</div>';
    return;
  }
  // 单曲按所在文件夹分组显示，避免一长串单曲行
  const rows = [];
  const groups = new Map();
  refs.forEach(r => {
    if (r.type === 'file') {
      const dir = r.path.replace(/[\\/][^\\/]*$/, '') || r.path;
      if (!groups.has(dir)) groups.set(dir, []);
      groups.get(dir).push(r);
    } else {
      rows.push({ type: 'dir', path: r.path, exists: r.exists, files: [r.path], sub: '文件夹（含子文件夹）' });
    }
  });
  groups.forEach((arr, dir) => {
    rows.push({ type: 'group', path: dir, exists: arr.some(x => x.exists),
      files: arr.map(x => x.path), sub: `读取的单曲 ${arr.length} 首` });
  });
  box.innerHTML = rows.map(r => `
    <div class="storage-ref-row">
      <span class="storage-ref-ico">${r.type === 'dir' ? '📁' : '♫'}</span>
      <span class="storage-ref-main">
        <span class="storage-ref-path" title="${esc(r.path)}">${esc(r.path)}</span>
        <span class="storage-ref-sub">${r.sub}${r.exists ? '' : '<span class="storage-missing">位置不存在，暂时读不到</span>'}</span>
      </span>
      <button class="storage-ref-remove" data-paths="${esc(JSON.stringify(r.files))}" title="不再读取这个位置（不会删除原文件）">移除</button>
    </div>`).join('');
  box.querySelectorAll('.storage-ref-remove').forEach(btn => {
    btn.onclick = () => {
      let paths = [];
      try { paths = JSON.parse(btn.dataset.paths || '[]'); } catch (e) {}
      if (!paths.length) return;
      btn.disabled = true;
      post('/api/library/refs/remove', { paths }).then(res => {
        if (res.error) { btn.disabled = false; toast(res.error); return; }
        return syncCatalog().then(() => refreshStorage()).then(() => {
          $('settings-msg').textContent = `已移除读取位置 · 当前共 ${res.count} 首`;
        });
      }).catch(() => { btn.disabled = false; toast('操作失败，请重试'); });
    };
  });
}

/* 读取歌曲/文件夹：调用服务端原生选择窗口，选中后只登记路径，歌曲留在原位置 */
async function pickAndReference(kind) {
  toast(kind === 'folder' ? '请在弹出的窗口中选择歌曲文件夹…' : '请在弹出的窗口中选择歌曲…');
  let r;
  try {
    r = await post('/api/library/pick', { kind });
  } catch (e) {
    toast('无法连接本地服务');
    return;
  }
  if (r.error) { toast(r.error); return; }
  if (r.cancelled || !(r.paths || []).length) return;
  await addRefPaths(r.paths);
}

async function addRefPaths(paths) {
  let r;
  try {
    r = await post('/api/library/refs', { paths });
  } catch (e) {
    toast('无法连接本地服务');
    return null;
  }
  if (r.error) { toast(r.error); return null; }
  await syncCatalog();
  const extra = r.skipped ? `（${r.skipped} 个已跳过）` : '';
  toast(`已读取 ${r.added} 个位置 · 当前歌单 ${r.count} 首${extra}`);
  if (r.warning) toast(r.warning);
  if (!$('settings-modal').hidden) refreshStorage();
  return r;
}

/* ---------- 专辑封面：一键抓取缺失封面（统计抓到 / 没找到，自动保存，下次启动直接读取） ---------- */
let coverTaskTimer = 0, coverTaskShown = false;

function renderCoverTask(st) {
  const t = (st && st.task) || {};
  const btn = $('cover-fetch-btn');
  if (!btn) return;
  const running = !!t.running;
  btn.disabled = running;
  btn.textContent = running ? '正在抓取封面…' : '◇ 一键抓取缺失封面';
  if (st && typeof st.missing === 'number') {
    $('cover-missing').textContent = st.missing > 0
      ? `歌单共 ${st.total || 0} 首，其中 ${st.missing} 首还没有封面`
      : `歌单共 ${st.total || 0} 首，全部都有封面`;
  }
  const box = $('cover-progress'), bar = $('cover-progress-fill'), txt = $('cover-progress-text');
  if (running) {
    box.hidden = false;
    const pct = t.total ? Math.round((t.done / t.total) * 100) : 0;
    bar.style.width = pct + '%';
    const notFound = (t.miss || 0) + (t.failed || 0);
    txt.textContent = `正在抓取第 ${Math.min((t.done || 0) + 1, t.total || 0)}/${t.total || 0} 首${t.current ? '：' + t.current : ''} · 已抓到 ${t.ok || 0} 首 · 没找到 ${notFound} 首`;
  } else if (coverTaskShown && t.finished) {
    box.hidden = false;
    bar.style.width = '100%';
  } else {
    box.hidden = true;
  }
}

function applyCoverTaskResult(st) {
  const t = (st && st.task) || {};
  const res = $('cover-result');
  if (!res || !t.finished) return;
  const total = t.total || 0, ok = t.ok || 0, miss = t.miss || 0, failed = t.failed || 0;
  const notFound = miss + failed;
  let msg = `抓取完成：本次共 <b>${total}</b> 首缺封面，<span class="cover-stat-ok">成功抓到 ${ok} 首</span>，<span class="cover-stat-miss">没找到 ${notFound} 首</span>。`;
  if (failed) msg += ` <span class="cover-stat-err">（其中 ${failed} 首因网络异常未完成，下次启动会自动重试）</span>`;
  msg += `<br>抓到的封面已自动保存，下次启动直接读取；没找到的歌曲按无封面（渐变占位）显示。`;
  if (t.message && String(t.message).startsWith('error:')) msg += `<br><span class="cover-stat-err">${esc(String(t.message))}</span>`;
  res.innerHTML = msg;
  res.hidden = false;
  $('cover-progress').hidden = true;
}

function refreshCoverInfo() {
  return api('/api/covers/status').then(st => {
    if (!st || st.error) return;
    const t = st.task || {};
    if (t.running) { coverTaskShown = true; startCoverTaskPoll(); }
    renderCoverTask(st);
    if (coverTaskShown && !t.running && t.finished) applyCoverTaskResult(st);
  }).catch(() => {});
}

function startCoverTaskPoll() {
  if (coverTaskTimer) return;
  const tick = () => {
    coverTaskTimer = 0;
    api('/api/covers/status').then(st => {
      if (!st || st.error) { coverTaskTimer = setTimeout(tick, 1200); return; }
      applyCoverMap(st.covers || {});
      renderCoverTask(st);
      const t = st.task || {};
      if (t.running) {
        coverTaskTimer = setTimeout(tick, 650);
      } else {
        applyCoverTaskResult(st);
        const notFound = (t.miss || 0) + (t.failed || 0);
        toast(`封面抓取完成：抓到 ${t.ok || 0} 首，没找到 ${notFound} 首`);
        refreshCoverInfo();
      }
    }).catch(() => { coverTaskTimer = setTimeout(tick, 1200); });
  };
  coverTaskTimer = setTimeout(tick, 400);
}

async function startCoverFetchClick() {
  const res = $('cover-result');
  res.hidden = true;
  $('cover-progress').hidden = true;
  const btn = $('cover-fetch-btn');
  btn.disabled = true;
  btn.textContent = '正在准备…';
  let r;
  try {
    r = await post('/api/covers/fetch', {});
  } catch (e) {
    btn.disabled = false; btn.textContent = '◇ 一键抓取缺失封面';
    toast('无法连接本地服务');
    return;
  }
  btn.disabled = false;
  if (r.error) { btn.textContent = '◇ 一键抓取缺失封面'; toast(r.error); return; }
  if (!r.total) {
    res.innerHTML = '歌单里所有歌曲都已有封面，无需抓取。';
    res.hidden = false;
    renderCoverTask({ task: r, total: r.total || 0, missing: 0 });
    return;
  }
  coverTaskShown = true;
  renderCoverTask({ task: r, total: r.total, missing: r.total });
  toast(`开始抓取缺失封面（共 ${r.total} 首）…`);
  startCoverTaskPoll();
}

/* ---------- 一键删除：结束相关进程并删除全部相关文件 ---------- */
let uninstallInfo = null;

async function openUninstallModal() {
  const modal = $('uninstall-modal');
  $('uninstall-msg').textContent = '正在统计要删除的文件…';
  $('uninstall-list').innerHTML = '';
  $('uninstall-kept').innerHTML = '';
  $('uninstall-confirm').disabled = true;
  modal.hidden = false;
  let plan;
  try { plan = await api('/api/uninstall/plan'); }
  catch (e) { $('uninstall-msg').textContent = '无法连接本地服务'; return; }
  if (!plan || plan.error) { $('uninstall-msg').textContent = (plan && plan.error) || '无法获取删除清单'; return; }
  uninstallInfo = plan;
  $('uninstall-msg').textContent = '';
  const items = plan.items || [];
  $('uninstall-list').innerHTML = items.map(it => `
    <label class="uninstall-item${it.required ? ' disabled' : ''}">
      <input type="checkbox" data-id="${esc(it.id)}" checked ${it.required ? 'disabled' : ''}>
      <span class="uninstall-item-main">
        <span class="uninstall-item-label">${esc(it.label)}${it.required ? '（必删）' : ''}</span>
        <span class="uninstall-item-path">${esc(it.path)}</span>
      </span>
    </label>`).join('') || '<div class="uninstall-kept">没有可删除的文件。</div>';
  const kept = plan.kept || [];
  $('uninstall-kept').innerHTML = `<b>不会删除：</b>` + (kept.length
    ? kept.map(k => `<div>· ${esc(k.label)}：<span class="uninstall-kept-path">${esc(k.path)}</span></div>`).join('')
    : '你之后「读取」的原位置歌曲文件夹。');
  $('uninstall-confirm').disabled = !items.length;
}
function closeUninstallModal() { $('uninstall-modal').hidden = true; }

async function doUninstall() {
  if (!uninstallInfo) return;
  const ids = [];
  document.querySelectorAll('#uninstall-list input[type=checkbox]').forEach(cb => { if (cb.checked) ids.push(cb.dataset.id); });
  if (!ids.length) { $('uninstall-msg').textContent = '请至少保留一项要删除的内容'; return; }
  const btn = $('uninstall-confirm');
  btn.disabled = true;
  $('uninstall-msg').textContent = '正在结束进程并删除…';
  // 清理浏览器里保存的偏好（收藏 / 最近播放 / 界面设置 / 音源勾选等）
  try {
    Object.keys(localStorage).filter(k => k.indexOf('dhh_') === 0).forEach(k => localStorage.removeItem(k));
  } catch (e) {}
  $('uninstall-modal').hidden = true;
  $('settings-modal').hidden = true;
  const ov = $('uninstall-overlay');
  ov.hidden = false;
  $('uninstall-overlay-title').textContent = '正在一键删除…';
  $('uninstall-overlay-msg').textContent = '正在结束播放器服务、桌面歌词窗和下载任务，并删除程序与数据文件，请稍候…';
  let res = null;
  try { res = await post('/api/uninstall', { confirm: true, ids }); } catch (e) { /* 服务已退出 */ }
  if (res && res.error) {
    ov.hidden = true;
    toast(res.error);
    return;
  }
  $('uninstall-overlay-title').textContent = '已结束相关进程，正在清理文件…';
  $('uninstall-overlay-msg').textContent = '播放器服务已停止，正在删除程序与数据文件（约 2~10 秒），完成后可关闭此页面。';
  setTimeout(() => {
    $('uninstall-overlay-title').textContent = '一键删除完成';
    $('uninstall-overlay-msg').textContent = '程序与数据已全部删除，请关闭此页面（窗口会自动尝试关闭）。';
    try { window.close(); } catch (e) {}
  }, 3500);
}

function bindStorage() {
  const addFolder = $('storage-add-folder'), addFiles = $('storage-add-files'), pickLib = $('storage-pick-lib');
  if (addFolder) addFolder.onclick = () => pickAndReference('folder');
  if (addFiles) addFiles.onclick = () => pickAndReference('files');
  if (pickLib) pickLib.onclick = async () => {
    const msg = $('settings-msg');
    msg.textContent = '请在弹出的窗口中选择新的缓存/下载目录…';
    let r;
    try {
      r = await post('/api/library/pick', { kind: 'folder' });
    } catch (e) {
      msg.textContent = '无法连接本地服务';
      return;
    }
    if (r.error) { msg.textContent = r.error; toast(r.error); return; }
    if (r.cancelled || !(r.paths || []).length) { msg.textContent = '已取消'; return; }
    const target = r.paths[0];
    const move = $('storage-move').checked;
    const tip = move
      ? '会把现有的歌曲、歌词和图片一起迁移到新目录。'
      : '现有歌曲会保留在原目录，并自动作为读取位置继续显示在歌单里（不复制、不删除）。';
    if (!window.confirm(`把缓存/下载目录更改为：\n${target}\n\n${tip}\n确定继续吗？`)) {
      msg.textContent = '';
      return;
    }
    msg.textContent = move ? '正在迁移歌曲，请稍候（歌曲较多或跨盘时可能需要一些时间）…' : '正在切换目录…';
    const btn = $('storage-pick-lib');
    btn.disabled = true;
    try {
      const res = await post('/api/storage', { music_folder: target, move });
      if (res.error) { msg.textContent = res.error; toast(res.error); return; }
      await syncCatalog();
      await refreshStorage();
      msg.textContent = `缓存目录已更改为 ${res.folder}`
        + (res.moved ? ` · 已迁移 ${res.moved} 个文件` : '')
        + (res.kept_ref ? ' · 原目录已保留为读取位置' : '');
      toast('缓存目录已更新');
    } catch (e) {
      msg.textContent = '更改失败：无法连接本地服务';
    } finally {
      btn.disabled = false;
    }
  };
}

function bindSettings() {
  const modal = $('settings-modal');
  if (!modal) return;
  $('settings-close').onclick = closeSettingsModal;
  $('settings-done').onclick = closeSettingsModal;
  modal.addEventListener('click', e => { if (e.target === modal) closeSettingsModal(); });

  // 界面外观：背景 / 主题色 / 字体颜色 / 字号（改动即生效并保存）
  const onUiColor = (id, key) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('input', () => {
      const patch = { preset: 'custom' };
      patch[key] = el.value;
      if (key === 'bg') patch.bg2 = mixHex(el.value, '#ffffff', 0.06);
      applyUiSettings(Object.assign({}, uiSettings, patch));
      renderSettingsControls();
      saveUiSettings();
    });
  };
  onUiColor('set-bg', 'bg');
  onUiColor('set-accent', 'accent');
  onUiColor('set-text', 'text');
  $('set-fs').addEventListener('input', e => {
    applyUiSettings(Object.assign({}, uiSettings, { font_scale: Number(e.target.value) / 100 }));
    renderSettingsControls();
    saveUiSettings();
  });
  $('set-reset-ui').onclick = () => {
    const d = (settingsInfo && settingsInfo.defaults && settingsInfo.defaults.ui) || DEFAULT_UI;
    applyUiSettings(Object.assign({}, DEFAULT_UI, d));
    renderSettingsControls();
    saveUiSettings();
    toast('已恢复默认外观');
  };

  // 桌面歌词：已播放颜色 / 未播放颜色 / 大小 / 锁定位置
  const onSub = (id, key, isNum) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('input', () => {
      subSettings[key] = isNum ? Number(el.value) / 100 : el.value;
      renderSettingsControls();
      saveSubSettings();
    });
  };
  onSub('set-sub-played', 'played_color');
  onSub('set-sub-next', 'next_color');
  onSub('set-sub-scale', 'scale', true);
  $('set-sub-lock').addEventListener('change', e => {
    subSettings.locked = e.target.checked;
    saveSubSettings();
    toast(e.target.checked ? '已锁定桌面歌词位置（禁止拖动）' : '已解锁桌面歌词位置，可以用鼠标拖动');
  });
  $('set-sub-reset').addEventListener('click', () => {
    const d = (settingsInfo && settingsInfo.defaults && settingsInfo.defaults.subtitle) || DEFAULT_SUB;
    subSettings = Object.assign({}, DEFAULT_SUB, d);
    renderSettingsControls();
    saveSubSettings();
    toast('已恢复默认桌面歌词样式');
  });

  // 专辑封面一键抓取
  $('cover-fetch-btn').onclick = startCoverFetchClick;
  // 已移出歌单：全部恢复
  const hra = $('hidden-restore-all');
  if (hra) hra.onclick = restoreAllHidden;
  // 通用确认弹窗（删除本地歌曲）
  const cOk = $('confirm-ok'), cCancel = $('confirm-cancel'), cClose = $('confirm-close'), cModal = $('confirm-modal');
  if (cOk) cOk.onclick = () => closeConfirmDialog(true);
  if (cCancel) cCancel.onclick = () => closeConfirmDialog(false);
  if (cClose) cClose.onclick = () => closeConfirmDialog(false);
  if (cModal) cModal.addEventListener('click', e => { if (e.target === cModal) closeConfirmDialog(false); });
  // 一键删除
  $('uninstall-btn').onclick = openUninstallModal;
  $('uninstall-close').onclick = closeUninstallModal;
  $('uninstall-cancel').onclick = closeUninstallModal;
  $('uninstall-modal').addEventListener('click', e => { if (e.target === $('uninstall-modal')) closeUninstallModal(); });
  $('uninstall-confirm').onclick = doUninstall;

  bindStorage();
}

/* ---------- 专辑封面：初次使用后台联网抓取，前端轮询到新封面后原位刷新 ---------- */
let coverPollTimer = 0, coverPollNoticeShown = false;

/* 把服务端已缓存的专辑封面同步到曲目、列表缩略图与当前播放封面（不重绘整个列表，避免闪烁/滚动跳动） */
function applyCoverMap(map) {
  if (!map) return;
  const changed = [];
  all.forEach(t => {
    const c = map[t.file];
    if (!c || t.cover === c) return;
    // 内嵌封面优先级最高，不被网络封面覆盖；空封面 / 歌手图兜底 / 旧缓存才替换
    if (t.cover && !(t.cover.startsWith('/images/') || t.cover.startsWith('/covers/album_'))) return;
    t.cover = c;
    changed.push(t);
  });
  if (!changed.length) return;
  const byId = new Map(all.map(t => [t.id, t]));
  document.querySelectorAll('.track-row').forEach(row => {
    const t = byId.get(Number(row.dataset.id));
    const thumb = row.querySelector('.t-thumb');
    if (!t || !thumb || !t.cover || thumb.dataset.cover === t.cover) return;
    thumb.dataset.cover = t.cover;
    thumb.style.background = '';
    thumb.innerHTML = `<img src="${t.cover}" loading="lazy" alt="">`;
  });
  // 正在播放的本地曲目：封面到达后替换渐变占位 / 歌手图
  if (currentId !== null && !audioOnline) {
    const cur = byId.get(currentId);
    if (cur && cur.cover && changed.includes(cur)) setPlayerCover(cur.cover, cur.title);
  }
}

function pollCovers() {
  clearTimeout(coverPollTimer);
  coverPollTimer = 0;
  return api('/api/covers/status').then(st => {
    if (!st || st.error) return;
    applyCoverMap(st.covers || {});
    const pending = st.pending || 0;
    if (pending > 0) {
      if (!coverPollNoticeShown) {
        coverPollNoticeShown = true;
        toast(`正在后台获取专辑封面（剩 ${pending} 首）…`);
      }
      coverPollTimer = setTimeout(pollCovers, 2500);
    } else {
      coverPollNoticeShown = false;
    }
  }).catch(() => {});
}

/* ---------- 启动 ---------- */
bindSettings();
loadSettings();
bindLyricTools();
bindCollectionUI();
loadCollections();
syncSubtitleFromServer();
api('/api/tracks').then(d => {
  all = d.tracks || [];
  catalogSig = d.sig || '';
  applyFolder(d.folder);
  bind();
  updateModeUI();
  renderArtists();
  renderList();
  updateMainPanels();
  drawVisualizer();
  drawParticles();
  if (all.length) {
    currentId = all[0].id;
    rebuildQueue(all[0].id);
    showTrack(all[0]);
    $('now-source').textContent = '点击歌曲，网页内直接播放';
    renderList();
  } else {
    renderEmptyStage();
  }
  pollCovers();   // 首次使用：后台抓取缺封面歌曲的专辑封面，拿到后自动补上
}).catch(() => toast('无法加载歌单，请确认服务已启动'));

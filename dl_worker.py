# -*- coding: utf-8 -*-
"""搜索/下载 worker（洛雪音源取链版）

用法：
  dl_worker.py search <keyword>
  dl_worker.py download <keys_json>

流程：
  搜索：网易云在线接口拿歌曲列表 + 平台 ID（稳定、快）
  取链：调用 lx_sandbox.js 加载 D:\\大杂烩\\music\\音源 下的洛雪音源，
        优先「栖弦 → 椰子 → 其它」，按 master 最高音质档逐档回退取直链
  落盘：音频 -> D:\\大杂烩，歌词 -> D:\\大杂烩\\歌词

通过 dl_state.json 实时回报进度；搜索结果缓存到 _dlwork/last_search.json。
"""
import os
import re
import sys
import json
import time
import shutil
import threading
import subprocess
import urllib.request
import urllib.error
import urllib.parse
from concurrent.futures import ThreadPoolExecutor

BASE = os.path.dirname(os.path.abspath(__file__))
if BASE not in sys.path:
    sys.path.insert(0, BASE)
import config

MUSIC_FOLDER = config.MUSIC_FOLDER
LYRIC_FOLDER = config.LYRIC_FOLDER
WORK_DIR = os.path.join(BASE, '_dlwork')
STATE_PATH = os.path.join(BASE, 'dl_state.json')
CACHE_PATH = os.path.join(WORK_DIR, 'last_search.json')
NODE_PY = config.NODE_EXE
LX_SANDBOX = os.path.join(BASE, 'lx_sandbox.js')
os.makedirs(WORK_DIR, exist_ok=True)
os.makedirs(MUSIC_FOLDER, exist_ok=True)
os.makedirs(LYRIC_FOLDER, exist_ok=True)

# 音质档从高到低，取链逐档回退（只保留无损档；320k/128k 等低码率档已移除，避免串歌/取链失败）
QUALITY_LEVELS = ['master', 'hires', 'flac24bit', 'flac']
SEARCH_LIMIT = 30  # 每关键词搜索条数
H_NETEASE = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://music.163.com'}
H_QQ = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://y.qq.com/', 'Content-Type': 'application/json'}


def _atomic_write(path, obj):
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as fp:
        json.dump(obj, fp, ensure_ascii=False)
    os.replace(tmp, path)


def load_state():
    if os.path.exists(STATE_PATH):
        try:
            with open(STATE_PATH, 'r', encoding='utf-8') as fp:
                return json.load(fp)
        except Exception:
            pass
    return {'search': {}, 'download': {}}


def write_state(state):
    try:
        _atomic_write(STATE_PATH, state)
    except Exception:
        pass


def sanitize_name(name):
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', (name or '').strip())
    return name.strip(' .')[:120] or '未命名'


def unique_path(folder, filename):
    stem, ext = os.path.splitext(filename)
    p = os.path.join(folder, filename)
    i = 1
    while os.path.exists(p):
        p = os.path.join(folder, f'{stem} ({i}){ext}')
        i += 1
    return p


def is_relevant(keyword, item):
    """过滤明显不相关的兜底结果"""
    tokens = [t for t in re.split(r'[\s,，&/、\-+()（）]+', keyword) if len(t) >= 1]
    if not tokens:
        return True
    hay = (item.get('songname', '') + ' ' + item.get('singers', '') + ' ' + item.get('album', '')).lower()
    return any(t.lower() in hay for t in tokens)


def make_key(d):
    return '%s|%s|%s' % (d.get('songname', ''), d.get('singers', ''), d.get('album', ''))


def _tokens(keyword):
    return [t for t in re.split(r'[\s,，&/、\-+()（）]+', keyword or '') if t]


def relevance_score(keyword, item):
    """歌手命中权重略高于歌名，确保「歌名+歌手」排在 AI 翻唱/同名曲前面"""
    tokens = [t.lower() for t in _tokens(keyword)]
    if not tokens:
        return 0
    title = (item.get('songname') or '').lower()
    singers = (item.get('singers') or '').lower()
    album = (item.get('album') or '').lower()
    score = 0
    for t in tokens:
        if t in title:
            score += 3
        if t in singers:
            score += 4
        if t in album:
            score += 1
    return score


# ---------------- 搜索（多平台在线接口，带平台 ID） ----------------
def netease_search(keyword, limit=SEARCH_LIMIT):
    data = urllib.parse.urlencode({'s': keyword, 'type': 1, 'offset': 0, 'limit': limit}).encode()
    req = urllib.request.Request('https://music.163.com/api/search/get?', data=data, headers=H_NETEASE)
    resp = json.loads(urllib.request.urlopen(req, timeout=12).read().decode('utf-8', 'replace'))
    songs = (resp.get('result') or {}).get('songs') or []
    out = []
    for s in songs:
        artists = '/'.join(a.get('name', '') for a in (s.get('artists') or []))
        album = (s.get('album') or {}).get('name') or ''
        dur = s.get('duration') or 0
        out.append({
            'id': s.get('id'),                 # 网易云数字 id，取链时作 wy 源 hash
            'songname': s.get('name') or '未命名',
            'singers': artists or '未知歌手',
            'album': album,
            'duration': '%d:%02d' % (dur // 60000, (dur // 1000) % 60) if dur else '—',
            'source': '网易云',
        })
    return out


def qq_search(keyword, limit=SEARCH_LIMIT, tries=5):
    """QQ 音乐搜索：接口偶发 2001（限流）时重试；返回含 songmid 的结果"""
    url = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
    songs = []
    for attempt in range(tries):
        try:
            payload = {
                'comm': {'ct': '19', 'cv': '1859', 'uin': '0'},
                'req': {
                    'method': 'DoSearchForQQMusicDesktop',
                    'module': 'music.search.SearchCgiService',
                    'param': {'num_per_page': limit, 'page_num': 1, 'query': keyword, 'search_type': 0},
                },
            }
            req = urllib.request.Request(url, data=json.dumps(payload, ensure_ascii=False).encode('utf-8'), headers=H_QQ)
            d = json.loads(urllib.request.urlopen(req, timeout=12).read().decode('utf-8', 'replace'))
            body = ((d.get('req') or {}).get('data') or {}).get('body') or {}
            songs = (body.get('song') or {}).get('list') or []
        except Exception as e:
            print('[qq_search] attempt', attempt, 'error:', e, file=sys.stderr)
        if songs:
            break
        time.sleep(0.9)
    out = []
    for s in songs:
        mid = s.get('mid')
        if not mid:
            continue
        artist = '/'.join(x.get('name', '') for x in (s.get('singer') or []))
        interval = s.get('interval') or 0
        out.append({
            'songmid': mid,                    # QQ 音乐 songmid，取链时作 tx 源 ID
            'songname': s.get('title') or '未命名',
            'singers': artist or '未知歌手',
            'album': (s.get('album') or {}).get('name') or '',
            'duration': '%d:%02d' % (interval // 60, interval % 60) if interval else '—',
            'source': 'QQ音乐',
        })
    return out


def qq_smartbox_search(keyword):
    """QQ 音乐搜索联想接口（轻量、稳定）：返回最匹配的单曲，带 songmid。
    主搜索接口 musicu 被限流（req.code=2001）时用它兜底。"""
    u = ('https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=%s'
         '&format=json&inCharset=utf-8&outCharset=utf-8&platform=yqq.json&needNewCode=0'
         % urllib.parse.quote(keyword))
    H = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://y.qq.com/'}
    raw = urllib.request.urlopen(urllib.request.Request(u, headers=H), timeout=10).read().decode('utf-8', 'replace')
    d = json.loads(raw)
    items = ((d.get('data') or {}).get('song') or {}).get('itemlist') or []
    out = []
    for s in items:
        if not s.get('mid'):
            continue
        out.append({
            'songmid': s['mid'],
            'songname': s.get('name') or '未命名',
            'singers': s.get('singer') or '未知歌手',
            'album': '',
            'duration': '—',
            'source': 'QQ音乐',
        })
    return out


def do_search(keyword):
    s = load_state()
    s['search'] = {'status': 'searching', 'found': 0, 'done_sources': 0,
                   'message': '正在搜索…', 'results': [], 'updated': time.time()}
    write_state(s)

    # 网易云 + QQ 音乐 双源搜索（洛雪音源本身不提供搜索，只有取链）
    items = []
    counts = {}
    for label, fn in (('网易云', netease_search), ('QQ音乐', qq_search)):
        try:
            got = fn(keyword) or []
        except Exception as e:
            print('[search] %s error:' % label, e, file=sys.stderr)
            got = []
        got = [d for d in got if is_relevant(keyword, d)]
        counts[label] = len(got)
        items.extend(got)
    # QQ 主搜索被限流时，用搜索联想接口兜底拿最匹配的那一首
    if not counts.get('QQ音乐'):
        try:
            extra = [d for d in qq_smartbox_search(keyword) if is_relevant(keyword, d)]
            if extra:
                counts['QQ音乐'] = len(extra)
                items.extend(extra)
        except Exception as e:
            print('[search] qq smartbox error:', e, file=sys.stderr)

    # 相关性高的排前（歌名+歌手双命中 > 单命中），同分保持来源顺序（网易云在前）
    items.sort(key=lambda d: -relevance_score(keyword, d))

    cache = {}
    view = []
    for d in items:
        key = make_key(d)
        if key in cache:
            continue
        cache[key] = d
        view.append({
            'key': key,
            'id': len(view) + 1,
            'singers': d['singers'],
            'songname': d['songname'],
            'filesize': '—',          # 取链时才知道真实大小
            'duration': d['duration'],
            'album': d['album'] or 'NULL',
            'source': d['source'],
            'ext': 'flac',            # 目标为最高音质 FLAC
        })
    with open(CACHE_PATH, 'w', encoding='utf-8') as fp:
        json.dump(cache, fp, ensure_ascii=False)

    s = load_state()
    if view:
        src_note = ' / '.join('%s %d' % (k, v) for k, v in counts.items() if v)
        s['search'].update(
            status='done', found=len(view),
            message=f'搜索完成：找到 {len(view)} 个结果（{src_note}），勾选后用洛雪音源下载最高音质',
            results=view, updated=time.time())
    else:
        s['search'].update(
            status='empty', found=0, results=[],
            message=f'没有搜到与「{keyword}」匹配的歌曲，试试换个歌名或歌手名',
            updated=time.time())
    write_state(s)


# ---------------- 洛雪音源取链 ----------------
def lx_get_url(music_info, qualities, sources=None, timeout=150):
    """一次调用 lx_sandbox.js：按音质档从高到低、优先音源（栖弦→椰子）逐档回退取直链。
    sources: 用户勾选的音源文件名列表（按优先级）；为空则用默认优先音源。
    返回 {url, source, quality} 或 None"""
    try:
        cmd = [NODE_PY, LX_SANDBOX, 'url', json.dumps(music_info, ensure_ascii=False), ','.join(qualities)]
        if sources:
            cmd.append(','.join(sources))
        env = os.environ.copy()
        env['DHH_SOURCES'] = config.SOURCE_DIR
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8', errors='replace',
                              timeout=timeout, env=env, cwd=BASE)
        out = (proc.stdout or '').strip()
        if not out:
            return None
        arr = json.loads(out)
        for x in arr:
            if x.get('ok') and x.get('url'):
                return {'url': x['url'], 'source': x.get('fname', ''), 'quality': x.get('quality') or qualities[-1]}
    except Exception as e:
        print('[lx_get_url] error:', e, file=sys.stderr)
    return None


def best_url(d, sources=None, qualities=None):
    """按给定音质档列表逐档回退取链；未指定则用默认 QUALITY_LEVELS（母带优先）"""
    info = {
        'name': d.get('songname'),
        'title': d.get('songname'),
        'singer': d.get('singers'),
        'artist': d.get('singers'),
    }
    # 平台 ID 按来源附加：QQ 音乐用 songmid（tx 源），网易云用数字 id（wy 源）
    # 注意不要写空字符串 hash，栖弦音源用 ?? 取 ID，空串会被当成合法 ID 导致「无法获取歌曲ID」
    if d.get('songmid'):
        info['songmid'] = d['songmid']
        info['mid'] = d['songmid']
    if d.get('id'):
        info['id'] = d['id']
        info['hash'] = str(d['id'])
    return lx_get_url(info, qualities or QUALITY_LEVELS, sources)


def ext_from_url(url, content_type=''):
    path = urllib.parse.urlparse(url).path.lower()
    for ext in ('.flac', '.mp3', '.m4a', '.ogg', '.wav', '.aac'):
        if path.endswith(ext):
            return ext.lstrip('.')
    ct = (content_type or '').lower()
    if 'flac' in ct:
        return 'flac'
    if 'mpeg' in ct or 'mp3' in ct:
        return 'mp3'
    return 'flac'


def _dl_headers(url, with_referer=True):
    """按目标域名给下载请求配头。栖弦直链（IP:端口）带咪咕 Referer 会返回 400，不能乱加"""
    host = (urllib.parse.urlparse(url).hostname or '').lower()
    h = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
        'Accept': '*/*',
    }
    if with_referer:
        if 'migu' in host:
            h['Referer'] = 'https://music.migu.cn/'
        elif 'qq.com' in host:
            h['Referer'] = 'https://y.qq.com/'
        elif '163.com' in host:
            h['Referer'] = 'https://music.163.com/'
    return h


def stream_download(url, dst, progress_cb=None):
    """流式下载音频，支持进度回调；返回 (大小字节, content_type)"""
    req = urllib.request.Request(url, headers=_dl_headers(url))
    try:
        resp = urllib.request.urlopen(req, timeout=30)
    except urllib.error.HTTPError as e:
        # 400/403 多半是 Referer/UA 被拒，去掉全部附加头再试一次
        if e.code in (400, 403, 406):
            req = urllib.request.Request(url, headers=_dl_headers(url, with_referer=False))
            resp = urllib.request.urlopen(req, timeout=30)
        else:
            raise
    with resp:
        total = int(resp.headers.get('Content-Length') or 0)
        ct = resp.headers.get('Content-Type') or ''
        got = 0
        with open(dst, 'wb') as fp:
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                fp.write(chunk)
                got += len(chunk)
                if progress_cb and total:
                    progress_cb(got, total)
        return got, ct


# ---------------- 歌词补抓（网易云 / QQ 音乐） ----------------
def _norm_name(s):
    return re.sub(r'[\s\(\)（）\[\]【】\-_·.,、/&+]+', '', (s or '').lower())


def _artist_match(target, candidate):
    t = _norm_name(re.split(r'[/,&、]', target or '')[0])
    c = _norm_name(candidate)
    if not t or not c:
        return False
    return t in c or c in t


def _title_match(target, candidate):
    """歌名双向包含（去掉空格/括号符号），如 空白格 ↔ 空白格 (Live)"""
    t = _norm_name(target)
    c = _norm_name(candidate)
    if not t or not c:
        return False
    return t in c or c in t


def _qq_lyric(mid):
    H = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://y.qq.com/'}
    lurl = ('https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg'
            '?songmid=%s&format=json&nobase64=1' % mid)
    raw = urllib.request.urlopen(urllib.request.Request(lurl, headers=H), timeout=8).read().decode('utf-8', 'replace')
    lrc = json.loads(raw).get('lyric', '') or ''
    return lrc.strip() if re.search(r'\[\d{1,2}:\d{2}', lrc) else ''


def fetch_lyric(title, artist):
    """返回 lrc 文本，失败返回空串。只接受歌手匹配的歌词，避免同名歌张冠李戴"""
    artist_short = re.split(r'[/,&、]', (artist or ''))[0].strip()
    q = (title + ' ' + artist_short).strip()
    # 网易云：在前几条结果里挑歌手匹配的
    try:
        data = urllib.parse.urlencode({'s': q, 'type': 1, 'limit': 8}).encode()
        req = urllib.request.Request('https://music.163.com/api/search/get?', data=data, headers=H_NETEASE)
        songs = json.loads(urllib.request.urlopen(req, timeout=8).read().decode('utf-8', 'replace')) \
            .get('result', {}).get('songs', []) or []
        for s in songs[:8]:
            names = [a.get('name', '') for a in (s.get('artists') or [])]
            if not any(_artist_match(artist_short, n) for n in names):
                continue
            if not _title_match(title, s.get('name', '')):
                continue
            lurl = 'https://music.163.com/api/song/lyric?id=%d&lv=1&kv=1&tv=-1' % s['id']
            lrc = json.loads(urllib.request.urlopen(
                urllib.request.Request(lurl, headers=H_NETEASE), timeout=8).read().decode('utf-8', 'replace')) \
                .get('lrc', {}).get('lyric', '')
            if lrc and lrc.strip():
                return lrc.strip()
    except Exception:
        pass
    # QQ 兜底：同样挑歌手+歌名都匹配的（如张敬轩《空白格》，网易云只有蔡健雅版）
    try:
        try:
            cands = qq_search(q, limit=10, tries=3)
        except Exception:
            cands = []
        if not cands:
            cands = qq_smartbox_search(q)
        for s in cands:
            if (_artist_match(artist_short, s.get('singers', ''))
                    and _title_match(title, s.get('songname', '')) and s.get('songmid')):
                lrc = _qq_lyric(s['songmid'])
                if lrc:
                    return lrc
    except Exception:
        pass
    return ''


def ensure_lyric(audio_path, title, artist):
    """保证同名 .lrc 落在「大杂烩\\歌词」文件夹；返回是否成功"""
    stem = os.path.splitext(os.path.basename(audio_path))[0]
    lyric_path = os.path.join(LYRIC_FOLDER, stem + '.lrc')
    if os.path.isfile(lyric_path) and os.path.getsize(lyric_path) > 0:
        return True
    text = fetch_lyric(title, artist)
    if text and re.search(r'\[\d{1,2}:\d{2}', text):
        try:
            with open(lyric_path, 'w', encoding='utf-8') as fp:
                fp.write(text + '\n')
            return True
        except Exception:
            pass
    return False


# ---------------- 下载主流程（单任务内多首并发 + 独立进度文件） ----------------
DL_PARALLEL = 3        # 同一个下载任务里同时下载的歌曲数
JOB_WRITE_INTERVAL = 0.25   # 进度文件最小写入间隔（秒），避免高频写盘


def _write_job_state(path, obj):
    """原子写入任务进度文件（Windows 下读方占用时短暂重试）"""
    tmp = path + '.tmp'
    for _ in range(3):
        try:
            with open(tmp, 'w', encoding='utf-8') as fp:
                json.dump(obj, fp, ensure_ascii=False)
            os.replace(tmp, path)
            return
        except Exception:
            time.sleep(0.03)
    try:
        os.remove(tmp)
    except OSError:
        pass


def _safe_remove(path):
    if not path:
        return
    try:
        os.remove(path)
    except OSError:
        pass


def do_download(keys, sources=None, state_path=None, job_id='', qualities=None):
    """下载一批歌曲到音乐库；每首歌独立解析取链/落盘，进度写入 state_path。
    下载中的临时文件命名为 <目标>.<jobid>.part，完成后原子改名为正式文件，
    这样取消任务/中途退出不会留下损坏的歌曲文件。"""
    state_path = state_path or STATE_PATH
    job_id = job_id or 'job'
    cache = {}
    if os.path.isfile(CACHE_PATH):
        try:
            with open(CACHE_PATH, 'r', encoding='utf-8') as fp:
                cache = json.load(fp)
        except Exception:
            cache = {}
    selected = []
    for k in keys:
        d = cache.get(k)
        if d:
            selected.append((k, d))
    total = len(selected)
    if not total:
        _write_job_state(state_path, {
            'id': job_id, 'status': 'error', 'total': 0, 'done': 0, 'failed': 0,
            'pct': None, 'message': '搜索结果已过期，请重新搜索后再下载',
            'items': [], 'files': [], 'updated': time.time()})
        return

    items = []
    for i, (k, d) in enumerate(selected):
        items.append({
            'idx': i + 1, 'key': k,
            'title': d.get('songname') or '未命名',
            'artist': d.get('singers') or '',
            'status': 'queued', 'pct': 0, 'message': '等待中',
            'quality': '', 'source': '', 'size': 0, 'lyric': False,
        })
    lock = threading.RLock()
    files = []
    last_write = [0.0]

    def build_state():
        done_n = sum(1 for it in items if it['status'] in ('done', 'failed'))
        fail_n = sum(1 for it in items if it['status'] == 'failed')
        pct_sum = 0.0
        for it in items:
            s = it['status']
            if s in ('done', 'failed'):
                pct_sum += 100
            elif s == 'working':
                pct_sum += min(96, it.get('pct') or 0)
        overall = round(pct_sum / total, 1)
        working = [it for it in items if it['status'] == 'working']
        if working:
            cur = working[0]
            if total == 1:
                msg = '正在下载：%s · %s' % (cur['title'], cur.get('message') or '处理中')
            else:
                names = '、'.join(w['title'] for w in working[:2]) + (' 等' if len(working) > 2 else '')
                msg = '正在下载 %d 首：%s（已完成 %d/%d）' % (len(working), names, done_n, total)
        else:
            msg = '准备下载 %d 首…' % total
        return {'id': job_id, 'status': 'downloading', 'total': total, 'done': done_n,
                'failed': fail_n, 'pct': overall, 'message': msg,
                'items': [dict(it) for it in items], 'files': list(files),
                'created': job_start, 'updated': time.time()}

    def write_state(force=False):
        with lock:
            now = time.time()
            if not force and now - last_write[0] < JOB_WRITE_INTERVAL:
                return
            last_write[0] = now
            st = build_state()
        _write_job_state(state_path, st)

    def finish():
        with lock:
            st = build_state()
            st['status'] = 'done'
            st['pct'] = 100
            n_ok = len(files)
            st['message'] = ('下载完成：成功 %d 首' % n_ok
                             + ('，失败 %d 首' % st['failed'] if st['failed'] else ''))
            st['updated'] = time.time()
            _write_job_state(state_path, st)

    job_start = time.time()
    write_state(force=True)

    def one(idx, key, d):
        it = items[idx]
        title = d.get('songname') or '未命名'
        artist = d.get('singers') or ''
        part = None
        try:
            with lock:
                it.update(status='working', pct=0, message='正在解析音质…')
            write_state(force=True)

            got = best_url(d, sources, qualities)
            if not got:
                raise RuntimeError('取链失败（音源未返回地址）')
            ext = ext_from_url(got['url'])
            q_label = (got.get('quality') or '').upper()
            src_label = (got.get('source') or '').replace('.js', '')

            with lock:
                dst = unique_path(MUSIC_FOLDER, sanitize_name(title) + '.' + ext)
                part = '%s.%s.part' % (dst, job_id)
                it.update(quality=q_label, source=src_label, part=part,
                          pct=0, message='准备写入 %s…' % q_label)
            write_state(force=True)

            def progress(cur, tot):
                with lock:
                    it['pct'] = min(96, cur / tot * 100) if tot else 0
                    it['message'] = '%s · %.1f / %.1f MB' % (q_label, cur / 1048576, tot / 1048576)
                write_state()

            size, ct = stream_download(got['url'], part, progress)
            if size <= 10000:
                raise RuntimeError('下载文件过小，可能取链失败')
            with lock:
                for _ in range(4):
                    try:
                        if os.path.exists(dst):
                            dst = unique_path(MUSIC_FOLDER, sanitize_name(title) + '.' + ext)
                        os.replace(part, dst)
                        break
                    except OSError:
                        time.sleep(0.05)
                else:
                    raise RuntimeError('写入音乐库失败')
                part = None
                it['dst'] = os.path.basename(dst)
            lyric_ok = ensure_lyric(dst, title, artist)
            with lock:
                it.update(status='done', pct=100, message='完成',
                          size=round(os.path.getsize(dst) / 1048576, 2), lyric=lyric_ok)
                files.append({
                    'name': os.path.basename(dst),
                    'size': it['size'],
                    'lyric': lyric_ok,
                    'source': ('%s·%s' % (src_label, q_label)) if src_label else q_label,
                    'title': title,
                    'artist': artist,
                })
            write_state(force=True)
        except Exception as e:
            print('[download]', title, 'error:', e, file=sys.stderr)
            _safe_remove(part)
            with lock:
                it.update(status='failed', pct=100, message='失败：%s' % str(e)[:60])
            write_state(force=True)

    try:
        with ThreadPoolExecutor(max_workers=max(1, min(DL_PARALLEL, total))) as ex:
            futs = [ex.submit(one, i, k, d) for i, (k, d) in enumerate(selected)]
            for f in futs:
                try:
                    f.result()
                except Exception as e:
                    print('[download] worker err:', e, file=sys.stderr)
        finish()
    except Exception as e:
        print('[download] fatal:', e, file=sys.stderr)
        try:
            with lock:
                st = build_state()
                st['status'] = 'error'
                st['message'] = '下载出错：%s' % str(e)[:80]
                st['updated'] = time.time()
            _write_job_state(state_path, st)
        except Exception:
            pass


def _parse_sources(arg):
    """命令行传入的所选音源：支持 JSON 数组字符串或逗号分隔"""
    if not arg:
        return []
    try:
        v = json.loads(arg)
        if isinstance(v, list):
            return [str(x) for x in v if str(x).strip()]
    except Exception:
        pass
    return [x.strip() for x in str(arg).split(',') if x.strip()]


if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else ''
    if cmd == 'search':
        do_search(sys.argv[2] if len(sys.argv) > 2 else '')
    elif cmd == 'download':
        try:
            keys = json.loads(sys.argv[2])
        except Exception:
            keys = []
        sources = _parse_sources(sys.argv[3] if len(sys.argv) > 3 else '')
        state_path = sys.argv[4] if len(sys.argv) > 4 else None
        job_id = sys.argv[5] if len(sys.argv) > 5 else ''
        cache_path = sys.argv[6] if len(sys.argv) > 6 else None
        qualities = _parse_sources(sys.argv[7] if len(sys.argv) > 7 else '')
        if cache_path:
            CACHE_PATH = cache_path
        do_download(keys, sources, state_path, job_id, qualities)

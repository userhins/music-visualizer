# -*- coding: utf-8 -*-
"""网络专辑封面抓取（纯标准库）：按 歌名 + 歌手 (+ 专辑/时长) 搜索并下载封面图。

- 网易云音乐搜索：中文歌匹配最准（歌名 / 歌手 / 专辑 / 时长齐全，封面为高清大图）
- iTunes Search API：兜底，外文歌覆盖好（歌手名常被转写为英文/拼音，允许仅按歌名匹配）

本模块只负责「找图 + 下载」并返回图片字节与扩展名；封面落盘缓存、失败记录与后台队列
由 server.py 统一管理（同一首歌只抓一次，下次启动直接读本地缓存）。
"""
import json
import re
import urllib.parse
import urllib.request

UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36')
MAX_IMAGE_BYTES = 4 * 1024 * 1024   # 封面图上限，防止误下超大文件
SEARCH_TIMEOUT = 7
DOWNLOAD_TIMEOUT = 8
NETEASE_IMG_PARAM = '500y500'
ITUNES_IMG_SIZE = '600x600bb'


class CoverNetError(Exception):
    """来源请求异常（网络不可用 / 被拦截）：调用方不应把这次失败当成「没有封面」记入失败缓存。"""


def _norm_text(s):
    s = str(s or '').lower()
    s = re.sub(r'[\s\u3000]+', '', s)
    s = re.sub(r'[\(\)（）\[\]【】{}<>《》\-_/\\.,，。!！?？\'"“”‘’·~`@#$%^&*+=|:;；、]', '', s)
    return s


def _base_title(s):
    """去掉括号里的版本说明（Live / 伴奏 / Remix 等），仅用于宽松匹配"""
    t = re.sub(r'[\(（\[【\{].*?[\)）\]】\}]', ' ', str(s or ''))
    t = re.sub(r'\s+', ' ', t).strip()
    return t or str(s or '').strip()


def _artist_tokens(s):
    raw = str(s or '')
    parts = re.split(r'[/、,，&;；]+|\bfeat\.?|\bft\.?|\bwith\b|\bvs\.?|\s+x\s+', raw, flags=re.I)
    out = []
    for p in parts:
        n = _norm_text(p)
        if n and n not in out:
            out.append(n)
    if not out:
        n = _norm_text(raw)
        if n:
            out.append(n)
    return out


def _artist_match(want, cand):
    w, c = _artist_tokens(want), _artist_tokens(cand)
    for a in w:
        for b in c:
            if a == b or (len(a) >= 2 and len(b) >= 2 and (a in b or b in a)):
                return True
    return False


def _title_match(want, cand):
    a, b = _norm_text(want), _norm_text(cand)
    if not a or not b:
        return False
    if a == b:
        return True
    ba, bb = _norm_text(_base_title(want)), _norm_text(_base_title(cand))
    return bool(ba and ba == bb)


def _bad_title(name):
    """伴奏 / 纯音乐 / KTV 版本不作为原曲封面来源"""
    return bool(re.search(r'伴奏|纯音乐|instrumental|karaoke|ktv', str(name or ''), re.I))


def _duration_close(want, cand):
    if not want or not cand:
        return False
    return abs(float(want) - float(cand)) <= max(8.0, float(want) * 0.06)


def _score_candidate(want_title, want_artist, want_album, want_dur, cand):
    """候选打分：返回 (score, artist_ok)；歌名对不上直接判 0 分丢弃"""
    ct = str(cand.get('title') or '')
    ca = str(cand.get('artist') or '')
    if not ct or _bad_title(ct) or not _title_match(want_title, ct):
        return 0.0, False
    artist_ok = bool(want_artist and _artist_match(want_artist, ca))
    score = 50.0
    if _norm_text(want_title) == _norm_text(ct):
        score += 18.0                       # 歌名完全一致优于去掉括号后的宽松一致
    if artist_ok:
        score += 30.0
    wa = _norm_text(want_album)
    if wa and wa == _norm_text(cand.get('album')):
        score += 15.0                       # 专辑名一致，进一步确认是同一张专辑
    if _duration_close(want_dur, cand.get('duration')):
        score += 12.0
    return score, artist_ok


def _pick_best(cands, want_title, want_artist, want_album, want_dur, allow_loose=False):
    """挑出最匹配的一个候选。
    allow_loose=True（iTunes 兜底）：没有歌手名匹配时，允许取前 3 个里歌名对得上的结果
    （iTunes 里中文歌手常被转写成英文/拼音，例如 陈奕迅 -> Eason Chan）。"""
    best, best_key = None, None
    for i, c in enumerate(cands or []):
        score, artist_ok = _score_candidate(want_title, want_artist, want_album, want_dur, c)
        if score <= 0:
            continue
        if want_artist and not artist_ok:
            if not allow_loose or i >= 3:
                continue
        key = (1 if artist_ok else 0, score, -i)
        if best_key is None or key > best_key:
            best, best_key = c, key
    return best


def _get_json(url, referer=''):
    hdr = {'User-Agent': UA, 'Accept': 'application/json,text/plain,*/*'}
    if referer:
        hdr['Referer'] = referer
        hdr['Origin'] = referer.rstrip('/')
    try:
        req = urllib.request.Request(url, headers=hdr)
        with urllib.request.urlopen(req, timeout=SEARCH_TIMEOUT) as resp:
            return json.loads(resp.read().decode('utf-8', 'replace'))
    except Exception as e:
        raise CoverNetError('请求失败：%s' % e)


def search_netease(title, artist):
    q = ('%s %s' % (title or '', artist or '')).strip()
    url = 'https://music.163.com/api/cloudsearch/pc?' + urllib.parse.urlencode(
        {'s': q, 'type': '1', 'limit': '8', 'offset': '0'})
    j = _get_json(url, referer='https://music.163.com/')
    songs = (((j or {}).get('result') or {}).get('songs') or [])
    out = []
    for sg in songs:
        if not isinstance(sg, dict):
            continue
        al = sg.get('al') or {}
        img = (al.get('picUrl') or '').strip()
        if not img:
            continue
        out.append({
            'title': (sg.get('name') or '').strip(),
            'artist': '/'.join(a.get('name') or '' for a in (sg.get('ar') or [])).strip(),
            'album': (al.get('name') or '').strip(),
            'duration': round(float(sg.get('dt') or 0) / 1000.0, 1),
            'image': img,
        })
    return out


def search_itunes(title, artist):
    term = ('%s %s' % (title or '', artist or '')).strip()
    url = 'https://itunes.apple.com/search?' + urllib.parse.urlencode(
        {'term': term, 'media': 'music', 'entity': 'song', 'limit': '8'})
    j = _get_json(url)
    out = []
    for r in ((j or {}).get('results') or []):
        if not isinstance(r, dict):
            continue
        art = (r.get('artworkUrl100') or r.get('artworkUrl60') or '').strip()
        if not art:
            continue
        out.append({
            'title': (r.get('trackName') or '').strip(),
            'artist': (r.get('artistName') or '').strip(),
            'album': (r.get('collectionName') or '').strip(),
            'duration': round(float(r.get('trackTimeMillis') or 0) / 1000.0, 1),
            'image': art,
        })
    return out


def _image_url(provider, url):
    url = (url or '').strip()
    if provider == 'netease':
        if url.startswith('http://'):
            url = 'https://' + url[7:]
        base = url.split('?', 1)[0]
        return base + '?param=' + NETEASE_IMG_PARAM
    if provider == 'itunes':
        return re.sub(r'/\d+x\d+bb\.(jpg|jpeg|png)', '/%s.\\1' % ITUNES_IMG_SIZE, url, flags=re.I)
    return url


def _download_image(url):
    hdr = {'User-Agent': UA, 'Accept': 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5'}
    try:
        req = urllib.request.Request(url, headers=hdr)
        with urllib.request.urlopen(req, timeout=DOWNLOAD_TIMEOUT) as resp:
            data = resp.read(MAX_IMAGE_BYTES + 1)
    except Exception:
        return None
    if not data or len(data) > MAX_IMAGE_BYTES:
        return None
    if data[:3] == b'\xff\xd8\xff':
        ext = 'jpg'
    elif data[:8] == b'\x89PNG\r\n\x1a\n':
        ext = 'png'
    else:
        return None     # webp / gif / 非图片内容一律不收，避免浏览器或缓存命名混乱
    return {'bytes': data, 'ext': ext}


def find_cover(title, artist, album='', duration=0.0):
    """按 歌名+歌手(+专辑/时长) 找一张专辑封面。
    成功返回 {'bytes': ..., 'ext': 'jpg'|'png', 'provider': 'netease'|'itunes'}；
    所有来源都正常返回但没有对得上的歌，返回 None；
    有来源请求失败时抛 CoverNetError（此时不应记为没找到，留待下次再试）。"""
    title = str(title or '').strip()
    artist = str(artist or '').strip()
    album = str(album or '').strip()
    if album in ('?', '-', '未知专辑'):
        album = ''
    if not title:
        return None
    try:
        dur = float(duration or 0)
    except (TypeError, ValueError):
        dur = 0.0

    providers = (('netease', search_netease, False), ('itunes', search_itunes, True))
    failed = 0
    for name, fn, loose in providers:
        try:
            cands = fn(title, artist)
        except CoverNetError:
            failed += 1
            continue
        best = _pick_best(cands, title, artist, album, dur, allow_loose=loose)
        if not best:
            continue
        got = _download_image(_image_url(name, best['image']))
        if got:
            got['provider'] = name
            got['matched'] = '%s - %s' % (best.get('title') or '', best.get('artist') or '')
            return got
    if failed:
        raise CoverNetError('封面来源请求失败')
    return None

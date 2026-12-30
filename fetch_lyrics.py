# -*- coding: utf-8 -*-
"""批量抓取「大杂烩」歌单歌词，存到 D:\大杂烩\歌词\<音频同名>.lrc
数据源：网易云音乐公开歌词接口（华语/港乐覆盖率最高）
用法：python fetch_lyrics.py  [--force]
"""
import os
import re
import sys
import json
import time
import urllib.request
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed

BASE = os.path.dirname(os.path.abspath(__file__))
CATALOG = os.path.join(BASE, 'catalog.json')
MUSIC_FOLDER = r'D:\大杂烩'
LYRIC_DIR = os.path.join(MUSIC_FOLDER, '歌词')
HEADERS = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Referer': 'https://music.163.com'}
FORCE = '--force' in sys.argv


def norm(s):
    s = (s or '').lower()
    s = re.sub(r'[（(].*?[）)]', '', s)      # 去括号内容
    s = re.sub(r'[\s\-_·.,，。!！?？\'":：/\\&]+', '', s)
    return s


def first_artist(artist):
    if not artist:
        return ''
    return re.split(r'[/、,，&]', artist)[0].strip()


def get_json(url, data=None, retry=2):
    for i in range(retry + 1):
        try:
            req = urllib.request.Request(url, data=data, headers=HEADERS)
            return json.loads(urllib.request.urlopen(req, timeout=10).read().decode('utf-8'))
        except Exception:
            if i < retry:
                time.sleep(0.4 * (i + 1))
    return None


def search_songs(title, artist):
    url = 'https://music.163.com/api/search/get?'
    data = urllib.parse.urlencode({'s': title + ' ' + first_artist(artist), 'type': 1, 'limit': 8}).encode()
    d = get_json(url, data)
    return (d.get('result', {}).get('songs', []) or []) if d else []


def fetch_lyric(song_id):
    url = 'https://music.163.com/api/song/lyric?id=%d&lv=1&kv=1&tv=-1' % song_id
    d = get_json(url)
    if not d:
        return ''
    return d.get('lrc', {}).get('lyric', '') or ''


def pick_best(songs, title, artist):
    nt, na = norm(title), norm(first_artist(artist))
    best, best_score = None, -1
    for s in songs:
        cand_t = norm(s.get('name', ''))
        cand_a = norm('/'.join(a.get('name', '') for a in s.get('artists', [])))
        score = 0
        if cand_t == nt:
            score += 100
        elif nt and (nt in cand_t or cand_t in nt):
            score += 55
        if na and na in cand_a:
            score += 45
        elif na and cand_a and (cand_a in na or any(x in na for x in cand_a.split('/') if len(x) > 1)):
            score += 20
        if score > best_score:
            best_score, best = score, s
    # 歌名对得上，或歌手对得上才采纳
    return best if best_score >= 55 else None


def has_sync_lyric(text):
    return bool(re.search(r'\[\d{1,2}:\d{2}', text))


def process(track):
    stem = os.path.splitext(track['file'])[0]
    out = os.path.join(LYRIC_DIR, stem + '.lrc')
    if os.path.exists(out) and os.path.getsize(out) > 40 and not FORCE:
        return ('skip', stem, '')
    songs = search_songs(track['title'], track['artist'])
    best = pick_best(songs, track['title'], track['artist'])
    if not best:
        return ('nomatch', stem, '')
    text = fetch_lyric(best['id'])
    if not has_sync_lyric(text):
        return ('nolrc', stem, best['name'])
    # 补上标题/歌手信息头，便于阅读
    header = '[ti:%s]\n[ar:%s]\n[by:网易云音乐]\n' % (track['title'], track['artist'])
    with open(out, 'w', encoding='utf-8') as fp:
        fp.write(header + text.strip() + '\n')
    return ('ok', stem, best['name'])


def main():
    os.makedirs(LYRIC_DIR, exist_ok=True)
    with open(CATALOG, 'r', encoding='utf-8') as fp:
        tracks = json.load(fp)['tracks']
    stats = {'ok': 0, 'skip': 0, 'nomatch': 0, 'nolrc': 0}
    failed = []
    t0 = time.time()
    print('开始抓取 %d 首歌词 -> %s' % (len(tracks), LYRIC_DIR), flush=True)
    with ThreadPoolExecutor(max_workers=8) as ex:
        futs = {ex.submit(process, t): t for t in tracks}
        for i, fut in enumerate(as_completed(futs), 1):
            try:
                status, stem, note = fut.result()
            except Exception as e:
                status, stem, note = 'nomatch', futs[fut]['file'], str(e)
            stats[status] += 1
            if status in ('nomatch', 'nolrc'):
                failed.append((stem, status))
            if i % 50 == 0 or i == len(tracks):
                print('进度 %d/%d  成功%d 跳过%d 未匹配%d 无歌词%d  %.1fs' %
                      (i, len(tracks), stats['ok'], stats['skip'], stats['nomatch'], stats['nolrc'], time.time() - t0), flush=True)
    print('\n完成:', stats, '耗时 %.1fs' % (time.time() - t0), flush=True)
    with open(os.path.join(BASE, 'lyrics_missing.json'), 'w', encoding='utf-8') as fp:
        json.dump(failed, fp, ensure_ascii=False, indent=1)
    print('未获取歌词 %d 首，清单见 lyrics_missing.json' % len(failed), flush=True)


if __name__ == '__main__':
    main()

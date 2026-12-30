# -*- coding: utf-8 -*-
"""补抓缺失歌词：优先 QQ 音乐（周杰伦等版权曲全），网易云兜底"""
import os
import re
import json
import time
import urllib.request
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed

BASE = os.path.dirname(os.path.abspath(__file__))
CATALOG = os.path.join(BASE, 'catalog.json')
LYRIC_DIR = r'D:\大杂烩\歌词'
MISSING = os.path.join(BASE, 'lyrics_missing.json')
HQ = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://y.qq.com/'}
NE = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://music.163.com'}


def norm(s):
    s = (s or '').lower()
    s = re.sub(r'[（(].*?[）)]', '', s)
    s = re.sub(r'[\s\-_·.,，。!！?？\'":：/\\&]+', '', s)
    return s


def first_artist(artist):
    return re.split(r'[/、,，&]', artist or '')[0].strip()


def get_text(url, headers, retry=2):
    for i in range(retry + 1):
        try:
            req = urllib.request.Request(url, headers=headers)
            return urllib.request.urlopen(req, timeout=10).read().decode('utf-8', 'replace')
        except Exception:
            if i < retry:
                time.sleep(0.4 * (i + 1))
    return ''


def clean_title(stem):
    t = re.sub(r'\s*-\s*\d+$', '', stem)          # 去 - 440618
    t = re.sub(r'\s*-\s*[^-]+$', '', t, count=1) if stem.count(' - ') >= 2 else t
    return t.strip()


def qq_search(title, artist):
    q = urllib.parse.quote(title + ' ' + first_artist(artist))
    raw = get_text('https://c.y.qq.com/soso/fcgi-bin/client_search_cp?p=1&n=10&w=%s&format=json' % q, HQ)
    try:
        return json.loads(raw)['data']['song']['list']
    except Exception:
        return []


def qq_lyric(mid):
    raw = get_text('https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=%s&format=json&nobase64=1' % mid, HQ)
    try:
        d = json.loads(raw)
        return d.get('lyric', '') or ''
    except Exception:
        return ''


def ne_search(title, artist):
    data = urllib.parse.urlencode({'s': title + ' ' + first_artist(artist), 'type': 1, 'limit': 10}).encode()
    for i in range(3):
        try:
            req = urllib.request.Request('https://music.163.com/api/search/get?', data=data, headers=NE)
            return json.loads(urllib.request.urlopen(req, timeout=10).read().decode('utf-8')).get('result', {}).get('songs', []) or []
        except Exception:
            time.sleep(0.4)
    return []


def ne_lyric(sid):
    raw = get_text('https://music.163.com/api/song/lyric?id=%d&lv=1&kv=1&tv=-1' % sid, NE)
    try:
        return json.loads(raw).get('lrc', {}).get('lyric', '') or ''
    except Exception:
        return ''


def has_sync(t):
    return bool(re.search(r'\[\d{1,2}:\d{2}', t))


def process(track):
    stem = os.path.splitext(track['file'])[0]
    out = os.path.join(LYRIC_DIR, stem + '.lrc')
    if os.path.exists(out) and os.path.getsize(out) > 40:
        return ('skip', stem, '')
    # 尝试多个查询词：原始标题 / 清洗后标题
    queries = list(dict.fromkeys([track['title'], clean_title(stem)]))
    for title in queries:
        if not title:
            continue
        # 1) QQ 音乐
        for s in qq_search(title, track['artist']):
            sn = norm(s.get('songname', ''))
            sa = norm('/'.join(x.get('name', '') for x in s.get('singer', [])))
            nt, na = norm(title), norm(first_artist(track['artist']))
            if nt and (sn == nt or nt in sn or sn in nt) and (not na or na in sa):
                lrc = qq_lyric(s['songmid'])
                if has_sync(lrc):
                    with open(out, 'w', encoding='utf-8') as fp:
                        fp.write('[ti:%s]\n[ar:%s]\n[by:QQ音乐]\n' % (track['title'], track['artist']) + lrc.strip() + '\n')
                    return ('ok', stem, s.get('songname', ''))
        # 2) 网易云兜底
        for s in ne_search(title, track['artist']):
            sn = norm(s.get('name', ''))
            sa = norm('/'.join(a.get('name', '') for a in s.get('artists', [])))
            nt, na = norm(title), norm(first_artist(track['artist']))
            if nt and (sn == nt or nt in sn or sn in nt) and (not na or na in sa):
                lrc = ne_lyric(s['id'])
                if has_sync(lrc):
                    with open(out, 'w', encoding='utf-8') as fp:
                        fp.write('[ti:%s]\n[ar:%s]\n[by:网易云音乐]\n' % (track['title'], track['artist']) + lrc.strip() + '\n')
                    return ('ok', stem, s.get('name', ''))
    return ('fail', stem, '')


def main():
    with open(CATALOG, 'r', encoding='utf-8') as fp:
        tracks = json.load(fp)['tracks']
    with open(MISSING, 'r', encoding='utf-8') as fp:
        missing = set(x[0] for x in json.load(fp))
    todo = [t for t in tracks if os.path.splitext(t['file'])[0] in missing]
    print('补抓 %d 首...' % len(todo), flush=True)
    ok, fail = 0, []
    with ThreadPoolExecutor(max_workers=6) as ex:
        futs = {ex.submit(process, t): t for t in todo}
        for fut in as_completed(futs):
            status, stem, note = fut.result()
            if status == 'ok':
                ok += 1
            elif status == 'fail':
                fail.append(stem)
    print('补抓成功 %d 首，仍失败 %d 首' % (ok, len(fail)), flush=True)
    if fail:
        print('仍缺:', ', '.join(fail), flush=True)
        with open(os.path.join(BASE, 'lyrics_missing.json'), 'w', encoding='utf-8') as fp:
            json.dump([[x, 'fail'] for x in fail], fp, ensure_ascii=False, indent=1)


if __name__ == '__main__':
    main()

# -*- coding: utf-8 -*-
"""纯标准库音频元数据解析：FLAC / MP3(ID3v2) / OGG(Vorbis)"""
import os
import struct
import glob
import json

AUDIO_EXTS = ('.flac', '.mp3', '.ogg', '.wav', '.m4a', '.ape', '.aac', '.opus')

# 汉字->拼音映射（离线生成，运行时零第三方依赖）；缺失时拼音搜索自动降级为仅原文
_PINYIN_MAP = None
def _get_pinyin_map():
    global _PINYIN_MAP
    if _PINYIN_MAP is None:
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'pinyin_map.json')
        try:
            with open(path, 'r', encoding='utf-8') as fp:
                _PINYIN_MAP = json.load(fp)
        except Exception:
            _PINYIN_MAP = {}
    return _PINYIN_MAP


def _field_pinyin(text, pmap):
    """返回单个字段的拼音 token 列表：全拼连写 / 首字母 / 分字拼音 / 多音字读音"""
    tokens = []
    full, initials, spaced, extras = [], [], [], []
    for ch in text:
        reads = pmap.get(ch)
        if reads:
            full.append(reads[0])
            initials.append(reads[0][0])
            spaced.append(reads[0])
            if len(reads) > 1:
                extras.extend(reads[1:])
        elif ch.isalnum():
            full.append(ch.lower())
            initials.append(ch.lower())
            spaced.append(ch.lower())
    if full:
        tokens.append(''.join(full))
        tokens.append(''.join(initials))
        tokens.append(' '.join(spaced))
        tokens.extend(extras)
    return tokens


def build_pinyin_index(tracks):
    """为每首歌生成拼音检索字段（全拼连写 / 首字母 / 分字拼音 / 多音字读音）。
    py 为全文拼音串保证召回，py_title / py_artist 供前端按字段相关性排序。
    让英文输入法打拼音（如 chen、zjx）也能搜到中文歌（衬、张敬轩）。"""
    pmap = _get_pinyin_map()
    if not pmap:
        return tracks
    for t in tracks:
        parts = {}
        for field in ('title', 'artist', 'album', 'file'):
            text = t.get(field) or ''
            if field == 'file':
                text = os.path.splitext(t.get('name') or text)[0]
            parts[field] = _field_pinyin(text, pmap)
        t['py'] = ' '.join(tok for field in parts for tok in parts[field]).lower()
        t['py_title'] = ' '.join(parts['title']).lower()
        t['py_artist'] = ' '.join(parts['artist']).lower()
    return tracks


def _synchsafe(b):
    return ((b[0] & 0x7f) << 21) | ((b[1] & 0x7f) << 14) | ((b[2] & 0x7f) << 7) | (b[3] & 0x7f)


def _clean(s):
    if not s:
        return ''
    return s.strip('\x00 \t\r\n')


def parse_flac(path):
    info = dict(title='', artist='', album='', duration=0.0,
                sample_rate=0, channels=0, bit_depth=0, cover=None, cover_mime='', lyric='')
    try:
        with open(path, 'rb') as fp:
            if fp.read(4) != b'fLaC':
                return info
            while True:
                head = fp.read(4)
                if len(head) < 4:
                    break
                last = head[0] & 0x80
                btype = head[0] & 0x7f
                blen = int.from_bytes(head[1:4], 'big')
                data = fp.read(blen)
                if len(data) < blen:
                    break
                if btype == 0 and len(data) >= 18:  # STREAMINFO
                    v = int.from_bytes(data[10:18], 'big')
                    info['sample_rate'] = v >> 44
                    info['channels'] = ((v >> 41) & 0x7) + 1
                    info['bit_depth'] = ((v >> 36) & 0x1f) + 1
                    total = v & ((1 << 36) - 1)
                    if info['sample_rate']:
                        info['duration'] = round(total / info['sample_rate'], 1)
                elif btype == 4:  # VORBIS_COMMENT
                    pos = 4
                    if pos + 4 <= len(data):
                        vlen = int.from_bytes(data[0:4], 'little')
                        pos = 4 + vlen
                        cnt = int.from_bytes(data[pos:pos + 4], 'little')
                        pos += 4
                        for _ in range(cnt):
                            if pos + 4 > len(data):
                                break
                            clen = int.from_bytes(data[pos:pos + 4], 'little')
                            pos += 4
                            text = data[pos:pos + clen].decode('utf-8', 'replace')
                            pos += clen
                            if '=' in text:
                                k, val = text.split('=', 1)
                                k = k.upper()
                                val = _clean(val)
                                if k == 'TITLE' and not info['title']:
                                    info['title'] = val
                                elif k in ('ARTIST', 'ALBUMARTIST', 'PERFORMER') and not info['artist']:
                                    info['artist'] = val
                                elif k == 'ALBUM' and not info['album']:
                                    info['album'] = val
                                elif k in ('LYRICS', 'UNSYNCEDLYRICS', 'UNSYNCED LYRICS') and not info['lyric']:
                                    info['lyric'] = val
                elif btype == 6 and info['cover'] is None:  # PICTURE
                    pos = 4
                    if pos + 4 <= len(data):
                        mlen = int.from_bytes(data[pos:pos + 4], 'big')
                        pos += 4
                        mime = data[pos:pos + mlen].decode('ascii', 'replace')
                        pos += mlen
                        dlen = int.from_bytes(data[pos:pos + 4], 'big')
                        pos += 4 + dlen + 16  # desc + width/height/depth/colors
                        if pos + 4 <= len(data):
                            dlen2 = int.from_bytes(data[pos:pos + 4], 'big')
                            pos += 4
                            if dlen2 > 0:
                                info['cover'] = data[pos:pos + dlen2]
                                info['cover_mime'] = mime
                if last:
                    break
    except Exception:
        pass
    return info


def _decode_id3_uslt(frame):
    """解析 ID3v2 USLT 帧（内嵌歌词）：encoding(1) + language(3) + 描述符 + 终止符 + 歌词文本"""
    try:
        enc = frame[0]
        rest = frame[4:]
        if enc in (1, 2):
            # UTF-16：描述符按 2 字节对齐查找 00 00 终止符
            i = 0
            while i + 1 < len(rest):
                if rest[i] == 0 and rest[i + 1] == 0:
                    break
                i += 2
            text = rest[i + 2:].decode('utf-16', 'replace')
        elif enc == 3:
            _, _, text = rest.partition(b'\x00')
            text = text.decode('utf-8', 'replace')
        else:
            _, _, text = rest.partition(b'\x00')
            try:
                text = text.decode('gb18030')
            except UnicodeDecodeError:
                text = text.decode('latin-1', 'replace')
        return text.replace('\x00', '').replace('\r\n', '\n').replace('\r', '\n').strip()
    except Exception:
        return ''


def read_embedded_lyric(path):
    """读取音频文件内嵌歌词（ID3 USLT / FLAC、OGG 的 LYRICS 标签）；没有则返回空串"""
    try:
        return (parse_audio(path).get('lyric') or '').strip()
    except Exception:
        return ''


def parse_id3v2(path):
    """解析 MP3 的 ID3v2 标签与 APIC 封面"""
    info = dict(title='', artist='', album='', duration=0.0,
                sample_rate=0, channels=0, bit_depth=0, cover=None, cover_mime='', lyric='')
    try:
        with open(path, 'rb') as fp:
            head = fp.read(10)
            if len(head) < 10 or head[:3] != b'ID3':
                return info
            ver = head[3]
            size = _synchsafe(head[6:10])
            body = fp.read(size)
            pos = 0
            fid_size = 4 if ver >= 4 else 4
            while pos + 10 <= len(body):
                fid = body[pos:pos + fid_size]
                if not fid or fid[0] == 0:
                    break
                if ver == 4:
                    fsize = _synchsafe(body[pos + 4:pos + 8])
                else:
                    fsize = int.from_bytes(body[pos + 4:pos + 8], 'big')
                flags = body[pos + 8:pos + 10]
                pos += 10
                frame = body[pos:pos + fsize]
                pos += fsize
                if fid in (b'TIT2', b'TPE1', b'TALB'):
                    if len(frame) > 1:
                        enc = frame[0]
                        raw = frame[1:]
                        try:
                            if enc in (1, 2):
                                text = raw.decode('utf-16', 'replace')
                            else:
                                # enc=0: 先试 UTF-8，再回退 GBK（中文 MP3 常见 GBK 标签）
                                try:
                                    text = raw.decode('utf-8')
                                except UnicodeDecodeError:
                                    text = raw.decode('gbk', 'replace')
                        except Exception:
                            text = ''
                        text = _clean(text)
                        if fid == b'TIT2':
                            info['title'] = text
                        elif fid == b'TPE1':
                            info['artist'] = text
                        elif fid == b'TALB':
                            info['album'] = text
                elif fid == b'USLT' and not info['lyric'] and len(frame) > 5:
                    info['lyric'] = _decode_id3_uslt(frame)
                elif fid == b'APIC' and info['cover'] is None and len(frame) > 10:
                    enc = frame[0]
                    p = 1
                    end = frame.find(b'\x00', p)
                    if end < 0:
                        continue
                    mime = frame[p:end].decode('ascii', 'replace')
                    p = end + 1 + 1  # + picture type byte
                    if enc in (1, 2):
                        end = frame.find(b'\x00\x00', p)
                        if end < 0:
                            continue
                        p = end + 2
                    else:
                        end = frame.find(b'\x00', p)
                        if end < 0:
                            continue
                        p = end + 1
                    info['cover'] = frame[p:]
                    info['cover_mime'] = mime
    except Exception:
        pass
    return info


def parse_ogg(path):
    """解析 OGG Vorbis 注释头，获取标签与时长近似值"""
    info = dict(title='', artist='', album='', duration=0.0,
                sample_rate=0, channels=0, bit_depth=0, cover=None, cover_mime='', lyric='')
    try:
        with open(path, 'rb') as fp:
            data = fp.read(1024 * 256)
        idx = data.find(b'\x03vorbis')
        if idx >= 0:
            p = idx + 7
            if p + 4 <= len(data):
                vlen = int.from_bytes(data[p:p + 4], 'little')
                p += 4
                vendor = data[p:p + vlen].decode('utf-8', 'replace')
                p += vlen
                cnt = int.from_bytes(data[p:p + 4], 'little')
                p += 4
                for _ in range(cnt):
                    if p + 4 > len(data):
                        break
                    clen = int.from_bytes(data[p:p + 4], 'little')
                    p += 4
                    text = data[p:p + clen].decode('utf-8', 'replace')
                    p += clen
                    if '=' in text:
                        k, val = text.split('=', 1)
                        k = k.upper()
                        val = _clean(val)
                        if k == 'TITLE' and not info['title']:
                            info['title'] = val
                        elif k in ('ARTIST', 'ALBUMARTIST') and not info['artist']:
                            info['artist'] = val
                        elif k == 'ALBUM' and not info['album']:
                            info['album'] = val
                        elif k in ('LYRICS', 'UNSYNCEDLYRICS', 'UNSYNCED LYRICS') and not info['lyric']:
                            info['lyric'] = val
    except Exception:
        pass
    return info


def parse_audio(path):
    ext = os.path.splitext(path)[1].lower()
    if ext == '.flac':
        return parse_flac(path)
    if ext == '.mp3':
        return parse_id3v2(path)
    if ext in ('.ogg', '.opus'):
        return parse_ogg(path)
    return dict(title='', artist='', album='', duration=0.0,
                sample_rate=0, channels=0, bit_depth=0, cover=None, cover_mime='', lyric='')


def split_title_artist(filename, meta):
    """从文件名中补充标题/艺术家，例如 'My Way - 张敬轩 (国语).flac'"""
    stem = os.path.splitext(os.path.basename(filename))[0]
    title = meta.get('title') or stem
    artist = meta.get('artist') or ''
    album = meta.get('album') or ''
    # 若标签里没有艺术家，尝试从 "歌名 - 歌手" 形式拆分
    if not artist and ' - ' in stem:
        left, right = stem.rsplit(' - ', 1)
        title, artist = left.strip(), right.strip()
    return title.strip(), artist, album


def _build_tracks(files, cover_dir=None, id_start=1, cover_prefix='', file_prefix='', ref_root=''):
    """把音频文件列表解析成曲目列表。
    - id_start / cover_prefix：多目录合并扫描时保证 id 与封面文件名不冲突
    - file_prefix：引用目录曲目用「@hash/文件名」作为唯一标识，避免不同目录同名文件冲突
    - ref_root：引用来源（库内曲目为空字符串）"""
    tracks = []
    if cover_dir:
        os.makedirs(cover_dir, exist_ok=True)
    for i, path in enumerate(files):
        tid = id_start + i
        meta = parse_audio(path)
        title, artist, album = split_title_artist(path, meta)
        cover_url = ''
        if meta['cover'] and cover_dir:
            ext = '.png' if 'png' in meta['cover_mime'].lower() else '.jpg'
            cname = '%s%04d%s' % (cover_prefix, tid, ext)
            try:
                with open(os.path.join(cover_dir, cname), 'wb') as cf:
                    cf.write(meta['cover'])
                cover_url = '/covers/' + cname
            except OSError:
                cover_url = ''
        try:
            st = os.stat(path)
        except OSError:
            continue
        name = os.path.basename(path)
        tracks.append(dict(
            id=tid,
            file=file_prefix + name,
            name=name,
            ref=ref_root,
            path=path,
            title=title,
            artist=artist,
            album=album,
            duration=meta['duration'],
            ext=os.path.splitext(path)[1].lower().lstrip('.'),
            size=st.st_size,
            sample_rate=meta['sample_rate'],
            bit_depth=meta['bit_depth'],
            cover=cover_url,
        ))
    return build_pinyin_index(tracks)


def scan_folder(folder, cover_dir=None):
    """扫描文件夹（不递归），返回曲目列表；若提供 cover_dir 则将封面落盘"""
    files = []
    for ext in AUDIO_EXTS:
        files.extend(glob.glob(os.path.join(folder, '*' + ext)))
        files.extend(glob.glob(os.path.join(folder, '*' + ext.upper())))
    files = sorted(set(files), key=lambda p: os.path.basename(p).lower())
    return _build_tracks(files, cover_dir)


def scan_files(files, cover_dir=None, id_start=1, cover_prefix='', file_prefix='', ref_root=''):
    """扫描指定文件列表（供引用目录/引用文件使用，只读取不复制）"""
    return _build_tracks(files, cover_dir, id_start, cover_prefix, file_prefix, ref_root)


if __name__ == '__main__':
    import sys, time
    folder = sys.argv[1] if len(sys.argv) > 1 else r'D:\大杂烩'
    t0 = time.time()
    tracks = scan_folder(folder, r'C:\Users\Lenovo\WorkBuddy\2026-12-24-14-28-59\music-visualizer\covers')
    print('扫描完成:', len(tracks), '首, 耗时', round(time.time() - t0, 1), 's')
    print('有封面:', sum(1 for t in tracks if t['cover']))
    print('有艺术家:', sum(1 for t in tracks if t['artist']))
    print('有专辑:', sum(1 for t in tracks if t['album']))
    print('有时长:', sum(1 for t in tracks if t['duration']))
    print('--- 示例 ---')
    for t in tracks[:8]:
        print(t['id'], t['title'], '|', t['artist'], '|', t['album'], '|', t['duration'], '|', t['cover'])

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把「大杂烩」音乐库里的歌曲 + 同名歌词打包成手机端离线 PWA 可导入的 ZIP 分卷。

- 音频使用 ZIP_STORED（不压缩，打包/导入都快，FLAC 本身已压缩）
- 歌词与歌曲放进同一个目录、同名（xxx.flac 与 xxx.lrc 相邻），PWA 导入时自动匹配
- 每个 ZIP 分卷控制在 --max-gb 以下（默认 1.8GB，纯 ZIP32 不启用 ZIP64），方便分批拷贝/导入

用法：
    python pack_phone.py --src "D:\\大杂烩" --out "D:\\大杂烩_手机导入包"
    python pack_phone.py --limit 5 --out "Temp\\testpack"   # 只打包前 5 首做测试
"""
import argparse
import os
import sys
import time
import zipfile

AUDIO_EXTS = {'.flac', '.mp3', '.m4a', '.wav', '.ogg', '.opus'}
SKIP_DIRS = {'改名软件', 'lx-music-desktop', 'images', '$RECYCLE.BIN', 'System Volume Information'}
LYRIC_DIR_NAME = '歌词'


def collect(src, lyrics_dir=None):
    """扫描 src 下的音频，并为每首歌找同名 .lrc 歌词。"""
    audios = []
    for root, dirs, files in os.walk(src):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS and not d.startswith('.')]
        for f in files:
            if os.path.splitext(f)[1].lower() in AUDIO_EXTS:
                audios.append((os.path.join(root, f), f))

    lrc_index = {}
    ldir = lyrics_dir or os.path.join(src, LYRIC_DIR_NAME)
    if os.path.isdir(ldir):
        for f in os.listdir(ldir):
            if f.lower().endswith('.lrc'):
                lrc_index[os.path.splitext(f)[0].lower()] = os.path.join(ldir, f)

    tracks = []
    for path, name in audios:
        base = os.path.splitext(name)[0]
        same_dir = os.path.join(os.path.dirname(path), base + '.lrc')
        if os.path.isfile(same_dir):
            lrc = same_dir
        else:
            lrc = lrc_index.get(base.lower())
        tracks.append({'path': path, 'name': name, 'base': base, 'lrc': lrc})
    tracks.sort(key=lambda t: t['base'].lower())
    return tracks


def build_parts(tracks, max_bytes):
    parts, cur, cur_sz = [], [], 0
    for t in tracks:
        sz = os.path.getsize(t['path'])
        if t['lrc']:
            sz += os.path.getsize(t['lrc'])
        if cur and cur_sz + sz > max_bytes:
            parts.append(cur)
            cur, cur_sz = [], 0
        cur.append(t)
        cur_sz += sz
    if cur:
        parts.append(cur)
    return parts


def write_part(out_path, part, part_no, total_parts):
    written = set()

    def add(src, arc):
        if arc in written:
            return
        written.add(arc)
        zf.write(src, arc)

    with zipfile.ZipFile(out_path, 'w', compression=zipfile.ZIP_STORED, allowZip64=False) as zf:
        lines = ['大杂烩 · 手机离线版导入包（第 %d/%d 卷）' % (part_no, total_parts),
                 '本卷共 %d 首歌曲（含歌词）' % len(part)]
        for i, t in enumerate(part, 1):
            add(t['path'], '大杂烩/' + t['name'])
            if t['lrc']:
                add(t['lrc'], '大杂烩/' + t['base'] + '.lrc')
            lines.append('%3d. %s%s' % (i, t['name'], '' if t['lrc'] else '（无歌词）'))
            if i % 20 == 0:
                print('  [%d/%d] 已写入 %d/%d 首' % (part_no, total_parts, i, len(part)), flush=True)
        note = '大杂烩/打包说明.txt'
        zf.writestr(note, '\r\n'.join(lines))


def main():
    ap = argparse.ArgumentParser(description='打包大杂烩歌曲+歌词为手机 PWA 可导入的 ZIP')
    ap.add_argument('--src', default=r'D:\大杂烩', help='音乐库目录')
    ap.add_argument('--lyrics', default=None, help='歌词目录（默认 <src>/歌词）')
    ap.add_argument('--out', default=r'D:\大杂烩_手机导入包', help='输出目录')
    ap.add_argument('--max-gb', type=float, default=1.8, help='每个分卷上限（GB，按 1024^3 计）；须 < 1.9 以保证纯 ZIP32（无需 ZIP64）')
    ap.add_argument('--limit', type=int, default=0, help='只打包前 N 首（测试用）')
    args = ap.parse_args()

    tracks = collect(args.src, args.lyrics)
    if not tracks:
        print('没有找到音频文件：%s' % args.src)
        return 1
    if args.limit and args.limit > 0:
        tracks = tracks[:args.limit]
    total_bytes = sum(os.path.getsize(t['path']) + (os.path.getsize(t['lrc']) if t['lrc'] else 0) for t in tracks)
    no_lrc = [t['name'] for t in tracks if not t['lrc']]
    print('共 %d 首，%s，其中 %d 首缺歌词' % (len(tracks), '%.2f GiB' % (total_bytes / 1024 ** 3), len(no_lrc)), flush=True)

    max_bytes = int(min(args.max_gb, 1.9) * 1024 ** 3)
    parts = build_parts(tracks, max_bytes)
    os.makedirs(args.out, exist_ok=True)
    print('将生成 %d 个分卷 → %s' % (len(parts), args.out), flush=True)

    t0 = time.time()
    for i, part in enumerate(parts, 1):
        out_path = os.path.join(args.out, '大杂烩_手机导入包_part%02d.zip' % i)
        print('写入 %s（%d 首）…' % (out_path, len(part)), flush=True)
        write_part(out_path, part, i, len(parts))
        print('  完成，%s，耗时 %.1fs' % ('%.2f GB' % (os.path.getsize(out_path) / 1024 ** 3), time.time() - t0), flush=True)

    print('全部完成，总耗时 %.1fs' % (time.time() - t0))
    return 0


if __name__ == '__main__':
    sys.exit(main())

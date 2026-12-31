# -*- coding: utf-8 -*-
"""把一张图片（jpg/png）转成应用图标：网页/PWA 用 PNG（512/192/180）与 Windows 用多尺寸 app.ico。

用法：
    python make_icons.py                     # 默认读取 ..\\outputs\\图标.jpg
    python make_icons.py --src 我的图.jpg     # 指定图片
    python make_icons.py --src a.jpg --dry   # 只生成预览到 %TEMP%\\dhh_icon_preview，不覆盖项目图标

生成/覆盖：
    icons/icon-192.png  icons/icon-512.png  icons/apple-touch-icon.png
    music-pwa/icons/icon-192.png  icon-512.png  apple-touch-icon.png
    app.ico（16/24/32/48/64/128/256，供 PyInstaller --icon 用）
需要 Pillow（pip install pillow）。
"""
import argparse
import os
import sys

BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(BASE)
DEFAULT_SRC = os.path.join(ROOT, 'outputs', '图标.jpg')
PNG_SIZES = [('icon-512.png', 512), ('icon-192.png', 192), ('apple-touch-icon.png', 180)]
ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]


def square_crop(im, focus=0.42):
    """裁出正方形：宽度取满，纵向以 focus 为视觉中心（0=顶部，1=底部）。"""
    w, h = im.size
    side = min(w, h)
    left = (w - side) // 2
    if h > side:
        top = int(round(h * focus - side / 2))
        top = max(0, min(h - side, top))
    else:
        top = 0
    return im.crop((left, top, left + side, top + side))


def make(src, out_dirs, ico_path, focus=0.40, zoom=1.0, preview=None):
    from PIL import Image

    im = Image.open(src)
    if im.mode not in ('RGB', 'RGBA'):
        im = im.convert('RGB')
    crop = square_crop(im, focus)
    if zoom and zoom != 1.0:
        # zoom>1 表示裁得更紧（取中心区域放大）
        side = max(32, int(round(crop.size[0] / zoom)))
        left = (crop.size[0] - side) // 2
        top = (crop.size[1] - side) // 2
        crop = crop.crop((left, top, left + side, top + side))

    written = []
    if preview:
        os.makedirs(preview, exist_ok=True)
        p = os.path.join(preview, 'icon-512.png')
        crop.resize((512, 512), Image.LANCZOS).save(p)
        written.append(p)
        # 圆角 + 圆形预览，模拟手机主屏/任务栏观感
        from PIL import ImageDraw
        mask = Image.new('L', (512, 512), 0)
        ImageDraw.Draw(mask).ellipse((0, 0, 511, 511), fill=255)
        bg = Image.new('RGB', (512, 512), (11, 14, 23))
        bg.paste(crop.resize((512, 512), Image.LANCZOS), (0, 0), mask)
        p2 = os.path.join(preview, 'icon-512-round.png')
        bg.save(p2)
        written.append(p2)

    for d in out_dirs:
        os.makedirs(d, exist_ok=True)
        for name, size in PNG_SIZES:
            crop.resize((size, size), Image.LANCZOS).save(os.path.join(d, name), optimize=True)
            written.append(os.path.join(d, name))

    if ico_path:
        os.makedirs(os.path.dirname(ico_path), exist_ok=True)
        big = crop.resize((256, 256), Image.LANCZOS)
        # 以 256 为基准，Pillow 一次写入全部尺寸
        big.save(ico_path, format='ICO', sizes=[(s, s) for s in ICO_SIZES])
        written.append(ico_path)
    return written, crop.size


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', default=DEFAULT_SRC)
    ap.add_argument('--focus', type=float, default=0.40, help='纵向视觉中心 0~1（默认 0.40）')
    ap.add_argument('--zoom', type=float, default=1.0, help='>1 裁得更紧（默认 1.0）')
    ap.add_argument('--dry', action='store_true', help='只在 %TEMP%\\dhh_icon_preview 出预览')
    args = ap.parse_args()
    if not os.path.isfile(args.src):
        raise SystemExit('找不到图片：' + args.src)
    preview_dir = None
    if args.dry:
        preview_dir = os.path.join(os.environ.get('TEMP', BASE), 'dhh_icon_preview')
        written, size = make(args.src, [], None, args.focus, args.zoom, preview_dir)
    else:
        written, size = make(
            args.src,
            [os.path.join(BASE, 'icons'), os.path.join(BASE, 'music-pwa', 'icons')],
            os.path.join(BASE, 'app.ico'),
            args.focus, args.zoom, None,
        )
    print('源图：', args.src, '| 裁切尺寸：', size)
    for p in written:
        print('  ->', p)


if __name__ == '__main__':
    main()

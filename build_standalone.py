# -*- coding: utf-8 -*-
"""把完整便携资源附加到桌面启动器，生成真正的单文件 exe。"""
import hashlib
import os
import shutil
import tempfile
import zipfile

BASE = os.path.dirname(os.path.abspath(__file__))
OUT_ROOT = os.path.normpath(os.path.join(BASE, '..', 'outputs'))
STAGE = os.path.join(os.environ.get('TEMP', BASE), 'dhh_build', 'stage', '大杂烩音乐播放器')
BASE_EXE = os.path.join(OUT_ROOT, '大杂烩音乐播放器.exe')
OUT_EXE = os.path.join(OUT_ROOT, '大杂烩音乐播放器_单文件版.exe')
TRAILER = b'DHH_PAYLOAD_SHA256='


def main():
    if not os.path.isfile(os.path.join(STAGE, 'server.py')):
        raise SystemExit('未找到便携打包目录，请先运行 build_dist.py：' + STAGE)
    if not os.path.isfile(BASE_EXE):
        raise SystemExit('未找到桌面启动器，请先运行 build_desktop.py：' + BASE_EXE)
    os.makedirs(OUT_ROOT, exist_ok=True)
    fd, payload = tempfile.mkstemp(prefix='dhh_payload_', suffix='.zip')
    os.close(fd)
    try:
        count = 0
        with zipfile.ZipFile(payload, 'w', zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as zf:
            for dp, _, fns in os.walk(STAGE):
                for fn in sorted(fns):
                    full = os.path.join(dp, fn)
                    arc = os.path.relpath(full, os.path.dirname(STAGE)).replace('\\', '/')
                    if arc.endswith('/大杂烩音乐播放器.exe'):
                        continue
                    zf.write(full, arc)
                    count += 1
        h = hashlib.sha256()
        with open(payload, 'rb') as fp:
            for block in iter(lambda: fp.read(1024 * 1024), b''):
                h.update(block)
        digest = h.hexdigest().encode('ascii')
        shutil.copyfile(BASE_EXE, OUT_EXE)
        with open(OUT_EXE, 'ab') as out, open(payload, 'rb') as src:
            shutil.copyfileobj(src, out, 1024 * 1024)
            out.write(b'\n' + TRAILER + digest + b'\n')
        print('单文件版构建完成：', OUT_EXE)
        print('资源文件：', count, '| 体积：%.1f MB' % (os.path.getsize(OUT_EXE) / 1048576))
        print('资源包 SHA256：', digest.decode('ascii'))
    finally:
        try:
            os.remove(payload)
        except OSError:
            pass


if __name__ == '__main__':
    main()

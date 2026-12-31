# -*- coding: utf-8 -*-
"""构建 Windows 桌面启动器 exe（依赖同目录便携包内的 runtime 与资源）。"""
import os
import subprocess
import sys

BASE = os.path.dirname(os.path.abspath(__file__))
OUT_ROOT = os.path.normpath(os.path.join(BASE, '..', 'outputs'))
EXE_PATH = os.path.join(OUT_ROOT, '大杂烩音乐播放器.exe')
ICON_PATH = os.path.join(BASE, 'app.ico')  # 由 make_icons.py 从图片生成
PYINSTALLER = os.path.join(BASE, '.venv', 'Scripts', 'python.exe')


def main():
    os.makedirs(OUT_ROOT, exist_ok=True)
    if not os.path.isfile(PYINSTALLER):
        raise SystemExit('未找到项目虚拟环境 Python：' + PYINSTALLER)
    cmd = [
        PYINSTALLER,
        '-m', 'PyInstaller',
        '--noconfirm',
        '--clean',
        '--onefile',
        '--noconsole',
        '--name', '大杂烩音乐播放器',
        '--distpath', OUT_ROOT,
        '--workpath', os.path.join(os.environ.get('TEMP', BASE), 'dhh_pyinstaller'),
        '--specpath', os.path.join(os.environ.get('TEMP', BASE), 'dhh_pyinstaller'),
        '--icon', ICON_PATH,
        os.path.join(BASE, 'desktop_app.py'),
    ]
    if not os.path.isfile(ICON_PATH):
        raise SystemExit('未找到图标文件（先运行 python make_icons.py 生成）：' + ICON_PATH)
    subprocess.run(cmd, cwd=BASE, check=True)
    if not os.path.isfile(EXE_PATH):
        raise SystemExit('构建结束但未找到 exe：' + EXE_PATH)
    print('桌面程序构建完成：', EXE_PATH)
    print('体积：%.1f MB' % (os.path.getsize(EXE_PATH) / 1048576))


if __name__ == '__main__':
    main()

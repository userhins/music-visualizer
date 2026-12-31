# -*- coding: utf-8 -*-
"""Windows 桌面启动器：启动便携服务并用 Edge/Chrome 应用窗口打开页面。

配合便携目录使用：
  python desktop_app.py
  大杂烩音乐播放器.exe
  大杂烩音乐播放器.exe --self-test
"""
import ctypes
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
import webbrowser
import zipfile

EXE_DIR = os.path.dirname(os.path.abspath(sys.executable if getattr(sys, 'frozen', False) else __file__))
BASE = EXE_DIR
DATA_ROOT = ''      # 单文件版的数据目录（用户配置 / 音乐库 / 解压出来的程序文件）
PAYLOAD_TRAILER = b'DHH_PAYLOAD_SHA256='
PORT = int(os.environ.get('DHH_PORT') or '8765')
URL = 'http://127.0.0.1:%d' % PORT
NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
CODE_FILES = ('server.py', 'config.py', 'meta.py', 'cover_fetch.py', 'dl_worker.py', 'fx_setup.py',
              'subtitle_overlay.py', 'qr_mini.py', 'index.html', 'app.js', 'style.css', 'fx.js', 'lx_sandbox.js', 'pinyin_map.json')


def payload_digest():
    """读取单文件 exe 尾部标记，避免每次启动都计算数百 MB 的哈希。"""
    try:
        with open(sys.executable, 'rb') as fp:
            fp.seek(max(0, os.path.getsize(sys.executable) - 256))
            tail = fp.read()
        m = re.search(rb'DHH_PAYLOAD_SHA256=([0-9a-f]{64})\s*$', tail)
        return m.group(1).decode('ascii') if m else ''
    except OSError:
        return ''


def code_sig(base):
    """当前程序代码指纹（与 server.py 的 code_sig 算法一致）。"""
    h = hashlib.sha256()
    for fn in CODE_FILES:
        try:
            with open(os.path.join(base, fn), 'rb') as fp:
                data = fp.read()
        except OSError:
            continue
        h.update(fn.encode('utf-8'))
        h.update(len(data).to_bytes(8, 'big'))
        h.update(data)
    return h.hexdigest()[:16]


# ---------------- 结束旧版服务 / 进程（升级单文件版时释放解压目录） ----------------

def _normcase(p):
    return os.path.normcase(os.path.normpath(p))


def _within(path, root):
    if not path or not root:
        return False
    p = _normcase(path)
    r = _normcase(root)
    return p == r or p.startswith(r.rstrip('\\/') + os.sep)


class _PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ('dwSize', ctypes.c_ulong),
        ('cntUsage', ctypes.c_ulong),
        ('th32ProcessID', ctypes.c_ulong),
        ('th32DefaultHeapID', ctypes.c_void_p),
        ('th32ModuleID', ctypes.c_ulong),
        ('cntThreads', ctypes.c_ulong),
        ('th32ParentProcessID', ctypes.c_ulong),
        ('pcPriClassBase', ctypes.c_long),
        ('dwFlags', ctypes.c_ulong),
        ('szExeFile', ctypes.c_wchar * 260),
    ]


def _proc_image_path(pid):
    """进程可执行文件完整路径（无权访问时返回空字符串）。"""
    try:
        k32 = ctypes.windll.kernel32
        h = k32.OpenProcess(0x1000, False, int(pid))   # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return ''
        try:
            buf = ctypes.create_unicode_buffer(1024)
            size = ctypes.c_ulong(1024)
            if k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                return buf.value
            return ''
        finally:
            k32.CloseHandle(h)
    except Exception:
        return ''


def _python_pids():
    """列出系统中的 python.exe / pythonw.exe 进程 (pid, 可执行文件路径)。"""
    out = []
    if os.name != 'nt':
        return out
    try:
        k32 = ctypes.windll.kernel32
        snap = k32.CreateToolhelp32Snapshot(0x2, 0)   # TH32CS_SNAPPROCESS
        if not snap or snap == -1:
            return out
        try:
            pe = _PROCESSENTRY32W()
            pe.dwSize = ctypes.sizeof(_PROCESSENTRY32W)
            ok = k32.Process32FirstW(snap, ctypes.byref(pe))
            while ok:
                name = (pe.szExeFile or '').lower()
                if name in ('python.exe', 'pythonw.exe'):
                    pid = int(pe.th32ProcessID)
                    if pid:
                        out.append((pid, _proc_image_path(pid)))
                ok = k32.Process32NextW(snap, ctypes.byref(pe))
        finally:
            k32.CloseHandle(snap)
    except Exception:
        pass
    return out


def _kill_pids(pids):
    for pid in pids:
        try:
            k32 = ctypes.windll.kernel32
            h = k32.OpenProcess(0x0001, False, int(pid))   # PROCESS_TERMINATE
            if h:
                try:
                    k32.TerminateProcess(h, 1)
                finally:
                    k32.CloseHandle(h)
        except Exception:
            pass


def _kill_runtime_processes(roots):
    """结束从指定程序目录运行的 Python 服务/下载 worker（只动 python 进程，不动其它程序）。"""
    if not roots:
        return
    me = os.getpid()
    pids = []
    for pid, img in _python_pids():
        if pid == me or not img:
            continue
        for r in roots:
            if r and _within(img, r):
                pids.append(pid)
                break
    _kill_pids(pids)


def _runtime_roots():
    """可能仍有旧版进程在运行的目录列表。"""
    if DATA_ROOT:
        roots = []
        try:
            for name in os.listdir(DATA_ROOT):
                low = name.lower()
                if low == 'app' or low.startswith('app-'):
                    p = os.path.join(DATA_ROOT, name)
                    if os.path.isdir(p):
                        roots.append(p)
        except OSError:
            pass
        return roots
    return [EXE_DIR]


def _api_shutdown(port):
    """请求正在运行的服务优雅退出（新版支持；旧版返回 404）。"""
    try:
        req = urllib.request.Request(
            'http://127.0.0.1:%d/api/shutdown' % port, data=b'{}',
            headers={'Content-Type': 'application/json'}, method='POST')
        with urllib.request.urlopen(req, timeout=1.5) as r:
            data = json.loads(r.read().decode('utf-8', errors='replace') or '{}')
        return bool(data.get('ok'))
    except Exception:
        return False


def _wait_port_closed(port, timeout):
    end = time.time() + timeout
    while time.time() < end:
        if not port_open(port):
            return True
        time.sleep(0.15)
    return not port_open(port)


def _stop_running_server(port, roots):
    """停掉正在运行的旧服务：先尝试优雅退出，超时或旧版不支持时结束其 Python 进程。
    返回端口是否已释放。"""
    if not port_open(port):
        return True
    if _api_shutdown(port) and _wait_port_closed(port, 5):
        return True
    _kill_runtime_processes(roots)
    if _wait_port_closed(port, 4):
        return True
    # 兼容：端口上的服务可能是刚启动的版本，再请求一次优雅退出
    if _api_shutdown(port) and _wait_port_closed(port, 3):
        return True
    _kill_runtime_processes(roots)
    return not port_open(port)


def _running_sig(port):
    """正在运行的服务返回的代码指纹（旧版没有 /api/version 时返回空字符串）。"""
    try:
        with urllib.request.urlopen('http://127.0.0.1:%d/api/version' % port, timeout=1.0) as r:
            data = json.loads(r.read().decode('utf-8', errors='replace') or '{}')
        return str(data.get('sig') or '')
    except Exception:
        return ''


# ---------------- 单文件版资源释放与升级 ----------------

def _dir_digest(d):
    try:
        with open(os.path.join(d, '.payload_sha256'), 'r', encoding='ascii') as fp:
            return fp.read().strip()
    except OSError:
        return ''


def _valid_app(d, digest):
    return _dir_digest(d) == digest and os.path.isfile(os.path.join(d, 'server.py'))


def _cleanup_old_apps(data_root, keep):
    """清理旧版本解压目录（被占用的跳过，留待下次启动再清）。"""
    keep = _normcase(keep)
    try:
        for name in os.listdir(data_root):
            low = name.lower()
            if not (low.startswith('.old-') or (low.startswith('app-') and low != 'app')):
                continue
            p = os.path.join(data_root, name)
            if _normcase(p) == keep or not os.path.isdir(p):
                continue
            shutil.rmtree(p, ignore_errors=True)
    except OSError:
        pass


def _prev_program_config(data_root):
    """数据目录下现有程序目录（app / app-*）里最新的 config.json 内容（保留用户手改过的路径配置）。"""
    best, best_t = {}, -1.0
    try:
        names = os.listdir(data_root)
    except OSError:
        return best
    for name in names:
        if name != 'app' and not name.startswith('app-'):
            continue
        p = os.path.join(data_root, name, 'config.json')
        try:
            t = os.path.getmtime(p)
        except OSError:
            continue
        if t > best_t and os.path.isfile(p):
            try:
                with open(p, 'r', encoding='utf-8') as fp:
                    data = json.load(fp)
            except Exception:
                continue
            if isinstance(data, dict):
                best, best_t = data, t
    return best


def _merge_payload_config(builtin, prev, data_root):
    """新版本内置 config.json 与旧版用户配置合并：旧配置优先（不覆盖用户手改的路径）；
    music_folder 为空或是打包自带相对路径 '音乐库' 时，指向数据根目录的 音乐库（升级不丢）。"""
    merged = dict(builtin) if isinstance(builtin, dict) else {}
    if isinstance(prev, dict):
        merged.update(prev)
    mf = str(merged.get('music_folder') or '').strip()
    if not mf or not os.path.isabs(mf):
        merged['music_folder'] = os.path.join(data_root, '音乐库')
    return merged


def _extract_payload(data_root, digest):
    """把单文件 exe 内置资源解压到临时目录，返回 (临时目录, 资源目录)。"""
    temp_root = os.path.join(data_root, '.extract-%d' % os.getpid())
    if os.path.isdir(temp_root):
        shutil.rmtree(temp_root, ignore_errors=True)
    os.makedirs(temp_root)
    try:
        with zipfile.ZipFile(sys.executable, 'r') as zf:
            zf.extractall(temp_root)
        staged = os.path.join(temp_root, '大杂烩音乐播放器')
        if not os.path.isfile(os.path.join(staged, 'server.py')):
            raise RuntimeError('内置资源包不完整。')
        cfg_path = os.path.join(staged, 'config.json')
        try:
            with open(cfg_path, 'r', encoding='utf-8') as fp:
                cfg = json.load(fp)
        except Exception:
            cfg = {}
        merged = _merge_payload_config(cfg, _prev_program_config(data_root), data_root)
        with open(cfg_path, 'w', encoding='utf-8') as fp:
            json.dump(merged, fp, ensure_ascii=False, indent=2)
        with open(os.path.join(staged, '.payload_sha256'), 'w', encoding='ascii') as fp:
            fp.write(digest)
        return temp_root, staged
    except Exception:
        shutil.rmtree(temp_root, ignore_errors=True)
        raise


def _install_staged(staged, app_dir, ver_dir, data_root):
    """把新解压的程序放进 app 目录；若旧目录被占用（例如旧版音效/其它程序还没退出），
    改用带版本号的目录 app-<sha8>，保证新版本仍能启动。返回最终使用的目录。"""
    old_dir = os.path.join(data_root, '.old-%d' % os.getpid())
    if os.path.isdir(old_dir):
        shutil.rmtree(old_dir, ignore_errors=True)
    if os.path.isdir(app_dir):
        moved = False
        for _ in range(4):
            try:
                os.replace(app_dir, old_dir)
                moved = True
                break
            except OSError:
                time.sleep(0.5)
        if moved:
            try:
                os.replace(staged, app_dir)
                shutil.rmtree(old_dir, ignore_errors=True)
                return app_dir
            except OSError:
                try:
                    if not os.path.isdir(app_dir) and os.path.isdir(old_dir):
                        os.replace(old_dir, app_dir)
                except OSError:
                    pass
    else:
        try:
            os.replace(staged, app_dir)
            return app_dir
        except OSError:
            pass
    # 旧目录无法替换：解压到版本目录（下次启动检测到它已是新版本会直接复用，不会重复解压）
    if os.path.isdir(ver_dir):
        shutil.rmtree(ver_dir, ignore_errors=True)
    try:
        os.replace(staged, ver_dir)
    except OSError:
        shutil.copytree(staged, ver_dir)
    return ver_dir


def _migrate_cover_cache(data_root):
    """旧版本把封面缓存放在 app/covers 里（升级替换 app 目录会丢）；新版本改放到数据根目录 covers/。
    升级前把旧目录里已抓取 / 在线封面（album_* / online_*）与失败记录复制到新位置，避免重复联网抓取。"""
    dst = os.path.join(data_root, 'covers')
    if os.path.isdir(dst):
        return
    srcs = [os.path.join(data_root, 'app', 'covers')]
    try:
        for name in os.listdir(data_root):
            if name.startswith('app-'):
                srcs.append(os.path.join(data_root, name, 'covers'))
    except OSError:
        pass
    files = []
    for src in srcs:
        if not os.path.isdir(src):
            continue
        try:
            for fn in os.listdir(src):
                if fn.startswith(('album_', 'online_')) or fn == 'cover_state.json':
                    files.append(os.path.join(src, fn))
        except OSError:
            pass
    if not files:
        return
    try:
        os.makedirs(dst, exist_ok=True)
        for fp in files:
            target = os.path.join(dst, os.path.basename(fp))
            if not os.path.exists(target):
                shutil.copy2(fp, target)
    except OSError:
        pass


def ensure_base():
    """便携目录优先；单文件版释放内置资源到用户数据目录，并在版本变化时自动升级。"""
    global BASE, DATA_ROOT
    if os.path.isfile(os.path.join(EXE_DIR, 'server.py')):
        BASE = EXE_DIR
        DATA_ROOT = ''
        return BASE
    digest = payload_digest()
    if not getattr(sys, 'frozen', False) or not digest:
        raise RuntimeError('未找到便携资源。请把 exe 放在完整便携目录中，或使用单文件版 exe。')

    data_root = os.environ.get('DHH_DATA_DIR') or os.path.join(
        os.environ.get('LOCALAPPDATA', os.path.expanduser('~')), '大杂烩音乐播放器')
    DATA_ROOT = data_root
    app_dir = os.path.join(data_root, 'app')
    ver_dir = os.path.join(data_root, 'app-' + digest[:8])
    # 已经是当前版本：直接复用（app 优先，其次版本目录）
    if _valid_app(app_dir, digest):
        BASE = app_dir
        _cleanup_old_apps(data_root, app_dir)
        return BASE
    if _valid_app(ver_dir, digest):
        BASE = ver_dir
        _cleanup_old_apps(data_root, ver_dir)
        return BASE

    # 需要安装新版本：先停掉正在运行的旧服务并清掉它的残留进程，释放旧程序目录
    os.makedirs(data_root, exist_ok=True)
    roots = _runtime_roots() + [app_dir]
    _stop_running_server(PORT, roots)
    _kill_runtime_processes(roots)
    _migrate_cover_cache(data_root)
    temp_root, staged = _extract_payload(data_root, digest)
    try:
        BASE = _install_staged(staged, app_dir, ver_dir, data_root)
    finally:
        shutil.rmtree(temp_root, ignore_errors=True)
    _cleanup_old_apps(data_root, BASE)
    return BASE


def port_open(port):
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=0.4):
            return True
    except OSError:
        return False


def wait_ready(port, proc=None, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        if proc is not None and proc.poll() is not None:
            return False
        try:
            with urllib.request.urlopen('http://127.0.0.1:%d/api/tracks' % port, timeout=0.8) as r:
                if r.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(0.25)
    return False


def find_python():
    candidates = [
        os.path.join(BASE, 'runtime', 'python', 'python.exe'),
        os.path.join(BASE, '.venv', 'Scripts', 'python.exe'),
    ]
    for p in candidates:
        if os.path.isfile(p):
            return p
    return shutil.which('python') or shutil.which('python3') or ''


def find_browser():
    candidates = [
        r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
        r'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
        r'C:\Program Files\Google\Chrome\Application\chrome.exe',
        r'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
    ]
    for p in candidates:
        if os.path.isfile(p):
            return p
    return ''


def show_error(message):
    try:
        ctypes.windll.user32.MessageBoxW(0, message, '大杂烩音乐播放器', 0x10)
    except Exception:
        print(message)


def main():
    server_proc = None
    self_test = '--self-test' in sys.argv[1:]
    try:
        ensure_base()
        sig = code_sig(BASE)
        # 端口上已有服务：同版本直接复用；旧版本先停掉，再启动当前版本
        need_start = not (port_open(PORT) and _running_sig(PORT) == sig)
        if need_start:
            if port_open(PORT):
                if not _stop_running_server(PORT, _runtime_roots()):
                    show_error('检测到旧版本服务仍在运行且无法自动关闭。\n'
                               '请先关闭已打开的音乐播放器窗口，或结束占用 %d 端口的进程后再启动。' % PORT)
                    return 5
            py = find_python()
            server_py = os.path.join(BASE, 'server.py')
            if not py or not os.path.isfile(server_py):
                show_error('未找到 Python 运行时或 server.py，请保持便携目录完整。')
                return 2
            env = os.environ.copy()
            env['DHH_PORT'] = str(PORT)
            if DATA_ROOT:
                env['DHH_DATA_DIR'] = DATA_ROOT
            if getattr(sys, 'frozen', False):
                env['DHH_EXE_PATH'] = sys.executable   # 供页面「一键删除」时把启动器 exe 一并清理
            server_proc = subprocess.Popen(
                [py, server_py], cwd=BASE, env=env,
                creationflags=NO_WINDOW, close_fds=True)
        if not wait_ready(PORT, server_proc):
            show_error('音乐播放器服务启动失败，请检查 8765 端口或运行 启动.bat 查看详情。')
            return 3

        if self_test:
            with urllib.request.urlopen(URL + '/api/tracks', timeout=3) as r:
                if r.status != 200:
                    return 4
            return 0

        browser = find_browser()
        if browser:
            subprocess.Popen([browser, '--app=' + URL], close_fds=True)
        else:
            webbrowser.open(URL)
        return 0
    finally:
        # 自测必须清理它启动的服务；正常模式保留服务，确保关闭窗口后下载仍能继续。
        if self_test and server_proc is not None and server_proc.poll() is None:
            server_proc.terminate()
            try:
                server_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server_proc.kill()


if __name__ == '__main__':
    sys.exit(main())

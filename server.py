# -*- coding: utf-8 -*-
"""大杂烩 · 可视化音乐播放界面（本地服务 + PotPlayer 驱动）

启动：python server.py
浏览器打开 http://127.0.0.1:8765
音频解析/播放全部交由 PotPlayer64.exe 完成，本服务仅提供歌单、封面与调度。
"""
import os
import re
import sys
import json
import time
import glob
import random
import hashlib
import base64
import ctypes
import subprocess
import threading
import shutil
import socket
import ipaddress
import tempfile
import uuid
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs, unquote
import urllib.request
import urllib.error
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from collections import deque

BASE = os.path.dirname(os.path.abspath(__file__))
if BASE not in sys.path:
    sys.path.insert(0, BASE)   # 嵌入版 Python 的 ._pth 不会自动加脚本目录

import config
import meta
import cover_fetch
try:
    from qr_mini import qr_svg as _qr_svg   # 纯标准库二维码生成（手机访问弹窗展示扫码地址）
except Exception:
    _qr_svg = None

MUSIC_FOLDER = config.MUSIC_FOLDER
LYRIC_FOLDER = config.LYRIC_FOLDER
IMAGE_DIR = config.IMAGE_DIR   # 按歌手名存放的兜底封面
EXTRA_PATHS = list(config.EXTRA_PATHS)   # 引用目录/文件：原地读取，不复制
USER_CONFIG_PATH = config.USER_CONFIG_PATH
CATALOG_PATH = os.path.join(BASE, 'catalog.json')
COVER_DIR = config.COVER_DIR
POTPLAYER = config.POTPLAYER
SOURCE_DIR = config.SOURCE_DIR
NODE_EXE = config.NODE_EXE
FXSOUND_EXE = config.FXSOUND_EXE
FXSOUND_INSTALLER = config.FXSOUND_INSTALLER
FXSOUND_STATUS = config.FXSOUND_STATUS
fx_lock = threading.Lock()   # FxSound 命令行串行化，避免并发写 status.json 混乱
FX_SETUP_SCRIPT = os.path.join(BASE, 'fx_setup.py')
FX_SETUP_STATE = os.path.join(tempfile.gettempdir(), 'dhh_fx_setup_state.json')
FX_SETUP_STALE = 300   # 秒：安装状态超过这个时间视为已中断
DL_WORKER = os.path.join(BASE, 'dl_worker.py')
DL_PYTHON = sys.executable          # 搜索/下载 worker 只用标准库，直接用当前解释器（含嵌入版）
LX_SANDBOX = os.path.join(BASE, 'lx_sandbox.js')
DL_STATE_PATH = os.path.join(BASE, 'dl_state.json')
PORT = config.PORT
LAN_ACCESS = bool(getattr(config, 'LAN_ACCESS', True))   # 是否允许局域网（手机）访问

# 只允许电脑本机调用的接口（手机/局域网访问返回 403）：会操作电脑文件系统、系统进程或外部程序
LAN_LOCAL_ONLY = frozenset((
    '/api/shutdown', '/api/uninstall', '/api/uninstall/plan', '/api/tracks/delete', '/api/storage',
    '/api/play', '/api/open', '/api/control', '/api/library/pick', '/api/library/refs',
    '/api/library/refs/remove', '/api/lyric/pick', '/api/fx/launch', '/api/fx/setup', '/api/fx/control',
))


def _lan_ips():
    """本机局域网 IPv4 地址（默认路由网卡优先，过滤回环与链路本地地址）"""
    ips = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(('10.255.255.255', 1))
            ip = s.getsockname()[0]
        finally:
            s.close()
        if ip and not ip.startswith('127.'):
            ips.append(ip)
    except Exception:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip not in ips and not ip.startswith('127.'):
                ips.append(ip)
    except Exception:
        pass
    return [ip for ip in ips if not ip.startswith('169.254.')]


def _is_loopback_client(handler):
    """请求是否来自本机（127.0.0.1 / ::1）"""
    client = (handler.client_address[0] if handler.client_address else '') or ''
    try:
        return ipaddress.ip_address(client.split('%')[0]).is_loopback
    except ValueError:
        return client == 'localhost'


def lan_payload():
    """手机访问信息：局域网地址列表 + 首个地址的二维码 SVG（手机扫码直接打开）"""
    ips = _lan_ips()
    urls = ['http://%s:%d' % (ip, PORT) for ip in ips]
    qr = ''
    if urls and _qr_svg:
        try:
            qr = _qr_svg(urls[0])
        except Exception:
            qr = ''
    try:
        host = socket.gethostname()
    except Exception:
        host = ''
    return {'ok': True, 'enabled': bool(LAN_ACCESS), 'port': PORT, 'ips': ips, 'urls': urls,
            'qr_svg': qr, 'hostname': host}

for _d in (MUSIC_FOLDER, LYRIC_FOLDER, COVER_DIR):
    try:
        os.makedirs(_d, exist_ok=True)
    except OSError:
        pass

tracks = []
track_by_id = {}
track_by_file = {}   # 文件名(小写) -> 曲目，音频按文件名定位，避免 id 排序偏移错位
track_by_base = {}   # 纯文件名(小写) -> 曲目（不含 @hash/ 引用前缀），合集种子兼容用
lyrics = {}          # 曲名(小写) -> 歌词文本
current_id = None
play_history = []
lock = threading.Lock()
catalog_lock = threading.RLock()   # 歌单重扫/刷新互斥
dl_lock = threading.RLock()
search_proc = None   # 正在运行的搜索 worker 进程（与下载任务互不阻塞）
DL_WORK_DIR = os.path.join(BASE, '_dlwork')
DL_JOB_PREFIX = 'job_'      # 每个下载任务一个进度文件：_dlwork/job_<id>.json
dl_jobs = {}         # job_id -> {'proc': Popen, 'job_file': path, 'created': ts, 'cancelled': bool}
MAX_DL_JOBS = 8      # 同时进行的下载任务上限（每个任务内部还会并发下载多首）
KEEP_DL_JOBS = 12    # 保留的历史任务记录数
_library_sig = None  # 上次扫描时音乐库的轻量指纹，用于发现外部拷入/删除
# 移出歌单的歌曲清单（保存在数据根目录）：只隐藏不删文件，可随时恢复
HIDDEN_PATH = os.path.join(os.path.dirname(USER_CONFIG_PATH) or BASE, 'playlist_hidden.json')
hidden_lock = threading.RLock()

# Windows 媒体键
VK_MEDIA_NEXT_TRACK = 0xB0
VK_MEDIA_PREV_TRACK = 0xB1
VK_MEDIA_STOP = 0xB2
VK_MEDIA_PLAY_PAUSE = 0xB3
KEYEVENTF_KEYUP = 0x0002


def _library_stamp():
    """音乐库轻量指纹：音频文件数 + 最新修改时间（发现外部拷入/删除/替换文件）"""
    cnt, newest = 0, 0
    try:
        with os.scandir(MUSIC_FOLDER) as it:
            for e in it:
                try:
                    if not e.is_file():
                        continue
                    if os.path.splitext(e.name)[1].lower() not in meta.AUDIO_EXTS:
                        continue
                    cnt += 1
                    m = e.stat().st_mtime_ns
                    if m > newest:
                        newest = m
                except OSError:
                    pass
    except OSError:
        pass
    return (cnt, newest)


def _norm_ref(path):
    """规范化用户选择的路径（去引号/展开变量/绝对化）"""
    if not path:
        return ''
    try:
        p = str(path).strip().strip('"').strip("'")
        p = os.path.expandvars(os.path.expanduser(p))
        return os.path.normpath(os.path.abspath(p))
    except Exception:
        return ''


def _is_within(path, root):
    """path 是否位于 root 目录之内（含相等）"""
    try:
        p = os.path.normcase(os.path.normpath(path))
        r = os.path.normcase(os.path.normpath(root))
        return p == r or p.startswith(r.rstrip('\\/') + os.sep)
    except Exception:
        return False


def _walk_audio(base, max_depth=8):
    """递归收集目录内支持的音频文件（排序稳定，跳过隐藏/系统目录）"""
    out = []
    skip = {'$RECYCLE.BIN', 'System Volume Information', '.git', '__pycache__'}
    try:
        for root, dirs, files in os.walk(base):
            depth = root[len(base):].count(os.sep)
            if depth >= max_depth:
                dirs[:] = []
            else:
                dirs[:] = sorted(d for d in dirs if not d.startswith('.') and d not in skip)
            for fn in sorted(files):
                if os.path.splitext(fn)[1].lower() in meta.AUDIO_EXTS:
                    out.append(os.path.join(root, fn))
    except OSError:
        pass
    return out


def _ref_audio_files(ref):
    """一个引用项（文件夹或单个音频文件）对应的音频文件列表，只读取路径不复制文件"""
    try:
        if os.path.isfile(ref):
            return [ref] if os.path.splitext(ref)[1].lower() in meta.AUDIO_EXTS else []
        if os.path.isdir(ref):
            return _walk_audio(ref)
    except OSError:
        pass
    return []


_ref_stamp_cache = {'key': None, 't': 0.0, 'val': None}


def _invalidate_ref_stamp():
    _ref_stamp_cache['key'] = None
    _ref_stamp_cache['t'] = 0.0
    _ref_stamp_cache['val'] = None


def _ref_stamp(ref):
    files = _ref_audio_files(ref)
    newest = 0
    for p in files:
        try:
            m = os.stat(p).st_mtime_ns
            if m > newest:
                newest = m
        except OSError:
            pass
    return [len(files), newest]


def _refs_stamp(refs, force=False):
    """引用目录指纹列表：[[路径, 音频数, 最新修改时间], ...]；结果缓存 15 秒避免频繁遍历"""
    key = tuple(refs)
    now = time.time()
    if (not force and _ref_stamp_cache['key'] == key
            and now - _ref_stamp_cache['t'] < 15 and _ref_stamp_cache['val'] is not None):
        return _ref_stamp_cache['val']
    val = [[r] + _ref_stamp(r) for r in refs]
    _ref_stamp_cache['key'] = key
    _ref_stamp_cache['t'] = now
    _ref_stamp_cache['val'] = val
    return val


def catalog_inputs(force_refs=False):
    """歌单是否过期的判断依据：音乐库指纹 + 每个引用项的指纹"""
    return {'lib': list(_library_stamp()), 'refs': _refs_stamp(EXTRA_PATHS, force=force_refs)}


def _scan_library_tracks():
    """扫描音乐库 + 所有引用目录/文件，合并为一份歌单。
    音乐库曲目 file=文件名；引用曲目 file=@hash/文件名（绝对路径稳定映射，不同目录同名也不冲突）。"""
    out = []
    seen = set()
    lib_tracks = meta.scan_folder(MUSIC_FOLDER, COVER_DIR)
    for t in lib_tracks:
        seen.add(((t.get('name') or t.get('file')).lower(), t.get('size')))
    out.extend(lib_tracks)
    next_id = (max((t['id'] for t in lib_tracks), default=0) + 1)
    for ref in EXTRA_PATHS:
        files = _ref_audio_files(ref)
        if not files:
            continue
        h = hashlib.md5(ref.lower().encode('utf-8')).hexdigest()[:6]
        part = meta.scan_files(files, COVER_DIR, id_start=next_id,
                               cover_prefix='r%s_' % h, file_prefix='@%s/' % h, ref_root=ref)
        for t in part:
            key = ((t.get('name') or t.get('file')).lower(), t.get('size'))
            if key in seen:      # 与音乐库或其它引用重复的同一首歌只保留一份
                continue
            seen.add(key)
            out.append(t)
        next_id += len(part)
    # 清理本程序生成的、已不再使用的旧封面缓存（保留 album_ 开头的专辑封面图）
    used = {os.path.basename(t.get('cover') or '') for t in out if t.get('cover')}
    gen_pat = re.compile(r'^(?:r[0-9a-f]{6}_)?\d{4}\.(?:jpg|png)$', re.I)
    try:
        for fn in os.listdir(COVER_DIR):
            if fn not in used and gen_pat.match(fn):
                fp = os.path.join(COVER_DIR, fn)
                if os.path.isfile(fp):
                    os.remove(fp)
    except OSError:
        pass
    return out


def _rebind_paths(ts):
    """校验并修正曲目路径：库内曲目按当前音乐库目录兜底重拼；引用曲目保持绝对路径。
    所有音频文件都存在才返回 True。"""
    ok = True
    for t in ts:
        p = t.get('path') or ''
        if not (p and os.path.isfile(p)):
            alt = ''
            if not t.get('ref'):
                alt = os.path.join(MUSIC_FOLDER, t.get('name') or t.get('file', ''))
            if alt and os.path.isfile(alt):
                p = alt
                t['path'] = p
            else:
                ok = False
        if not t.get('name'):
            t['name'] = os.path.basename(p or t.get('file') or '')
    return ok


def load_catalog(force=False):
    """加载或重建歌单缓存（音乐库 + 引用目录；引用目录只读取原始位置）。
    缓存始终保存完整扫描结果，再按 playlist_hidden.json 过滤移出歌单的歌曲，
    这样移出/恢复不需要重扫文件，移动缓存目录后按文件名+大小也能继续匹配。"""
    global tracks, track_by_id, track_by_file, track_by_base, lyrics, _library_sig
    with catalog_lock:
        inputs = catalog_inputs(force_refs=True)
        roots = [MUSIC_FOLDER] + list(EXTRA_PATHS)
        loaded = False
        all_tracks = []
        if not force and os.path.exists(CATALOG_PATH):
            try:
                with open(CATALOG_PATH, 'r', encoding='utf-8') as fp:
                    data = json.load(fp)
                if (data.get('v') == 2 and data.get('roots') == roots
                        and data.get('inputs') == inputs and data.get('tracks')):
                    cached = data['tracks']
                    if not _rebind_paths(cached):
                        raise ValueError('曲目文件缺失，重新扫描')
                    all_tracks = cached
                    print('已从缓存加载歌单:', len(all_tracks), '首')
                    loaded = True
                else:
                    raise ValueError('歌单来源或文件变化，重新扫描')
            except Exception as e:
                print('缓存失效:', e)
        if not loaded:
            print('正在扫描歌单...')
            all_tracks = _scan_library_tracks()
            try:
                with open(CATALOG_PATH, 'w', encoding='utf-8') as fp:
                    json.dump({'v': 2, 'roots': roots, 'inputs': inputs,
                               'updated': time.time(), 'tracks': all_tracks},
                              fp, ensure_ascii=False)
            except Exception as e:
                print('写入歌单缓存失败:', e)
            print('扫描完成并缓存:', len(all_tracks), '首（其中引用目录 %d 首）'
                  % sum(1 for t in all_tracks if t.get('ref')))
        tracks = _apply_hidden(all_tracks)
        hidden_n = len(all_tracks) - len(tracks)
        if hidden_n:
            print('已按「移出歌单」清单隐藏:', hidden_n, '首')
        track_by_id = {t['id']: t for t in tracks}
        track_by_file = {t['file'].lower(): t for t in tracks}
        track_by_base = {(t.get('name') or os.path.basename(t.get('file') or '')).lower(): t for t in tracks}
        apply_album_covers()      # 先用已抓取并缓存的网络专辑封面回填
        apply_singer_covers()     # 仍无封面的再用歌手图兜底
        enqueue_missing_covers()  # 其余缺封面的交给后台线程首次联网抓取
        # 加载音乐库同名 .lrc 歌词（引用目录的歌词按需实时读取同目录同名文件）
        lyrics = {}
        for p in glob.glob(os.path.join(MUSIC_FOLDER, '*.lrc')):
            try:
                with open(p, 'r', encoding='utf-8', errors='replace') as fp:
                    lyrics[os.path.splitext(os.path.basename(p))[0].lower()] = fp.read()
            except Exception:
                pass
        _library_sig = inputs


refresh_lib_last = [0.0]


def refresh_library_if_changed():
    """音乐库或引用目录被外部改动（拷入/删除/替换歌曲文件）时自动重扫，无需重启或手动导入。"""
    now = time.time()
    if now - refresh_lib_last[0] < 1.5:
        return False
    refresh_lib_last[0] = now
    with dl_lock:
        busy_dl = any(j['proc'].poll() is None for j in dl_jobs.values())
    if busy_dl:
        return False   # 下载写盘过程中不重扫，避免把写了一半的文件收进歌单
    if catalog_inputs() == _library_sig:
        return False
    try:
        load_catalog(force=True)
        return True
    except Exception as e:
        print('自动重扫歌单失败:', e)
        return False


def _track_abs(t):
    """返回曲目当前有效的绝对路径（缓存路径失效时按当前音乐库目录兜底）"""
    p = t.get('path') or ''
    if p and os.path.isfile(p):
        return p
    if t.get('ref'):
        return None
    alt = os.path.join(MUSIC_FOLDER, t.get('name') or t.get('file', ''))
    return alt if os.path.isfile(alt) else None


# ---------------- 歌单歌曲：移出歌单（隐藏，不删文件）/ 恢复 / 删除本地文件 ----------------
def _track_key(t):
    """歌单曲目稳定标识：引用曲目按文件绝对路径；音乐库曲目按 文件名+大小（更改缓存目录后仍能匹配）"""
    if t.get('ref'):
        p = os.path.normcase(os.path.normpath(os.path.abspath(t.get('path') or '')))
        return 'p:' + p
    return 'f:%s|%d' % (str(t.get('file') or t.get('name') or '').lower(), int(t.get('size') or 0))


def _read_hidden():
    with hidden_lock:
        try:
            with open(HIDDEN_PATH, 'r', encoding='utf-8') as fp:
                data = json.load(fp)
        except Exception:
            return {}
        items = data.get('items') if isinstance(data, dict) else None
        if not isinstance(items, dict):
            return {}
        return {str(k): v for k, v in items.items() if isinstance(v, dict)}


def _write_hidden(items):
    with hidden_lock:
        return _write_json_atomic(HIDDEN_PATH, {'v': 1, 'updated': time.time(), 'items': items})


def _apply_hidden(ts):
    hidden = _read_hidden()
    if not hidden:
        return list(ts)
    return [t for t in ts if _track_key(t) not in hidden]


def playlist_hidden_items():
    items = list(_read_hidden().values())
    items.sort(key=lambda x: -(float(x.get('at') or 0)))
    return items


def _find_track_by_body(body):
    if not isinstance(body, dict):
        return None
    tid = body.get('id')
    t = None
    if tid is not None:
        try:
            t = track_by_id.get(int(tid))
        except (TypeError, ValueError):
            t = None
    if t is None:
        f = str(body.get('file') or '').lower()
        if f:
            t = track_by_file.get(f)
    return t


def _sync_all_collection_from_tracks():
    """让自动合集「我的歌单」跟随当前歌单（移出/恢复/删除歌曲后同步），自建合集原样保留"""
    global collections_cache, collections_auto_n
    try:
        with collections_lock:
            data = load_collections()
            if not any(c.get('id') == 'all' for c in (data.get('collections') or [])):
                return
            keep = _collections_keep_custom(data)
            new = {'version': 1, 'updated': time.time(),
                   'collections': build_collections_from_tracks(tracks) + keep}
            if _write_collections_locked(new):
                collections_cache = new
                collections_auto_n = -1
    except Exception as e:
        print('同步「我的歌单」合集失败:', e)


def playlist_remove(body):
    """把一首歌移出歌单（文件保留在磁盘，记录到 playlist_hidden.json，可在设置里恢复）"""
    t = _find_track_by_body(body)
    if not t:
        return {'error': '未找到这首歌（可能已被移出歌单或删除）'}
    key = _track_key(t)
    hidden = _read_hidden()
    hidden[key] = {
        'key': key,
        'title': t.get('title') or t.get('name') or '',
        'artist': t.get('artist') or '',
        'album': t.get('album') or '',
        'file': t.get('file') or '',
        'name': t.get('name') or '',
        'path': t.get('path') or '',
        'size': int(t.get('size') or 0),
        'at': time.time(),
    }
    if not _write_hidden(hidden):
        return {'error': '保存失败：无法写入数据目录（%s）' % HIDDEN_PATH}
    load_catalog()
    _sync_all_collection_from_tracks()
    return {'ok': True, 'key': key, 'title': hidden[key]['title'], 'hidden': len(hidden),
            'count': len(tracks), 'message': '已移出歌单（文件保留在原位置）'}


def playlist_restore(body):
    """恢复被移出歌单的歌曲：按 key 或全部恢复"""
    body = body if isinstance(body, dict) else {}
    hidden = _read_hidden()
    if body.get('all'):
        n, hidden = len(hidden), {}
    else:
        keys = body.get('keys') if isinstance(body.get('keys'), list) else [body.get('key')]
        n = 0
        for k in keys or []:
            k = str(k or '')
            if k in hidden:
                del hidden[k]
                n += 1
    if not n:
        return {'ok': True, 'restored': 0, 'hidden': len(hidden), 'count': len(tracks)}
    if not _write_hidden(hidden):
        return {'error': '保存失败：无法写入数据目录（%s）' % HIDDEN_PATH}
    load_catalog()
    _sync_all_collection_from_tracks()
    return {'ok': True, 'restored': n, 'hidden': len(hidden), 'count': len(tracks)}


def _delete_scope_ok(t, p):
    """删除本地歌曲的安全范围：只允许音乐库内的曲目、或位于已读取文件夹/单曲引用里的文件"""
    try:
        if os.path.splitext(p)[1].lower() not in meta.AUDIO_EXTS:
            return False
    except Exception:
        return False
    if not t.get('ref'):
        lib = os.path.normcase(os.path.abspath(MUSIC_FOLDER))
        return os.path.normcase(os.path.dirname(os.path.abspath(p))) == lib
    try:
        np_ = os.path.normcase(os.path.abspath(p))
    except Exception:
        return False
    for r in list(EXTRA_PATHS) + [t.get('ref') or '']:
        if not r:
            continue
        try:
            if os.path.isdir(r) and _is_within(p, r):
                return True
            if os.path.isfile(r) and os.path.normcase(os.path.abspath(r)) == np_:
                return True
        except OSError:
            pass
    return False


def delete_local_track(body):
    """删除本地歌曲文件（从读取的文件夹 / 音乐库中删除），并从歌单与自动合集移除。
    可选 collection_id：同时把这首歌从该自建合集里移除。"""
    global EXTRA_PATHS
    t = _find_track_by_body(body)
    if not t:
        return {'error': '未找到这首歌（可能已被移出歌单或删除）'}
    p = _track_abs(t)
    if not p or not os.path.isfile(p):
        return {'error': '本地文件不存在或已被移动，无需再删除'}
    if not _delete_scope_ok(t, p):
        return {'error': '出于安全考虑，只能删除音乐库或已读取文件夹里的歌曲文件'}
    title = t.get('title') or t.get('name') or ''
    key = _track_key(t)
    last_err = None
    for _i in range(6):
        try:
            os.remove(p)
            last_err = None
            break
        except FileNotFoundError:
            last_err = None
            break
        except PermissionError as e:
            last_err = e
            time.sleep(0.15)
        except OSError as e:
            return {'error': '删除文件失败：%s' % e}
    if last_err is not None:
        return {'error': '文件正在被占用（可能正在播放），请先暂停或切换到其它歌曲后再试'}
    # 单曲引用：文件被删后引用已失效，顺手从读取位置里移除
    removed_ref = False
    ref = t.get('ref') or ''
    if ref:
        try:
            if os.path.normcase(os.path.abspath(ref)) == os.path.normcase(os.path.abspath(p)):
                before = len(EXTRA_PATHS)
                EXTRA_PATHS = [r for r in EXTRA_PATHS
                               if os.path.normcase(os.path.abspath(r)) != os.path.normcase(os.path.abspath(ref))]
                if len(EXTRA_PATHS) != before:
                    removed_ref = True
                    _invalidate_ref_stamp()
                    _save_user_storage()
        except Exception:
            pass
    # 已隐藏列表里同一首歌的记录也清掉（文件已不存在）
    hidden = _read_hidden()
    if key in hidden:
        hidden.pop(key, None)
        _write_hidden(hidden)
    try:
        load_catalog(force=True)
    except Exception as e:
        return {'error': '文件已删除，但刷新歌单失败：%s' % e}
    _sync_all_collection_from_tracks()
    coll_removed = False
    cid = str(body.get('collection_id') or '')
    if cid:
        rc = remove_song_from_collection(cid, song={
            'title': title, 'artist': t.get('artist') or '', 'album': t.get('album') or '',
            'duration': t.get('duration') or 0, 'file': t.get('file') or ''})
        coll_removed = bool(rc.get('ok'))
    return {'ok': True, 'title': title, 'path': p, 'name': os.path.basename(p),
            'count': len(tracks), 'hidden': len(_read_hidden()),
            'removed_ref': removed_ref, 'collection_removed': coll_removed}


def _cover_kind(t):
    """当前封面来源：embed 歌曲内嵌 / album 网络抓取并缓存 / singer 歌手图兜底 / '' 无"""
    c = t.get('cover') or ''
    if not c:
        return ''
    if c.startswith('/covers/album_'):
        return 'album'
    if c.startswith('/covers/'):
        return 'embed'
    if c.startswith('/images/'):
        return 'singer'
    return ''


def _album_cover_stem(t):
    """按曲目稳定标识（file）生成专辑封面缓存名，重扫 / 重启 / 升级后依然命中"""
    return 'album_' + hashlib.md5((t.get('file') or '').lower().encode('utf-8')).hexdigest()[:12]


def _album_cover_file(t):
    stem = _album_cover_stem(t)
    for ext in ('.jpg', '.png'):
        fn = stem + ext
        if os.path.isfile(os.path.join(COVER_DIR, fn)):
            return fn
    return ''


def apply_album_covers():
    """给无内嵌封面的曲目，回填网络抓取并缓存的专辑封面（covers/album_<md5(file)>.jpg|png）。
    封面首次由后台线程联网抓取落盘，之后每次加载歌单直接命中本地缓存，不再联网。"""
    n = 0
    for t in tracks:
        if t.get('cover'):
            continue
        fn = _album_cover_file(t)
        if fn:
            t['cover'] = '/covers/' + fn
            n += 1
    if n:
        print('按专辑封面缓存回填:', n, '首')


def apply_singer_covers():
    """给仍无封面的曲目，按歌手名匹配 音乐库/images 下的歌手图兜底。
    图片按歌手名命名（如 孙燕姿.jpg / 陈奕迅.png），artist 包含该歌手名即命中。
    动态在加载歌单时回填，不改动 catalog.json，重启/重扫后自动生效。"""
    if not os.path.isdir(IMAGE_DIR):
        return
    imgs = []
    for p in glob.glob(os.path.join(IMAGE_DIR, '*')):
        if os.path.splitext(p)[1].lower() in ('.jpg', '.jpeg', '.png', '.webp', '.bmp'):
            name = os.path.basename(p)
            singer = os.path.splitext(name)[0].strip()
            if singer:
                imgs.append((singer, name))
    # 长歌手名优先，避免短名误命中
    imgs.sort(key=lambda x: -len(x[0]))
    n = 0
    for t in tracks:
        if t.get('cover'):
            continue
        artist = (t.get('artist') or '').strip()
        if not artist:
            continue
        for singer, name in imgs:
            if singer in artist or artist in singer:
                t['cover'] = '/images/' + name
                n += 1
                break
    if n:
        print('按歌手名回填封面:', n, '首')


# ---------- 网络专辑封面抓取：后台线程按顺序抓取缺封面的曲目，结果落在 covers/ 目录 ----------
#   · 本地曲目：covers/album_<md5(file)>.jpg|png  （加载歌单时 apply_album_covers 直接命中）
#   · 在线播放：covers/online_<md5(歌名|歌手)>.jpg|png
#   · 没搜到的记入 covers/cover_state.json（miss），TTL 内不再重复联网；网络异常不记失败
COVER_STATE_PATH = os.path.join(COVER_DIR, 'cover_state.json')
COVER_MISS_TTL = 7 * 86400            # 没搜到的本地曲目：7 天后重置，再试一次
ONLINE_COVER_MISS_TTL = 3 * 86400     # 没搜到的在线歌曲：3 天后重置
COVER_STATE_MAX = 4000
cover_state_lock = threading.RLock()
_cover_state_cache = None
cover_cond = threading.Condition()
cover_queue = deque()      # 待抓取曲目 file（小写）
cover_queued = set()       # 队列 + 正在抓取的曲目，避免重复入队
cover_current = ['']       # 正在抓取的曲目（空串表示空闲）
cover_worker_started = False
cover_rev = 0              # 封面映射版本号：每次有曲目封面更新 +1
cover_fetched = 0          # 本次服务启动后新抓取并落盘的封面数


def _cover_state():
    """封面失败缓存（{miss: 本地曲目hash -> 时间戳, omiss: 在线歌曲hash -> 时间戳}）"""
    global _cover_state_cache
    with cover_state_lock:
        if _cover_state_cache is None:
            st = {'miss': {}, 'omiss': {}}
            try:
                with open(COVER_STATE_PATH, 'r', encoding='utf-8') as fp:
                    d = json.load(fp)
                if isinstance(d, dict):
                    st = {'miss': dict(d.get('miss') or {}), 'omiss': dict(d.get('omiss') or {})}
            except Exception:
                pass
            _cover_state_cache = st
        return _cover_state_cache


def _save_cover_state():
    with cover_state_lock:
        st = _cover_state_cache or {'miss': {}, 'omiss': {}}
        now = time.time()
        for kind, ttl in (('miss', COVER_MISS_TTL), ('omiss', ONLINE_COVER_MISS_TTL)):
            d = st.get(kind) or {}
            fresh = {a: b for a, b in d.items() if isinstance(b, (int, float)) and now - b < ttl * 2}
            if len(fresh) > COVER_STATE_MAX:
                fresh = dict(sorted(fresh.items(), key=lambda kv: -kv[1])[:COVER_STATE_MAX])
            st[kind] = fresh
        try:
            tmp = COVER_STATE_PATH + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as fp:
                json.dump(st, fp, ensure_ascii=False)
            os.replace(tmp, COVER_STATE_PATH)
        except OSError:
            pass


def _cover_missed(kind, key, ttl):
    ts = (_cover_state().get(kind) or {}).get(key)
    return bool(ts and time.time() - ts < ttl)


def _record_cover_miss(kind, key):
    with cover_state_lock:
        _cover_state().setdefault(kind, {})[key] = time.time()
    _save_cover_state()


def _set_track_cover_file(key, fn):
    """新封面落盘后同步到内存曲目（内嵌封面不动），并递增版本号通知前端"""
    global cover_rev
    url = '/covers/' + fn
    changed = False
    for t in tracks:
        if (t.get('file') or '').lower() == key and _cover_kind(t) != 'embed':
            if t.get('cover') != url:
                t['cover'] = url
                changed = True
    if changed:
        cover_rev += 1


def _fetch_one_cover(key, force=False):
    """抓取一首本地曲目的封面：成功写 covers/album_<hash>.<ext>，没搜到记 miss。
    返回 ok 成功(含本来就有缓存) / miss 没搜到 / net 网络异常 / skip 无歌名或曲目不存在 / err 写盘失败"""
    global cover_fetched
    t = track_by_file.get(key)
    if not t:
        return 'skip'
    h = hashlib.md5(key.encode('utf-8')).hexdigest()[:12]
    fn = _album_cover_file(t)
    if fn:
        _set_track_cover_file(key, fn)
        return 'ok'
    title = (t.get('title') or '').strip()
    artist = (t.get('artist') or '').strip()
    if not title:
        return 'skip'
    try:
        got = cover_fetch.find_cover(title, artist, t.get('album') or '', t.get('duration') or 0)
    except cover_fetch.CoverNetError:
        return 'net'      # 网络异常：不记失败，下次启动 / 重扫再试
    if not got:
        _record_cover_miss('miss', h)
        return 'miss'
    ext = got.get('ext') if got.get('ext') in ('jpg', 'png') else 'jpg'
    fn = 'album_%s.%s' % (h, ext)
    tmp = os.path.join(COVER_DIR, fn + '.tmp.%d' % threading.get_ident())
    try:
        os.makedirs(COVER_DIR, exist_ok=True)
        with open(tmp, 'wb') as fp:
            fp.write(got['bytes'])
        os.replace(tmp, os.path.join(COVER_DIR, fn))
    except OSError as e:
        print('写入封面缓存失败:', e)
        return 'err'
    with cover_state_lock:
        (_cover_state().get('miss') or {}).pop(h, None)
    _save_cover_state()
    _set_track_cover_file(key, fn)
    cover_fetched += 1
    print('封面已缓存: %s - %s -> %s（%s, %dKB）' % (title, artist, fn, got.get('provider'), len(got['bytes']) // 1024))
    return 'ok'


def _cover_worker():
    while True:
        with cover_cond:
            while not cover_queue:
                cover_cond.wait(30)
            key = cover_queue.popleft()
            cover_current[0] = key
        try:
            _fetch_one_cover(key)
        except Exception as e:
            print('抓取封面出错:', e)
        finally:
            with cover_cond:
                cover_current[0] = ''
                cover_queued.discard(key)
        time.sleep(0.2)


def enqueue_missing_covers():
    """把缺封面（无内嵌、无缓存、不在失败 TTL 内）的曲目加入后台抓取队列"""
    global cover_worker_started
    try:
        os.makedirs(COVER_DIR, exist_ok=True)
    except OSError:
        return
    added = 0
    with cover_cond:
        for t in list(tracks):
            if _cover_kind(t) in ('embed', 'album'):
                continue
            key = (t.get('file') or '').lower()
            if not key or key in cover_queued:
                continue
            h = hashlib.md5(key.encode('utf-8')).hexdigest()[:12]
            if _cover_missed('miss', h, COVER_MISS_TTL):
                continue
            cover_queue.append(key)
            cover_queued.add(key)
            added += 1
        if cover_queue and not cover_worker_started:
            cover_worker_started = True
            threading.Thread(target=_cover_worker, name='cover-fetch', daemon=True).start()
        if added:
            cover_cond.notify_all()
    if added:
        print('后台抓取专辑封面: %d 首待处理' % added)


# ---------- 一键抓取缺失封面：手动任务，顺序抓取全部缺封面歌曲并统计「抓到 / 未找到」 ----------
cover_task_lock = threading.Lock()
cover_task = {'running': False, 'total': 0, 'done': 0, 'ok': 0, 'miss': 0, 'failed': 0,
              'current': '', 'started': 0.0, 'finished': 0.0, 'message': ''}


def missing_cover_keys():
    """当前仍缺封面（无内嵌封面、无网络专辑封面缓存）且有歌名的曲目 file（小写）列表"""
    out, seen = [], set()
    for t in list(tracks):
        if _cover_kind(t) in ('embed', 'album'):
            continue
        key = (t.get('file') or '').lower()
        if not key or key in seen or not (t.get('title') or '').strip():
            continue
        seen.add(key)
        out.append(key)
    return out


def _cover_task_worker(keys):
    try:
        for i, key in enumerate(keys):
            with cover_task_lock:
                if not cover_task['running']:
                    break
                t = track_by_file.get(key)
                cover_task['current'] = (t.get('title') or '') if t else ''
            # 自动后台线程可能正好在抓同一首：等它结束再判断（已抓到则直接算成功）
            for _ in range(75):
                with cover_cond:
                    cur = cover_current[0]
                if cur != key:
                    break
                time.sleep(0.2)
            t = track_by_file.get(key)
            if t and _cover_kind(t) == 'album':
                res = 'ok'
            else:
                res = _fetch_one_cover(key, force=True)
            with cover_task_lock:
                cover_task['done'] = i + 1
                cover_task['current'] = ''
                if res == 'ok':
                    cover_task['ok'] += 1
                elif res == 'net':
                    cover_task['failed'] += 1
                else:
                    cover_task['miss'] += 1
            time.sleep(0.12)
    except Exception as e:
        with cover_task_lock:
            cover_task['message'] = 'error: %s' % e
    finally:
        with cover_task_lock:
            cover_task['running'] = False
            cover_task['current'] = ''
            cover_task['finished'] = time.time()
            if not cover_task.get('message') or cover_task.get('message') == 'running':
                cover_task['message'] = 'done'
        with cover_cond:
            for k in keys:
                cover_queued.discard(k)


def start_cover_fetch():
    """一键抓取缺失封面：忽略失败冷却，顺序重试所有没封面的歌；返回任务初始状态"""
    with cover_task_lock:
        if cover_task['running']:
            return dict(cover_task, started_now=False)
        keys = missing_cover_keys()
        if not keys:
            return {'running': False, 'total': 0, 'done': 0, 'ok': 0, 'miss': 0, 'failed': 0,
                    'current': '', 'started': 0.0, 'finished': 0.0,
                    'message': '所有歌曲都已有封面', 'started_now': False}
        key_set = set(keys)
        with cover_cond:
            # 从自动队列里摘掉这些歌交给手动任务，并占用 queued 防止自动线程重复入队
            keep = deque(k for k in cover_queue if k not in key_set)
            cover_queue.clear()
            cover_queue.extend(keep)
            for k in keys:
                cover_queued.add(k)
        cover_task.update({'running': True, 'total': len(keys), 'done': 0, 'ok': 0, 'miss': 0,
                           'failed': 0, 'current': '', 'started': time.time(), 'finished': 0.0,
                           'message': 'running'})
        init = dict(cover_task)
    threading.Thread(target=_cover_task_worker, args=(keys,), name='cover-task', daemon=True).start()
    return dict(init, started_now=True)


def cover_status():
    """前端轮询：自动抓取队列剩余数、缺封面数量、一键抓取任务进度、已缓存的专辑封面映射"""
    with cover_cond:
        pending = len(cover_queue) + (1 if cover_current[0] else 0)
    covers = {}
    missing = 0
    for t in tracks:
        kind = _cover_kind(t)
        if kind == 'album':
            covers[t.get('file') or ''] = t.get('cover') or ''
        elif kind != 'embed' and (t.get('title') or '').strip():
            missing += 1
    with cover_task_lock:
        task = dict(cover_task)
    return {'pending': pending, 'rev': cover_rev, 'fetched': cover_fetched,
            'total': len(tracks), 'missing': missing, 'task': task, 'covers': covers}


def online_cover(title, artist, album=''):
    """在线播放歌曲的封面：抓取后缓存在 covers/online_<hash>.jpg|png，再次播同一首歌直接命中"""
    title = str(title or '').strip()
    artist = str(artist or '').strip()
    album = str(album or '').strip()
    if not title:
        return ''
    h = hashlib.md5(('%s|%s' % (_norm_text(title), _norm_text(artist))).encode('utf-8')).hexdigest()[:12]
    for ext in ('jpg', 'png'):
        fn = 'online_%s.%s' % (h, ext)
        if os.path.isfile(os.path.join(COVER_DIR, fn)):
            return '/covers/' + fn
    if _cover_missed('omiss', h, ONLINE_COVER_MISS_TTL):
        return ''
    try:
        os.makedirs(COVER_DIR, exist_ok=True)
    except OSError:
        pass
    try:
        got = cover_fetch.find_cover(title, artist, album)
    except cover_fetch.CoverNetError:
        return ''
    if not got:
        _record_cover_miss('omiss', h)
        return ''
    ext = got.get('ext') if got.get('ext') in ('jpg', 'png') else 'jpg'
    fn = 'online_%s.%s' % (h, ext)
    try:
        tmp = os.path.join(COVER_DIR, fn + '.tmp.%d' % threading.get_ident())
        with open(tmp, 'wb') as fp:
            fp.write(got['bytes'])
        os.replace(tmp, os.path.join(COVER_DIR, fn))
    except OSError:
        return ''
    print('在线封面已缓存: %s - %s -> %s（%s, %dKB）' % (title, artist, fn, got.get('provider'), len(got['bytes']) // 1024))
    return '/covers/' + fn


def send_media_key(vk):
    """发送全局多媒体按键（PotPlayer 默认响应）"""
    try:
        user32 = ctypes.windll.user32
        user32.keybd_event(vk, 0, 0, 0)
        time.sleep(0.05)
        user32.keybd_event(vk, 0, KEYEVENTF_KEYUP, 0)
        return True
    except Exception:
        return False


def get_potplayer_status():
    """读取 PotPlayer 窗口标题，解析当前曲目与播放进度"""
    result = dict(running=False, title='', current=0, total=0)
    if sys.platform != 'win32':
        return result
    try:
        user32 = ctypes.windll.user32
        EnumWindowsProc = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
        found = []

        def cb(hwnd, lparam):
            if user32.IsWindowVisible(hwnd):
                length = user32.GetWindowTextLengthW(hwnd)
                if length > 0:
                    buf = ctypes.create_unicode_buffer(length + 1)
                    user32.GetWindowTextW(hwnd, buf, length + 1)
                    txt = buf.value
                    if 'PotPlayer' in txt:
                        found.append(txt)
            return True

        user32.EnumWindows(EnumWindowsProc(cb), 0)
        if not found:
            return result
        result['running'] = True
        title = found[0]
        result['title'] = title
        # 常见标题格式: "歌名 - PotPlayer (00:12/03:28)" 或 "歌名 - PotPlayer"
        m = re.search(r'(\d{1,2}):(\d{2})\s*/\s*(\d{1,2}):(\d{2})', title)
        if m:
            a, b, c, d = map(int, m.groups())
            result['current'] = a * 60 + b
            result['total'] = c * 60 + d
        return result
    except Exception:
        return result


def _read_json_retry(path, tries=3):
    """读取 JSON（worker 可能正在原子替换文件，失败时短暂重试）"""
    for i in range(tries):
        try:
            with open(path, 'r', encoding='utf-8') as fp:
                return json.load(fp)
        except FileNotFoundError:
            return None
        except Exception:
            if i == tries - 1:
                return None
            time.sleep(0.03)
    return None


def _write_json_atomic(path, obj):
    tmp = path + '.tmp'
    for i in range(4):
        try:
            with open(tmp, 'w', encoding='utf-8') as fp:
                json.dump(obj, fp, ensure_ascii=False)
            os.replace(tmp, path)
            return True
        except Exception:
            time.sleep(0.03)
    try:
        os.remove(tmp)
    except OSError:
        pass
    return False


def _job_file(jid):
    return os.path.join(DL_WORK_DIR, DL_JOB_PREFIX + jid + '.json')


def _job_cache_file(jid):
    return os.path.join(DL_WORK_DIR, 'cache_' + jid + '.json')


def _clean_job_files(jid):
    for p in (_job_cache_file(jid),):
        try:
            os.remove(p)
        except OSError:
            pass


def _list_job_ids():
    """按最近更新排序的任务 id 列表（最多 KEEP_DL_JOBS 个）"""
    out = []
    try:
        for fn in os.listdir(DL_WORK_DIR):
            if fn.startswith(DL_JOB_PREFIX) and fn.endswith('.json'):
                p = os.path.join(DL_WORK_DIR, fn)
                try:
                    out.append((os.path.getmtime(p), fn[len(DL_JOB_PREFIX):-5]))
                except OSError:
                    pass
    except OSError:
        pass
    out.sort(reverse=True)
    return [jid for _, jid in out]


def read_dl_status():
    """汇总搜索状态与所有下载任务状态，供前端并行展示/取消"""
    data = _read_json_retry(DL_STATE_PATH)
    search = (data.get('search') or {}) if isinstance(data, dict) else {}
    with dl_lock:
        search_running = search_proc is not None and search_proc.poll() is None
        active_ids = {jid for jid, j in dl_jobs.items() if j['proc'].poll() is None}
    jobs = []
    for jid in _list_job_ids()[:KEEP_DL_JOBS]:
        d = _read_json_retry(_job_file(jid))
        if not isinstance(d, dict):
            continue
        d['id'] = jid
        d['running'] = jid in active_ids
        if not d['running'] and d.get('status') == 'downloading' and jid not in dl_jobs:
            d['status'] = 'error'
            d['message'] = '任务已中断'
            d['pct'] = None
        jobs.append(d)
    jobs.sort(key=lambda x: x.get('created') or 0, reverse=True)
    return {'search': search, 'search_running': search_running, 'jobs': jobs,
            'active_jobs': len(active_ids), 'max_jobs': MAX_DL_JOBS}


def init_dl_jobs():
    """启动时清理：删掉上次异常退出留下的 .part 半成品，把未完成任务标记为中断，裁剪过旧记录"""
    try:
        os.makedirs(DL_WORK_DIR, exist_ok=True)
    except OSError:
        pass
    for p in glob.glob(os.path.join(MUSIC_FOLDER, '*.part')):
        try:
            os.remove(p)
        except OSError:
            pass
    # 启动时没有进行中的任务，清掉上次遗留的搜索结果快照
    for p in glob.glob(os.path.join(DL_WORK_DIR, 'cache_*.json')):
        try:
            os.remove(p)
        except OSError:
            pass
    ids = _list_job_ids()
    for jid in ids[:KEEP_DL_JOBS]:
        p = _job_file(jid)
        d = _read_json_retry(p)
        if isinstance(d, dict) and d.get('status') == 'downloading':
            d['status'] = 'error'
            d['message'] = '服务已重启，任务中断'
            d['pct'] = None
            d['updated'] = time.time()
            _write_json_atomic(p, d)
    for jid in ids[KEEP_DL_JOBS:]:
        try:
            os.remove(_job_file(jid))
        except OSError:
            pass
        _clean_job_files(jid)


_sources_cache = {'sig': '', 't': 0.0, 'data': None}


def list_sources(force=False):
    """列出音源目录里可用的洛雪音源（跑 lx_sandbox.js info，30 秒缓存）"""
    try:
        names = sorted(f for f in os.listdir(SOURCE_DIR) if f.lower().endswith('.js'))
    except OSError:
        names = []
    sig = '|'.join('%s:%s' % (f, int(os.path.getmtime(os.path.join(SOURCE_DIR, f)))) for f in names)
    now = time.time()
    if (not force and _sources_cache['data'] is not None
            and _sources_cache['sig'] == sig and now - _sources_cache['t'] < 30):
        return _sources_cache['data']
    info, err = None, ''
    try:
        env = os.environ.copy()
        env['DHH_SOURCES'] = SOURCE_DIR
        proc = subprocess.run([NODE_EXE, LX_SANDBOX, 'info'], capture_output=True, text=True,
                              encoding='utf-8', errors='replace', timeout=25, env=env, cwd=BASE)
        out = (proc.stdout or '').strip()
        if out:
            info = json.loads(out)
        else:
            err = (proc.stderr or '').strip()[:200] or '音源沙盒没有输出'
    except Exception as e:
        err = str(e)[:200]
    by = {}
    for s in ((info or {}).get('sources') or []):
        fn = s.get('fname') or ''
        if not fn:
            continue
        e = by.setdefault(fn, {'file': fn, 'label': os.path.splitext(fn)[0],
                               'actions': [], 'platforms': []})
        for a in (s.get('actions') or []):
            if a not in e['actions']:
                e['actions'].append(a)
        pl = s.get('name') or s.get('id') or ''
        if pl and pl not in e['platforms']:
            e['platforms'].append(pl)
    files = []
    for fn in sorted(by):
        e = by[fn]
        e['can_url'] = 'musicUrl' in e['actions']
        if e['can_url']:
            files.append(e)
    url_files = [f['file'] for f in files]
    defaults = [d for d in config.DEFAULT_SOURCES if d in url_files]
    if not defaults:
        defaults = url_files[:2]
    for f in files:
        f['default'] = f['file'] in defaults
    data = {'sources': files, 'default': defaults, 'source_dir': SOURCE_DIR, 'error': err,
            'quality_presets': config.QUALITY_PRESETS, 'default_quality': config.DEFAULT_QUALITY}
    _sources_cache.update(sig=sig, t=now, data=data)
    return data


def _open_worker_log():
    os.makedirs(DL_WORK_DIR, exist_ok=True)
    return open(os.path.join(DL_WORK_DIR, 'worker.log'), 'a', encoding='utf-8')


def _worker_env():
    """worker 子进程环境：把当前音乐库/缓存目录与音源目录传下去（界面里改过目录后下载仍写到新目录）"""
    env = os.environ.copy()
    env['DHH_MUSIC'] = MUSIC_FOLDER
    env['DHH_SOURCES'] = SOURCE_DIR
    return env


def start_search_worker(keyword):
    """启动搜索 worker（独立于下载任务，可边下载边搜索）"""
    global search_proc
    with dl_lock:
        if search_proc is not None and search_proc.poll() is None:
            return False, '正在搜索中，请稍候'
        if not os.path.isfile(DL_PYTHON):
            return False, '未找到内置 Python 运行时：' + DL_PYTHON
        # 清空旧状态，避免前端读到上一轮结果
        try:
            os.remove(DL_STATE_PATH)
        except OSError:
            pass
        log = _open_worker_log()
        proc = subprocess.Popen([DL_PYTHON, DL_WORKER, 'search', keyword],
                                stdout=log, stderr=subprocess.STDOUT, close_fds=True,
                                env=_worker_env())
        search_proc = proc
        pid = proc.pid

    def watcher():
        try:
            proc.wait()
        finally:
            try:
                log.close()
            except Exception:
                pass

    threading.Thread(target=watcher, daemon=True).start()
    return True, pid


def watch_download_job(jid, proc, log):
    """等待下载进程结束：异常退出时落盘错误状态；全部任务结束后重建歌单"""
    try:
        proc.wait()
    finally:
        try:
            log.close()
        except Exception:
            pass
    with dl_lock:
        job = dl_jobs.get(jid)
        cancelled = bool(job and job.get('cancelled'))
    if not cancelled:
        st = _read_json_retry(_job_file(jid))
        # 只有进程没来得及写最终状态（或仍停在 downloading）时才认为是异常退出；
        # worker 自己写入的 error（例如搜索结果过期）要保留原提示
        if not isinstance(st, dict) or st.get('status') == 'downloading':
            if not isinstance(st, dict):
                st = {'id': jid, 'items': [], 'files': []}
            st['status'] = 'error'
            st['message'] = '下载进程意外退出' + (
                '（退出码 %s）' % proc.returncode if proc.returncode not in (0, None) else '')
            st['pct'] = None
            st['updated'] = time.time()
            _write_json_atomic(_job_file(jid), st)
    _clean_job_files(jid)
    # 若还有别的任务在跑，先不重扫，由最后一个结束的任务负责重扫一次
    time.sleep(0.4)
    with dl_lock:
        others_running = any(j['proc'].poll() is None for j in dl_jobs.values())
    if not others_running:
        try:
            load_catalog(force=True)   # 下载完成后重建歌单（含封面/拼音索引/歌词）
        except Exception as e:
            print('下载后重建歌单失败:', e)


def prune_dl_jobs():
    """裁剪过旧的任务记录与内存条目"""
    with dl_lock:
        ids = _list_job_ids()
        keep = set(ids[:KEEP_DL_JOBS])
        for jid in ids[KEEP_DL_JOBS:]:
            try:
                os.remove(_job_file(jid))
            except OSError:
                pass
        gone = [jid for jid in list(dl_jobs)
                if jid not in keep and dl_jobs[jid]['proc'].poll() is not None]
        for jid in gone:
            dl_jobs.pop(jid, None)
            _clean_job_files(jid)


def start_download_job(keys, sources, qualities=None):
    """新建一个并行下载任务：每个任务独立进程 + 独立进度文件，可同时运行多个。
    qualities 为该任务锁定的音质档列表（从所选档起向下回退），不影响已在下载的任务。"""
    now = time.time()
    with dl_lock:
        if not os.path.isfile(DL_PYTHON):
            return False, '未找到内置 Python 运行时：' + DL_PYTHON
        active = sum(1 for j in dl_jobs.values() if j['proc'].poll() is None)
        if active >= MAX_DL_JOBS:
            return False, '同时进行的下载任务最多 %d 个，请等待完成或先取消部分任务' % MAX_DL_JOBS
        jid = '%x%02x' % (int(now * 1000) & 0xFFFFFFF, random.randrange(256))
        while jid in dl_jobs or os.path.exists(_job_file(jid)):
            jid = '%x%02x' % (int(now * 1000) & 0xFFFFFFF, random.randrange(256))
        items = []
        for i, k in enumerate(keys):
            title = str(k).split('|')[0] or '未命名'
            items.append({'idx': i + 1, 'key': str(k), 'title': title, 'artist': '',
                          'status': 'queued', 'pct': 0, 'message': '等待中'})
        state = {'id': jid, 'status': 'downloading', 'total': len(keys), 'done': 0, 'failed': 0,
                 'pct': 0, 'message': '准备下载 %d 首…' % len(keys), 'items': items,
                 'files': [], 'created': now, 'updated': now}
        jf = _job_file(jid)
        _write_json_atomic(jf, state)
        # 把当前搜索结果快照给这个任务：之后即使再搜索别的歌，也不会影响本任务
        cache_dst = _job_cache_file(jid)
        try:
            if os.path.isfile(os.path.join(DL_WORK_DIR, 'last_search.json')):
                shutil.copyfile(os.path.join(DL_WORK_DIR, 'last_search.json'), cache_dst)
        except OSError:
            pass
        log = _open_worker_log()
        cmd = [DL_PYTHON, DL_WORKER, 'download', json.dumps(keys, ensure_ascii=False),
               json.dumps(sources, ensure_ascii=False), jf, jid, cache_dst]
        if qualities:
            cmd.append(','.join(qualities))
        proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT, close_fds=True,
                                env=_worker_env())
        dl_jobs[jid] = {'proc': proc, 'job_file': jf, 'created': now, 'cancelled': False}
    threading.Thread(target=watch_download_job, args=(jid, proc, log), daemon=True).start()
    prune_dl_jobs()
    return True, jid


def cancel_download_job(jid):
    """取消下载：杀掉 worker 进程树（含音源 node 子进程），清理半成品，状态置为已取消"""
    with dl_lock:
        job = dl_jobs.get(jid)
        if not job or job['proc'].poll() is not None:
            st = _read_json_retry(_job_file(jid))
            if isinstance(st, dict) and st.get('status') in ('cancelled',):
                return True, '该任务已取消'
            return False, '任务已结束，无需取消'
        job['cancelled'] = True
        proc = job['proc']
    try:
        if os.name == 'nt':
            subprocess.run(['taskkill', '/F', '/T', '/PID', str(proc.pid)],
                           capture_output=True, timeout=10)
        else:
            proc.terminate()
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
    try:
        proc.wait(timeout=6)
    except Exception:
        pass
    # 清理这个任务下载中的半成品文件（worker 写入时命名为 <目标>.<jobid>.part）
    for p in glob.glob(os.path.join(MUSIC_FOLDER, '*.' + jid + '.part')):
        try:
            os.remove(p)
        except OSError:
            pass
    st = _read_json_retry(_job_file(jid))
    if not isinstance(st, dict):
        st = {'id': jid}
    st['id'] = jid
    st['status'] = 'cancelled'
    st['message'] = '已取消下载'
    st['pct'] = None
    st['running'] = False
    for it in (st.get('items') or []):
        if it.get('status') in ('queued', 'working'):
            it['status'] = 'cancelled'
            it['pct'] = None
            it['message'] = '已取消'
    st['updated'] = time.time()
    _write_json_atomic(_job_file(jid), st)
    _clean_job_files(jid)
    return True, jid


def dismiss_download_job(jid):
    """移除一条已结束的任务记录"""
    with dl_lock:
        job = dl_jobs.get(jid)
        if job and job['proc'].poll() is None:
            return False, '任务仍在进行中，请先取消'
        dl_jobs.pop(jid, None)
    try:
        os.remove(_job_file(jid))
    except OSError:
        pass
    _clean_job_files(jid)
    return True, jid


def launch_potplayer(paths):
    """调用 PotPlayer 打开指定文件（可多个构成连续播放队列）"""
    if not os.path.exists(POTPLAYER):
        raise FileNotFoundError('未找到 PotPlayer: ' + POTPLAYER)
    # 只把存在的文件传进去；限制队列长度避免命令行过长
    valid = [p for p in paths if os.path.isfile(p)][:120]
    if not valid:
        raise FileNotFoundError('没有可播放的文件')
    subprocess.Popen([POTPLAYER] + valid, close_fds=True)
    return len(valid)


# ---------------- FxSound：系统级音效增强，命令行调参 ----------------
# 官方 FxSound.exe 支持 --status（把当前状态写 JSON）、--power、--preset、
# --set_effect、--set_band_gain、--master_gain 等，全部作用于已运行的实例。
FX_ALLOWED_EFFECTS = {'fidelity', 'clarity', 'ambience', 'surround', 'dynamicboost', 'bass'}
FX_FLAG_KEYS = {'run_minimized', 'undo_preset', 'overwrite_preset', 'delete_preset'}
FX_ARG_KEYS = {
    'power', 'preset', 'set_effect', 'set_band_gain', 'set_band_freq',
    'master_gain', 'balance', 'volume_leveling', 'filter_q', 'num_bands',
    'output', 'view', 'save_preset', 'rename_preset',
} | FX_FLAG_KEYS


def _fx_run(args, timeout=8):
    """串行执行一条 FxSound 命令行，返回 (ok, err)"""
    if not os.path.isfile(FXSOUND_EXE):
        return False, '未找到 FxSound：' + FXSOUND_EXE
    try:
        subprocess.run([FXSOUND_EXE] + args, capture_output=True, timeout=timeout,
                       creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        return True, ''
    except subprocess.TimeoutExpired:
        return False, 'FxSound 命令超时'
    except Exception as e:
        return False, str(e)


def fx_driver_installed():
    """FxSound 虚拟声卡驱动是否已安装（服务已注册，且设备检查未报 not found/failed）"""
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r'SYSTEM\CurrentControlSet\Services\fxvad'):
            pass
    except Exception:
        return False
    apps_dir = os.path.join(os.path.dirname(FXSOUND_EXE), 'Apps')
    drv_tool = os.path.join(apps_dir, 'DfxSetupDrv.exe')
    if os.path.isfile(drv_tool):
        try:
            out = subprocess.check_output(
                [drv_tool, 'check'], cwd=apps_dir, timeout=6, stderr=subprocess.STDOUT,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            low = out.decode('utf-8', 'replace').lower()
            if 'not found' in low or 'failed' in low:
                return False
        except Exception:
            pass
    return True


def fx_read_setup_state():
    """读取驱动安装助手写出的进度文件（state: running / done / error）"""
    try:
        with open(FX_SETUP_STATE, 'r', encoding='utf-8') as fp:
            st = json.load(fp)
    except Exception:
        return None
    if not isinstance(st, dict):
        return None
    if st.get('state') == 'running' and time.time() - float(st.get('time') or 0) > FX_SETUP_STALE:
        st['state'] = 'error'
        st['msg'] = '安装超时或被中断，请点击重试'
    return {'state': st.get('state') or '', 'phase': st.get('phase') or '', 'msg': st.get('msg') or ''}


def fx_setup_start():
    """发起一次管理员驱动安装（由 fx_setup.py 弹 UAC 并执行），返回 (ok, msg, already)"""
    if fx_driver_installed():
        return True, '音效驱动已就绪', True
    if not os.path.isfile(FX_SETUP_SCRIPT):
        return False, '缺少音效驱动安装组件 fx_setup.py', False
    st = fx_read_setup_state()
    if st and st.get('state') == 'running':
        return True, '正在安装音效驱动', True
    try:
        with open(FX_SETUP_STATE, 'w', encoding='utf-8') as fp:
            json.dump({'state': 'running', 'phase': 'start',
                       'msg': '正在请求管理员权限，请在弹出的系统提示中点「是」…',
                       'time': time.time()}, fp, ensure_ascii=False)
    except Exception as e:
        return False, '无法写入安装状态：%s' % e, False
    cmd = [DL_PYTHON, FX_SETUP_SCRIPT, '--base', BASE, '--state', FX_SETUP_STATE]
    if os.path.isfile(FXSOUND_INSTALLER):
        cmd += ['--installer', FXSOUND_INSTALLER]
    try:
        subprocess.Popen(cmd, cwd=BASE, close_fds=True,
                         creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except Exception as e:
        return False, '启动安装助手失败：%s' % e, False
    return True, '正在准备音效驱动', False


def fx_status():
    """读 FxSound 当前状态：程序是否存在、驱动是否就绪、是否在运行、--status 快照、驱动安装进度"""
    base = {'installed': os.path.isfile(FXSOUND_EXE), 'driver': fx_driver_installed()}
    res = None
    with fx_lock:
        running = False
        try:
            out = subprocess.check_output(
                ['tasklist', '/FI', 'IMAGENAME eq FxSound.exe', '/FO', 'CSV', '/NH'],
                text=True, encoding='utf-8', errors='replace', timeout=5,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            running = 'FxSound.exe' in out
        except Exception:
            pass
        if not running:
            res = dict(base, running=False, state=None)
        else:
            # 删除旧 status.json 再触发 --status，确保读到的是本次最新快照
            try:
                if os.path.isfile(FXSOUND_STATUS):
                    os.remove(FXSOUND_STATUS)
            except OSError:
                pass
            ok, err = _fx_run(['--status'])
            if not ok:
                res = dict(base, running=True, state=None, error=err)
            else:
                state = None
                for _ in range(30):
                    if os.path.isfile(FXSOUND_STATUS):
                        try:
                            with open(FXSOUND_STATUS, 'r', encoding='utf-8', errors='replace') as fp:
                                state = json.load(fp)
                            if state:
                                break
                        except Exception:
                            pass
                    time.sleep(0.04)
                res = dict(base, running=True, state=state)
    setup = fx_read_setup_state()
    if setup and (setup['state'] in ('running', 'error') or not base['driver']):
        res['setup'] = setup
    return res


def fx_control(body):
    """白名单化前端参数，拼成 FxSound 命令行执行，再回读最新状态"""
    if not isinstance(body, dict):
        return False, '无效请求', None
    args = []
    for key, val in body.items():
        if key not in FX_ARG_KEYS or val is None:
            continue
        if key in FX_FLAG_KEYS:
            if val:
                args.append('--' + key)
            continue
        # subprocess 列表传参：这里不能手动加引号，否则引号会被当成值的一部分
        s = str(val).strip().replace('"', '')
        if not s:
            continue
        args.append('--%s=%s' % (key, s))
    if not args:
        return False, '没有可执行的参数', None
    with fx_lock:
        ok, err = _fx_run(args)
        if not ok:
            return False, err, None
        time.sleep(0.15)   # 等 FxSound 应用参数，避免紧接着的 --status 读到旧值
    return True, '', fx_status()


# ---------------- 在线播放：取直链 + 服务端代理流 ----------------
# 直链带防盗链 Referer/UA 且多为跨域，浏览器 <audio> 直连会被拒；
# 服务端按域名补齐请求头并转发 HTTP Range，让页内播放器能直接播、能拖进度。
online_tokens = {}    # token -> {'url':..., 'created': ts, 'hits': n}
online_lock = threading.RLock()

def _online_headers(url, with_referer=True):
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

def _online_get_url(music_info, qualities, sources=None, timeout=70):
    """调用 lx_sandbox.js url 取在线直链，返回 {url, source, quality} 或 None"""
    try:
        cmd = [NODE_EXE, LX_SANDBOX, 'url', json.dumps(music_info, ensure_ascii=False), ','.join(qualities)]
        if sources:
            cmd.append(','.join(sources))
        env = os.environ.copy()
        env['DHH_SOURCES'] = SOURCE_DIR
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8',
                              errors='replace', timeout=timeout, env=env, cwd=BASE)
        out = (proc.stdout or '').strip()
        if not out:
            return None
        arr = json.loads(out)
        for x in arr:
            if x.get('ok') and x.get('url'):
                return {'url': x['url'], 'source': x.get('fname', ''), 'quality': x.get('quality') or qualities[-1]}
    except Exception as e:
        print('[online_get_url] error:', e)
    return None

def _online_open(url, rng=None, with_referer=True):
    """打开上游直链；400/403/406 时去掉 Referer 重试一次"""
    h = _online_headers(url, with_referer)
    if rng:
        h['Range'] = rng
    req = urllib.request.Request(url, headers=h)
    try:
        return urllib.request.urlopen(req, timeout=30)
    except urllib.error.HTTPError as e:
        if with_referer and e.code in (400, 403, 406):
            return _online_open(url, rng, with_referer=False)
        raise

def _sniff_audio_type(head):
    """按文件头识别真实音频类型（上游常给 application/octet-stream）"""
    if head.startswith(b'fLaC'):
        return 'audio/flac'
    if head.startswith(b'OggS'):
        return 'audio/ogg'
    if head[:4] == b'RIFF' and head[8:12] == b'WAVE':
        return 'audio/wav'
    if len(head) > 8 and head[4:8] == b'ftyp':
        return 'audio/mp4'
    if head.startswith(b'ID3') or (len(head) > 1 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0):
        return 'audio/mpeg'
    return ''

def _online_content_type(url, ctype='', head=b''):
    sniffed = _sniff_audio_type(head)
    if sniffed:
        return sniffed
    ct = (ctype or '').lower().split(';')[0]
    if 'audio' in ct and 'octet-stream' not in ct:
        return ct
    path = urllib.parse.urlparse(url).path.lower()
    return {'.flac': 'audio/flac', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
            '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac'}.get(
                os.path.splitext(path)[1], 'audio/mpeg')

def stream_online_audio(handler, url, rng):
    """服务端代理转发在线音频流，支持 Range（浏览器拖进度必需）"""
    resp = None
    try:
        try:
            resp = _online_open(url, rng)
        except urllib.error.HTTPError as e:
            handler.send_response(e.code)
            handler.send_header('Content-Length', '0')
            handler.end_headers()
            return
        # 预读首块用于嗅探真实类型；只有从 0 开始的请求才嗅探文件头
        head = b''
        if not rng or rng.strip().startswith('bytes=0-'):
            try:
                head = resp.read(64)
            except Exception:
                head = b''
        ctype = _online_content_type(url, resp.headers.get('Content-Type'), head)
        status = resp.status or 200
        handler.send_response(status)
        handler.send_header('Content-Type', ctype)
        handler.send_header('Accept-Ranges', 'bytes')
        handler.send_header('Cache-Control', 'no-store')
        for key in ('Content-Range', 'Content-Length'):
            v = resp.headers.get(key)
            if v:
                handler.send_header(key, v)
        handler.end_headers()
        try:
            if head:
                handler.wfile.write(head)
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                handler.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass
    except Exception as e:
        print('[stream_online_audio] error:', e)
        try:
            handler.send_response(502)
            handler.send_header('Content-Length', '0')
            handler.end_headers()
        except Exception:
            pass
    finally:
        if resp is not None:
            try:
                resp.close()
            except Exception:
                pass

def prune_online_tokens():
    now = time.time()
    with online_lock:
        for tok, rec in list(online_tokens.items()):
            if now - rec['created'] > 3600:
                online_tokens.pop(tok, None)


# ---------- 在线歌词查询（在线播放时按 歌名+歌手 匹配同步歌词） ----------
# 数据源：LRCLIB（优先，带时间轴的同步歌词）→ 网易云歌词（兜底）；结果做内存缓存
LRCLIB_API = 'https://lrclib.net/api'
ONLINE_UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
             '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36')
online_lyric_cache = {}
online_lyric_lock = threading.Lock()
ONLINE_LYRIC_CACHE_MAX = 200


def _online_http_json(url, referer='', timeout=8):
    hdr = {'User-Agent': ONLINE_UA, 'Accept': 'application/json'}
    if referer:
        hdr['Referer'] = referer
        hdr['Origin'] = referer.rstrip('/')
    try:
        req = urllib.request.Request(url, headers=hdr)
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode('utf-8', 'replace'))
    except Exception:
        return None


def _norm_text(s):
    s = str(s or '').lower()
    s = re.sub(r'[\s\u3000]+', '', s)
    s = re.sub(r'[\(\)（）\[\]【】{}<>《》\-_/\\.,，。!！?？\'"“”‘’·~`@#$%^&*+=|:;；、]', '', s)
    return s


def _base_title(s):
    """去掉括号里的版本说明（Live / 伴奏 / 情绪过山车 等），仅用于宽松匹配"""
    t = re.sub(r'[\(（\[【\{].*?[\)）\]】\}]', ' ', str(s or ''))
    t = re.sub(r'\s+', ' ', t).strip()
    return t or str(s or '').strip()


def _artist_tokens(s):
    raw = str(s or '')
    parts = re.split(r'[/、,，&;；]+|\bfeat\.?|\bft\.?|\bwith\b|\bvs\.?', raw, flags=re.I)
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
    """歌手任一 token 相等/互相包含（兼容「周杰伦」「周杰伦/Jay Chou」这类多歌手写法）"""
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


def _parse_duration_sec(v):
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v or '').strip()
    if not s:
        return 0.0
    m = re.match(r'^(\d+):(\d{1,2})(?:\.\d+)?$', s)
    if m:
        return int(m.group(1)) * 60 + int(m.group(2))
    try:
        return float(s)
    except ValueError:
        return 0.0


def _duration_close(want, cand):
    if not want or not cand:
        return True
    return abs(want - cand) <= max(8.0, want * 0.06)


def _online_lyric_lrclib(title, artist, duration):
    """LRCLIB：先精确 get，再 search 按 歌名+歌手+时长 选最合适的一条"""
    first_artist = (re.split(r'[/、,，&;；]+', str(artist or ''))[0] or '').strip()
    bases = []
    for t in (title, _base_title(title)):
        if t and t not in bases:
            bases.append(t)
    artists = []
    for a in (artist, first_artist):
        if a and a not in artists:
            artists.append(a)
    # 1) 精确接口：按「带时长 → 不带时长」的顺序少量尝试，命中即返回
    attempts = []
    for t in bases[:2]:
        for a in artists[:2]:
            if duration:
                attempts.append((t, a, True))
    for t in bases[:2]:
        for a in artists[:2]:
            attempts.append((t, a, False))
    seen = set()
    for t, a, use_dur in attempts:
        k = (t, a, use_dur)
        if k in seen:
            continue
        seen.add(k)
        params = {'track_name': t, 'artist_name': a}
        if use_dur:
            params['duration'] = str(int(round(duration)))
        d = _online_http_json(LRCLIB_API + '/get?' + urllib.parse.urlencode(params))
        if isinstance(d, dict):
            synced = d.get('syncedLyrics') or ''
            if synced and re.search(r'\[\d{1,2}:\d{2}', synced):
                return synced
    # 2) 搜索兜底：歌名/歌手必须对上；优先时长接近与标题完全一致，都超时长时取最接近的
    params = {'track_name': bases[0], 'artist_name': first_artist or artist}
    arr = _online_http_json(LRCLIB_API + '/search?' + urllib.parse.urlencode(params))
    if not isinstance(arr, list):
        return ''
    strict_best = None    # (排序键, synced)：时长在容差内的候选
    loose_best = None     # (时长差, synced)：标题完全一致、歌手一致，仅当时长对不上时兜底
    for c in arr:
        if not isinstance(c, dict):
            continue
        synced = c.get('syncedLyrics') or ''
        if not synced or not re.search(r'\[\d{1,2}:\d{2}', synced):
            continue
        ct = c.get('trackName') or c.get('name') or ''
        ca = c.get('artistName') or ''
        cd = float(c.get('duration') or 0)
        if not _title_match(title, ct) or not _artist_match(artist, ca):
            continue
        exact = _norm_text(title) == _norm_text(ct)
        diff = abs(duration - cd) if (duration and cd) else 0.0
        if _duration_close(duration, cd):
            key = (1 if exact else 0, -diff)
            if strict_best is None or key > strict_best[0]:
                strict_best = (key, synced)
        if exact:
            if loose_best is None or diff < loose_best[0]:
                loose_best = (diff, synced)
    if strict_best:
        return strict_best[1]
    return loose_best[1] if loose_best else ''


def _online_lyric_netease(title, artist, duration):
    """网易云歌词兜底：搜歌 → 筛选歌名/歌手匹配的版本（优先时长接近）→ 取 LRC"""
    q = (str(title or '') + ' ' + str(artist or '')).strip()
    url = 'https://music.163.com/api/cloudsearch/pc?' + urllib.parse.urlencode(
        {'s': q, 'type': '1', 'limit': '10', 'offset': '0'})
    j = _online_http_json(url, referer='https://music.163.com/')
    songs = (((j or {}).get('result') or {}).get('songs') or [])
    strict, loose = [], []
    for sg in songs:
        if not isinstance(sg, dict) or not sg.get('id'):
            continue
        nm = sg.get('name') or ''
        ar = '/'.join(a.get('name') or '' for a in (sg.get('ar') or []))
        dt = float(sg.get('dt') or 0) / 1000.0
        if re.search(r'伴奏|纯音乐|instrumental|karaoke', nm, re.I):
            continue
        if not _title_match(title, nm) or not _artist_match(artist, ar):
            continue
        exact = _norm_text(title) == _norm_text(nm)
        diff = abs(duration - dt) if (duration and dt) else 9999.0
        item = (exact, diff, sg['id'])
        if _duration_close(duration, dt):
            strict.append(item)
        if exact:
            loose.append(item)
    # 严格的：标题一致优先、时长最接近；宽松的：仅标题完全一致 + 歌手一致，取时长最接近
    strict.sort(key=lambda x: (not x[0], x[1]))
    loose.sort(key=lambda x: x[1])
    picked = strict + [x for x in loose if x not in strict]
    for _, _, sid in picked[:2]:
        j2 = _online_http_json('https://music.163.com/api/song/lyric?' + urllib.parse.urlencode(
            {'id': sid, 'lv': '-1', 'kv': '-1', 'tv': '-1'}), referer='https://music.163.com/')
        text = (((j2 or {}).get('lrc') or {}).get('lyric') or '').strip()
        if text and re.search(r'\[\d{1,2}:\d{2}', text):
            return text
    return ''


def get_online_lyric(title, artist, album='', duration=0):
    title = str(title or '').strip()
    artist = str(artist or '').strip()
    dur = _parse_duration_sec(duration)
    if not title or not artist:
        return {'lrc': '', 'source': '', 'title': title, 'artist': artist}
    key = (title.lower(), artist.lower(), int(round(dur)))
    with online_lyric_lock:
        hit = online_lyric_cache.get(key)
        if hit is not None:
            return dict(hit)
    lrc, src = '', ''
    try:
        lrc = _online_lyric_lrclib(title, artist, dur)
        if lrc:
            src = 'lrclib'
        else:
            lrc = _online_lyric_netease(title, artist, dur)
            if lrc:
                src = 'netease'
    except Exception as e:
        print('[online_lyric] error:', e)
    out = {'lrc': lrc, 'source': src, 'title': title, 'artist': artist}
    with online_lyric_lock:
        if len(online_lyric_cache) >= ONLINE_LYRIC_CACHE_MAX:
            try:
                online_lyric_cache.pop(next(iter(online_lyric_cache)), None)
            except Exception:
                pass
        online_lyric_cache[key] = out
    return dict(out)


# ---------- 本地歌词查找（递归子文件夹 + 手动指定）+ 在线歌词搜索候选 ----------

LYRIC_SUBDIR_DEPTH = 5
_lrc_index_cache = {}
_lrc_index_lock = threading.Lock()


def _read_text_auto(path, limit=4 * 1024 * 1024):
    """读取 .lrc 文本：自动识别 UTF-8 / UTF-16 / GBK，避免中文歌词乱码"""
    try:
        if os.path.getsize(path) > limit:
            return ''
        with open(path, 'rb') as fp:
            raw = fp.read()
    except OSError:
        return ''
    if not raw:
        return ''
    if raw.startswith(b'\xff\xfe') or raw.startswith(b'\xfe\xff'):
        try:
            return raw.decode('utf-16')
        except UnicodeError:
            pass
    for enc in ('utf-8-sig', 'gb18030'):
        try:
            return raw.decode(enc)
        except UnicodeError:
            continue
    return raw.decode('utf-8', errors='replace')


def _has_timed_lrc(text):
    return bool(text and re.search(r'\[\d{1,2}:\d{2}', text))


# 音频文件内嵌歌词（ID3 USLT / FLAC·OGG 的 LYRICS 标签）读取缓存：(路径, mtime) -> 歌词文本
_embedded_lyric_cache = {}
_embedded_lyric_lock = threading.Lock()


def _read_embedded_lyric(t):
    """读取曲目音频文件内嵌的同步歌词；无文件/无内嵌/无时间轴时返回空串。
    内嵌歌词与音频文件同源，优先级高于同目录/歌词文件夹里同名 .lrc（同名 .lrc 可能是别的版本）"""
    if not t:
        return ''
    p = t.get('path') or ''
    if not p or not os.path.isfile(p):
        return ''
    try:
        mt = os.path.getmtime(p)
    except OSError:
        return ''
    key = (os.path.normcase(os.path.normpath(p)), mt)
    with _embedded_lyric_lock:
        hit = _embedded_lyric_cache.get(key)
    if hit is not None:
        return hit
    txt = ''
    try:
        txt = meta.read_embedded_lyric(p) or ''
        txt = txt.replace('\r\n', '\n').replace('\r', '\n').strip()
        if not _has_timed_lrc(txt):
            txt = ''
    except Exception as e:
        print('[embedded_lyric] error:', e)
    with _embedded_lyric_lock:
        if len(_embedded_lyric_cache) >= 80:
            _embedded_lyric_cache.clear()
        _embedded_lyric_cache[key] = txt
    return txt


def _lrc_index(base):
    """目录（含子文件夹）下所有 .lrc 的索引：小写文件名 -> 路径；缓存 12 秒"""
    key = os.path.normcase(os.path.normpath(base))
    now = time.time()
    with _lrc_index_lock:
        hit = _lrc_index_cache.get(key)
        if hit and now - hit[0] < 12.0:
            return hit[1]
    idx = {}
    skip = {'$RECYCLE.BIN', 'System Volume Information', '.git', '__pycache__', '_manual'}
    try:
        for root, dirs, files in os.walk(base):
            depth = root[len(base):].count(os.sep)
            if depth >= LYRIC_SUBDIR_DEPTH:
                dirs[:] = []
            else:
                dirs[:] = sorted(d for d in dirs if not d.startswith('.') and d not in skip)
            for fn in sorted(files):
                if fn.lower().endswith('.lrc'):
                    stem = fn[:-4].lower()
                    if stem not in idx:
                        idx[stem] = os.path.join(root, fn)
    except OSError:
        pass
    with _lrc_index_lock:
        if len(_lrc_index_cache) >= 60:
            _lrc_index_cache.clear()
        _lrc_index_cache[key] = (now, idx)
    return idx


def _find_lrc_in(base, stems, recursive=True):
    """在 base 直接目录找 <stem>.lrc；找不到再找 base 的子文件夹（递归）。返回 (路径, 匹配到的 stem)"""
    if not base or not os.path.isdir(base):
        return '', ''
    for stem in stems:
        cand = os.path.join(base, stem + '.lrc')
        if os.path.isfile(cand):
            return cand, stem
    if recursive:
        idx = _lrc_index(base)
        for stem in stems:
            cand = idx.get(stem.lower())
            if cand and os.path.isfile(cand):
                return cand, stem
    return '', ''


def _manual_lyric_dirs():
    """手动导入/在线选定歌词的存放目录：当前 音乐库/歌词/_manual；旧目录被保留为读取位置时也一并兼容"""
    out = [os.path.join(LYRIC_FOLDER, '_manual')]
    seen = {os.path.normcase(os.path.normpath(out[0]))}
    for rp in EXTRA_PATHS:
        if os.path.isdir(rp):
            d = os.path.join(rp, '歌词', '_manual')
            n = os.path.normcase(os.path.normpath(d))
            if n not in seen:
                seen.add(n)
                out.append(d)
    return out


def _track_lyric_key(t):
    return hashlib.md5((t.get('file') or t.get('name') or '').lower().encode('utf-8')).hexdigest()[:16]


def _manual_lyric_path(t):
    return os.path.join(LYRIC_FOLDER, '_manual', _track_lyric_key(t) + '.lrc')


def _find_manual_lyric(t):
    fn = _track_lyric_key(t) + '.lrc'
    for d in _manual_lyric_dirs():
        p = os.path.join(d, fn)
        if os.path.isfile(p):
            return p
    return ''


def _save_manual_lyric(t, text):
    """保存用户手动导入/选定的歌词（写入当前音乐库的 歌词/_manual，不修改歌曲原目录）"""
    d = os.path.join(LYRIC_FOLDER, '_manual')
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, _track_lyric_key(t) + '.lrc')
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8', newline='\n') as fp:
        fp.write(text)
    os.replace(tmp, path)
    return path


def find_local_lyric(t, stems):
    """按优先级查找本地歌词：手动指定 → 音频内嵌歌词（ID3 USLT / FLAC·OGG LYRICS）
    → 歌曲所在文件夹（含子文件夹）→ 歌词文件夹（含子文件夹）→ 音乐库（含子文件夹）→ 引用目录（含子文件夹）。
    返回 (歌词文本, 匹配名, 来源, 路径)"""
    if t:
        mp = _find_manual_lyric(t)
        if mp:
            txt = _read_text_auto(mp)
            if txt:
                return txt, (stems[0] if stems else ''), 'manual', mp
        emb = _read_embedded_lyric(t)
        if emb:
            return emb, (stems[0] if stems else ''), 'embedded', (t.get('path') or '')
    bases = []
    seen = set()

    def add(p):
        if not p or not os.path.isdir(p):
            return
        n = os.path.normcase(os.path.normpath(p))
        if n not in seen:
            seen.add(n)
            bases.append(p)

    if t and t.get('path'):
        add(os.path.dirname(t.get('path') or ''))
    add(LYRIC_FOLDER)
    add(MUSIC_FOLDER)
    for rp in EXTRA_PATHS:
        add(rp)
    for b in bases:
        p, stem = _find_lrc_in(b, stems)
        if p:
            txt = _read_text_auto(p)
            if txt:
                return txt, stem, 'file', p
    return '', '', '', ''


# ---------- 在线歌词搜索候选（供用户对比歌名、歌手、时长后手动选择） ----------

online_search_cache = {}
ONLINE_SEARCH_TTL = 180
ONLINE_SEARCH_MAX = 60


def _search_lrclib_items(query):
    arr = _online_http_json(LRCLIB_API + '/search?' + urllib.parse.urlencode({'q': query}), timeout=10)
    items = []
    if not isinstance(arr, list):
        return items
    for c in arr:
        if not isinstance(c, dict):
            continue
        lrc = (c.get('syncedLyrics') or '').strip()
        if not _has_timed_lrc(lrc):
            continue
        items.append({
            'source': 'lrclib',
            'title': (c.get('trackName') or '').strip(),
            'artist': (c.get('artistName') or '').strip(),
            'album': (c.get('albumName') or '').strip(),
            'duration': round(float(c.get('duration') or 0), 1),
            'lrc': lrc,
        })
        if len(items) >= 10:
            break
    return items


def _netease_lyric_by_id(sid):
    j2 = _online_http_json('https://music.163.com/api/song/lyric?' + urllib.parse.urlencode(
        {'id': sid, 'lv': '-1', 'kv': '-1', 'tv': '-1'}), referer='https://music.163.com/', timeout=8)
    return (((j2 or {}).get('lrc') or {}).get('lyric') or '').strip()


def _search_netease_items(query, limit=10):
    url = 'https://music.163.com/api/cloudsearch/pc?' + urllib.parse.urlencode(
        {'s': query, 'type': '1', 'limit': str(limit), 'offset': '0'})
    j = _online_http_json(url, referer='https://music.163.com/', timeout=10)
    songs = (((j or {}).get('result') or {}).get('songs') or [])
    basic = []
    for sg in songs:
        if not isinstance(sg, dict) or not sg.get('id'):
            continue
        nm = (sg.get('name') or '').strip()
        if re.search(r'伴奏|纯音乐|instrumental|karaoke', nm, re.I):
            continue
        basic.append({
            'sid': sg['id'],
            'title': nm,
            'artist': '/'.join(a.get('name') or '' for a in (sg.get('ar') or [])).strip(),
            'album': ((sg.get('al') or {}).get('name') or '').strip(),
            'duration': round(float(sg.get('dt') or 0) / 1000.0, 1),
        })
        if len(basic) >= 10:
            break
    if not basic:
        return []
    lrcs = [''] * len(basic)
    try:
        with ThreadPoolExecutor(max_workers=6) as ex:
            fut_map = {ex.submit(_netease_lyric_by_id, b['sid']): i for i, b in enumerate(basic)}
            for fut in fut_map:
                i = fut_map[fut]
                try:
                    lrcs[i] = fut.result(timeout=10) or ''
                except Exception:
                    lrcs[i] = ''
    except Exception:
        pass
    items = []
    for b, lrc in zip(basic, lrcs):
        if not _has_timed_lrc(lrc):
            continue
        items.append({
            'source': 'netease',
            'title': b['title'],
            'artist': b['artist'],
            'album': b['album'],
            'duration': b['duration'],
            'lrc': lrc,
        })
    return items


def _candidate_rank(item, title, artist, duration):
    ct, ca, cd = item.get('title') or '', item.get('artist') or '', float(item.get('duration') or 0)
    t_ok = _title_match(title, ct) if title else False
    t_exact = bool(title) and _norm_text(title) == _norm_text(ct)
    a_ok = _artist_match(artist, ca) if (artist and ca) else False
    d_ok = _duration_close(duration, cd) if (duration and cd) else False
    diff = abs(duration - cd) if (duration and cd) else 9999.0
    score = 0
    if t_ok:
        score += 40
    if t_exact:
        score += 12
    if a_ok:
        score += 30
    if d_ok:
        score += 20
    if t_ok and a_ok and d_ok:
        match = 'strong'
    elif t_ok and a_ok:
        match = 'title_artist'
    elif t_ok:
        match = 'title'
    else:
        match = ''
    return score, match, diff


def _lyric_query_from_title(title, artist):
    """自动搜索歌词用的查询词：去掉歌名里的括号/现场等饰词提高召回率（如「明知做戏 (Live) 陈奕迅」→「明知做戏 陈奕迅」）"""
    base = re.sub(r'[\(（\[【][^\)）\]】]*[\)）\]】]', ' ', title or '')
    base = re.sub(r'\s*[-–—]\s*(live|现场|演唱会).*$', '', base, flags=re.I)
    base = re.sub(r'\s+', ' ', base).strip() or (title or '').strip()
    return ' '.join(x for x in (base, artist) if x).strip()


def search_online_lyrics(title, artist, duration=0, query=''):
    """在线搜索歌词候选：并行查询 LRCLIB 与网易云，返回带 歌名/歌手/专辑/时长/同步歌词 的列表。
    会按与当前歌曲的歌名、歌手、时长匹配度排序，并给出 match 标记，方便用户挑选正确版本。"""
    title = str(title or '').strip()
    artist = str(artist or '').strip()
    dur = _parse_duration_sec(duration)
    custom = bool(str(query or '').strip()) or not title   # 用户自定义关键词：保留模糊结果；自动搜索只保留歌名对得上的
    q = str(query or '').strip() or _lyric_query_from_title(title, artist)
    if not q:
        return {'query': '', 'items': [], 'title': title, 'artist': artist, 'duration': dur}
    ck = (q.lower(), title.lower(), artist.lower(), int(round(dur)), custom)
    now = time.time()
    hit = online_search_cache.get(ck)
    if hit and now - hit[0] < ONLINE_SEARCH_TTL:
        return dict(hit[1], cached=True)
    lr_items, ne_items = [], []
    try:
        with ThreadPoolExecutor(max_workers=2) as ex:
            f1 = ex.submit(_search_lrclib_items, q)
            f2 = ex.submit(_search_netease_items, q)
            try:
                lr_items = f1.result(timeout=14)
            except Exception as e:
                print('[lyric_search] lrclib error:', e)
            try:
                ne_items = f2.result(timeout=16)
            except Exception as e:
                print('[lyric_search] netease error:', e)
    except Exception as e:
        print('[lyric_search] error:', e)
    seen_lrc = set()
    merged = []
    for order, it in enumerate(lr_items + ne_items):
        lh = hashlib.md5(it['lrc'].encode('utf-8')).hexdigest()
        if lh in seen_lrc:
            continue
        seen_lrc.add(lh)
        score, match, diff = _candidate_rank(it, title, artist, dur)
        if not custom and not match:
            continue   # 自动搜索时去掉完全对不上歌名的模糊结果
        merged.append(dict(it, score=score, match=match,
                           dur_diff=(round(diff, 1) if diff < 9999 else None), _order=order))
    merged.sort(key=lambda x: (-x['score'], x['dur_diff'] if x['dur_diff'] is not None else 0, x['_order']))
    for it in merged:
        it.pop('_order', None)
    merged = merged[:20]
    out = {'query': q, 'items': merged, 'title': title, 'artist': artist, 'duration': dur}
    if len(online_search_cache) >= ONLINE_SEARCH_MAX:
        try:
            online_search_cache.pop(next(iter(online_search_cache)), None)
        except Exception:
            pass
    online_search_cache[ck] = (now, out)
    return dict(out, cached=False)


# ---------------- 存储路径与引用目录（原地读取，不复制歌曲） ----------------

def _save_user_storage():
    """把当前音乐库/缓存目录与引用目录写入用户配置（升级程序后仍保留）。
    同时写回程序目录 config.json 的 music_folder：手动编辑 config.json 与界面更改目录保持同一份真实路径。"""
    try:
        config.save_user_config({'music_folder': MUSIC_FOLDER, 'extra_paths': list(EXTRA_PATHS)})
    except Exception as e:
        return str(e)
    try:
        config.save_program_config({'music_folder': MUSIC_FOLDER})
    except Exception as e:
        return str(e)
    return ''


def storage_info():
    refs = []
    for p in EXTRA_PATHS:
        refs.append({'path': p,
                     'type': 'dir' if os.path.isdir(p) else 'file',
                     'exists': os.path.exists(p)})
    return {'music_folder': MUSIC_FOLDER, 'extra_paths': refs, 'count': len(tracks),
            'lib_count': sum(1 for t in tracks if not t.get('ref')),
            'ref_count': sum(1 for t in tracks if t.get('ref')),
            'user_config': USER_CONFIG_PATH}


def _prune_refs(refs):
    """去掉重复/冗余的引用项：已包含在某引用目录里的单曲、以及被上级引用目录覆盖的子目录"""
    out = []
    for p in refs:
        if not p or p in out:
            continue
        if any(q != p and os.path.isdir(q) and _is_within(p, q) for q in out):
            continue
        if os.path.isdir(p):
            out = [q for q in out if not _is_within(q, p)]
        out.append(p)
    return out


def _add_refs(raw_paths):
    """添加引用目录/单曲文件（不复制文件，歌单直接读取原位置）"""
    global EXTRA_PATHS
    wanted, skipped = [], []
    for raw in (raw_paths or []):
        p = _norm_ref(raw)
        if not p or not os.path.exists(p):
            if raw:
                skipped.append(str(raw))
            continue
        if os.path.isfile(p):
            if os.path.splitext(p)[1].lower() not in meta.AUDIO_EXTS:
                skipped.append(os.path.basename(p))
                continue
            if _is_within(p, MUSIC_FOLDER):
                skipped.append(os.path.basename(p))   # 已在音乐库里，无需再引用
                continue
        elif os.path.isdir(p):
            if os.path.normcase(p) == os.path.normcase(MUSIC_FOLDER):
                skipped.append(os.path.basename(p))
                continue
        else:
            skipped.append(str(raw))
            continue
        wanted.append(p)
    before = list(EXTRA_PATHS)
    merged = _prune_refs(before + wanted)
    EXTRA_PATHS = merged
    _invalidate_ref_stamp()
    save_err = _save_user_storage()
    load_catalog(force=True)
    added = len([p for p in merged if p not in before])
    return {'ok': True, 'added': added, 'skipped': len(skipped), 'refs': list(EXTRA_PATHS),
            'count': len(tracks), 'ref_count': sum(1 for t in tracks if t.get('ref')),
            'warning': ('设置保存失败：' + save_err) if save_err else ''}


def _remove_refs(raw_paths):
    global EXTRA_PATHS
    drop = set()
    for raw in (raw_paths or []):
        p = _norm_ref(raw)
        if p:
            drop.add(os.path.normcase(p))
    before = len(EXTRA_PATHS)
    EXTRA_PATHS = [p for p in EXTRA_PATHS if os.path.normcase(p) not in drop]
    _invalidate_ref_stamp()
    save_err = _save_user_storage()
    load_catalog(force=True)
    return {'ok': True, 'removed': before - len(EXTRA_PATHS), 'refs': list(EXTRA_PATHS),
            'count': len(tracks), 'ref_count': sum(1 for t in tracks if t.get('ref')),
            'warning': ('设置保存失败：' + save_err) if save_err else ''}


def _move_one(src, dst, moved):
    """移动单个文件/目录到 dst；若 dst 已是目录则递归合并。记录已移动项供失败回滚。"""
    if os.path.isdir(src) and os.path.isdir(dst):
        for name in sorted(os.listdir(src)):
            _move_one(os.path.join(src, name), os.path.join(dst, name), moved)
        try:
            os.rmdir(src)
        except OSError:
            pass
        return
    if os.path.exists(dst):
        raise OSError('目标位置已有同名文件或文件夹')
    shutil.move(src, dst)
    moved.append((src, dst))


def _move_library(old, new):
    moved, failed = [], []
    try:
        entries = sorted(os.scandir(old), key=lambda e: e.name.lower())
    except OSError as e:
        return moved, ['无法读取原目录：%s' % e]
    for e in entries:
        if e.name.endswith('.part') or e.name == '_dlwork':
            continue
        try:
            _move_one(e.path, os.path.join(new, e.name), moved)
        except Exception as ex:
            failed.append('%s（%s）' % (e.name, ex))
    return moved, failed


def _set_music_folder(raw, move=False):
    """更改缓存/下载目录（音乐库）。move=True 时把原有歌曲/歌词/图片迁移到新目录；
    move=False 时若旧目录还有歌曲，自动把旧目录登记为读取位置，歌单里的歌不会凭空消失。
    跨盘迁移若中途失败会回滚已移动的文件，避免歌单一半在新目录一半留在旧目录。"""
    global MUSIC_FOLDER, LYRIC_FOLDER, IMAGE_DIR, EXTRA_PATHS, _library_sig
    new = _norm_ref(raw)
    if not new:
        return False, '目录无效'
    if os.path.exists(new) and not os.path.isdir(new):
        return False, '所选路径不是文件夹'
    old = MUSIC_FOLDER
    if os.path.normcase(new) == os.path.normcase(old):
        return False, '新目录与当前缓存目录相同'
    if _is_within(new, old) or _is_within(old, new):
        return False, '新目录不能是当前目录的上级或子目录，请选择其它文件夹'
    with dl_lock:
        busy = any(j['proc'].poll() is None for j in dl_jobs.values())
    if busy:
        return False, '有下载任务正在进行，请等待完成或取消后再更改缓存目录'
    try:
        os.makedirs(new, exist_ok=True)
    except OSError as e:
        return False, '无法创建目标目录：%s' % e
    if not os.access(new, os.W_OK):
        return False, '目标目录不可写，请换一个位置'
    moved = []
    if move and os.path.isdir(old):
        moved, failed = _move_library(old, new)
        if failed:
            for s, d in reversed(moved):
                try:
                    if os.path.exists(d):
                        os.makedirs(os.path.dirname(s), exist_ok=True)
                        shutil.move(d, s)
                except Exception:
                    pass
            return False, '有文件无法移动（可能正在播放或被占用），已取消更改：' + '、'.join(failed[:3])
    MUSIC_FOLDER = new
    LYRIC_FOLDER = os.path.join(new, '歌词')
    IMAGE_DIR = os.path.join(new, 'images')
    for d in (MUSIC_FOLDER, LYRIC_FOLDER):
        try:
            os.makedirs(d, exist_ok=True)
        except OSError:
            pass
    old_kept_ref = False
    if not move and os.path.isdir(old) and os.path.normcase(old) != os.path.normcase(new):
        # 未迁移：旧目录里还有歌曲就作为读取位置保留，歌单不会因此丢歌
        try:
            has_audio = any(fn.lower().endswith(meta.AUDIO_EXTS)
                            for fn in os.listdir(old) if os.path.isfile(os.path.join(old, fn)))
        except OSError:
            has_audio = False
        if has_audio and not any(_is_within(old, p) and os.path.isdir(p) for p in EXTRA_PATHS):
            EXTRA_PATHS = _prune_refs(list(EXTRA_PATHS) + [old])
            old_kept_ref = True
    _invalidate_ref_stamp()
    save_err = _save_user_storage()
    load_catalog(force=True)
    return True, {'folder': new, 'old': old, 'moved': len(moved), 'count': len(tracks),
                  'kept_ref': old_kept_ref,
                  'warning': ('设置保存失败：' + save_err) if save_err else ''}


def _powershell_exe():
    if os.name != 'nt':
        return ''
    cands = [shutil.which('powershell'),
             os.path.join(os.environ.get('SystemRoot', r'C:\Windows'),
                          'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')]
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return ''


_PS_PICK_FILES = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.StartPosition = 'Manual'
$owner.Location = New-Object System.Drawing.Point(-32000, -32000)
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Show()
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = '选择要读取的歌曲或歌词（原地读取，不复制文件）'
$dlg.Multiselect = $true
$dlg.Filter = '音频与歌词|*.flac;*.mp3;*.ogg;*.opus;*.wav;*.m4a;*.ape;*.aac;*.lrc|所有文件|*.*'
$r = $dlg.ShowDialog($owner)
$owner.Close()
if ($r -eq [System.Windows.Forms.DialogResult]::OK) {
  foreach ($f in $dlg.FileNames) { [Console]::Out.WriteLine($f) }
}
"""

_PS_PICK_FOLDER = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.StartPosition = 'Manual'
$owner.Location = New-Object System.Drawing.Point(-32000, -32000)
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Show()
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择歌曲所在的文件夹（原地读取，不复制文件）'
$dlg.ShowNewFolderButton = $false
$r = $dlg.ShowDialog($owner)
$owner.Close()
if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.WriteLine($dlg.SelectedPath) }
"""


_PS_PICK_LYRIC = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.StartPosition = 'Manual'
$owner.Location = New-Object System.Drawing.Point(-32000, -32000)
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Show()
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = '选择要使用的 .lrc 歌词文件'
$dlg.Multiselect = $false
$dlg.Filter = 'LRC 歌词文件|*.lrc|所有文件|*.*'
$r = $dlg.ShowDialog($owner)
$owner.Close()
if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.WriteLine($dlg.FileName) }
"""


def _pick_paths(kind):
    """在本机弹出原生文件/文件夹选择框（PowerShell + WinForms，便携 Python 也能用）。
    返回 (paths, error)；用户取消时 paths 为空列表、error 为空字符串。"""
    ps = _powershell_exe()
    if not ps:
        return [], '当前系统无法打开本机选择窗口，请直接把歌曲拖进列表'
    if kind == 'folder':
        script = _PS_PICK_FOLDER
    elif kind == 'lyric':
        script = _PS_PICK_LYRIC
    else:
        script = _PS_PICK_FILES
    enc = base64.b64encode(script.encode('utf-16-le')).decode('ascii')
    try:
        proc = subprocess.run(
            [ps, '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
            capture_output=True, timeout=900, cwd=BASE,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except subprocess.TimeoutExpired:
        return [], '选择窗口等待超时，请重新点击'
    except Exception as e:
        return [], '无法打开选择窗口：%s' % e
    out = (proc.stdout or b'').decode('utf-8', errors='replace')
    paths = []
    for ln in out.splitlines():
        ln = ln.strip()
        if not ln:
            continue
        p = _norm_ref(ln)
        if p and os.path.exists(p) and p not in paths:
            paths.append(p)
    if proc.returncode != 0 and not paths:
        err = (proc.stderr or b'').decode('utf-8', errors='replace').strip()
        last = err.splitlines()[-1] if err else ('退出码 %s' % proc.returncode)
        return [], '选择窗口打开失败：' + last
    return paths, ''


# ---------------- 合集（左侧栏歌单合集）+ 合集在线试听（流式读取，不保存本地） ----------------
# 合集 = 把歌单整理成「我的歌单 / 歌手合集」的试听清单，保存在数据目录的 collections.json；
# 首次运行时若数据目录没有，就用随包附带的 collections_seed.json 初始化（拷贝给别人也能看到合集）。
# 合集试听不读取本地音频、也不写入音乐库：按 歌名+歌手 在线匹配音源，经服务端代理流式播放，
# 因此没有歌曲文件的人也能直接试听，且不会在本地留下歌曲文件。
COLLECTIONS_PATH = os.path.join(os.path.dirname(USER_CONFIG_PATH) or BASE, 'collections.json')
COLLECTIONS_SEED = os.path.join(BASE, 'collections_seed.json')
collections_lock = threading.RLock()
collections_cache = None
collections_auto_n = -1          # 自动生成合集时的曲目数（-1 表示来自文件）

preview_cache = {}               # '歌名|歌手' -> {'created': ts, 'result': {...}}
preview_lock = threading.RLock()
PREVIEW_CACHE_TTL = 240          # 已取到的合集试听直链复用时间（秒）：连播/下一首时秒开
PREVIEW_NOISE_WORDS = ('beat', '伴奏', '翻唱', 'cover', 'remix', 'dj', '铃声', '纯音乐',
                       'karaoke', 'instrumental', '钢琴版', '吉他版', '8d', '加速', '减速', '片段')


def _clean_album(v):
    """专辑字段清洗：'?'、'-'、NULL 之类的占位值当成没有专辑，避免界面显示「歌手 · ?」"""
    s = str(v or '').strip()
    if not s or s.upper() in ('?', 'NULL', 'NONE', 'UNKNOWN', '未知', '未知专辑', '未知唱片'):
        return ''
    if all(ch in '?？-—_/\\ .·' for ch in s):
        return ''
    return s


def build_collections_from_tracks(ts, min_artist=None):
    """按歌单生成合集：默认只保留「我的歌单」（全部歌曲），不再按歌手自动生成合集。
    只保存歌名/歌手/专辑/时长等文本信息（不含音频），便于随程序拷给别人在线试听。
    （min_artist 参数仅为兼容旧调用保留，已不再生成歌手合集。）"""
    songs = []
    for t in (ts or []):
        title = (t.get('title') or '').strip()
        if not title:
            title = os.path.splitext(t.get('name') or t.get('file') or '')[0]
        item = {
            'title': title,
            'artist': (t.get('artist') or '').strip(),
            'album': _clean_album(t.get('album')),
            'duration': round(float(t.get('duration') or 0), 1),
        }
        if t.get('file'):
            item['file'] = t['file']
        songs.append(item)
    return [{
        'id': 'all',
        'name': '我的歌单',
        'desc': '我的全部歌单 · %d 首 · 在线试听不保存本地' % len(songs),
        'songs': songs,
    }]


def _collections_valid(data):
    return (isinstance(data, dict) and isinstance(data.get('collections'), list)
            and len(data['collections']) > 0)


def _write_collections_locked(data):
    try:
        _write_json_atomic(COLLECTIONS_PATH, data)
        return True
    except Exception:
        return False


def load_collections(force=False):
    """读取合集：数据目录 collections.json → 随包 collections_seed.json → 按当前歌单自动生成"""
    global collections_cache, collections_auto_n
    with collections_lock:
        if collections_cache is not None and not force:
            return collections_cache
        data, from_file = None, False
        for path in (COLLECTIONS_PATH, COLLECTIONS_SEED):
            try:
                with open(path, 'r', encoding='utf-8') as fp:
                    d = json.load(fp)
                if _collections_valid(d):
                    data, from_file = d, True
                    if path != COLLECTIONS_PATH:
                        # 首次运行：把随包附带的合集复制到数据目录，之后刷新都落在数据目录
                        _write_collections_locked(data)
                    break
            except Exception:
                continue
        if data is None:
            data = {'version': 1, 'updated': time.time(),
                    'collections': build_collections_from_tracks(tracks)}
            collections_auto_n = len(tracks)
            if tracks:
                _write_collections_locked(data)
        else:
            # 兼容旧版本数据：合集里只保留「我的歌单」和自建合集，移除旧版按歌手自动生成的合集
            cols = data.get('collections') or []
            kept = [c for c in cols if c.get('custom') or c.get('id') == 'all']
            if len(kept) != len(cols):
                data = dict(data, collections=kept, updated=time.time())
                _write_collections_locked(data)
            collections_auto_n = -1
        collections_cache = data
        return data


def _collections_keep_custom(data):
    """深拷贝现有合集里的自建合集（刷新/重建自动合集时保留用户自建的合集与歌曲）"""
    import copy
    return [copy.deepcopy(c) for c in (data.get('collections') or []) if c.get('custom')]


def _ensure_collections_synced():
    """自动生成的合集（库里原本没有歌曲）在歌单变化后按新歌单重建；自建合集原样保留"""
    global collections_cache, collections_auto_n
    with collections_lock:
        if collections_auto_n >= 0 and collections_auto_n != len(tracks):
            keep = _collections_keep_custom(load_collections())
            data = {'version': 1, 'updated': time.time(),
                    'collections': build_collections_from_tracks(tracks) + keep}
            collections_cache = data
            collections_auto_n = len(tracks)
            if tracks:
                _write_collections_locked(data)


def _track_by_song_file(f):
    """合集条目 file 找本地曲目：先精确匹配（库内为文件名、引用目录为 @hash/文件名），
    再按纯文件名兜底（合集种子可能来自另一台电脑 / 读取位置变过）"""
    f = (f or '').strip()
    if not f:
        return None
    t = track_by_file.get(f.lower())
    if t is not None:
        return t
    base = os.path.basename(f.replace('\\', '/')).lower()
    return track_by_base.get(base) if base else None


def _collection_cover(songs):
    """合集封面：取前几首歌里第一个有封面的本地曲目（没有就留空，前端用渐变字块）"""
    for s in (songs or [])[:15]:
        t = _track_by_song_file(s.get('file') or '')
        if t and t.get('cover'):
            return t['cover']
    return ''


def collections_summary():
    _ensure_collections_synced()
    data = load_collections()
    out = []
    for c in data.get('collections') or []:
        songs = c.get('songs') or []
        out.append({
            'id': c.get('id') or '',
            'name': c.get('name') or '未命名合集',
            'desc': c.get('desc') or '',
            'count': len(songs),
            'cover': _collection_cover(songs),
            'custom': bool(c.get('custom')),
        })
    return {'collections': out, 'updated': data.get('updated') or 0}


def collection_detail(cid):
    _ensure_collections_synced()
    data = load_collections()
    for c in data.get('collections') or []:
        if c.get('id') != cid:
            continue
        songs = []
        for s in c.get('songs') or []:
            item = {
                'title': s.get('title') or '',
                'artist': s.get('artist') or '',
                'album': _clean_album(s.get('album')),
                'duration': float(s.get('duration') or 0),
            }
            f = (s.get('file') or '').strip()
            t = _track_by_song_file(f) if f else None
            if f:
                # 命中本地曲目时用当前曲目真正的 file（种子/旧数据的前缀可能与本机不一致），保证前端能直接本地播放
                item['file'] = (t.get('file') if t else '') or f
            if t and t.get('cover'):
                item['cover'] = t['cover']
            songs.append(item)
        return {'id': c.get('id'), 'name': c.get('name') or '合集', 'desc': c.get('desc') or '',
                'count': len(songs), 'songs': songs, 'custom': bool(c.get('custom'))}
    return {'error': '合集不存在或已被刷新，请重新选择'}


def refresh_collections():
    """按当前歌单重新生成合集（我的歌单），自建合集原样保留，保存到数据目录"""
    global collections_cache, collections_auto_n
    with collections_lock:
        if not tracks:
            return {'error': '本地歌单还没有歌曲：当前显示的是随程序附带的合集，读取歌曲后再点刷新即可按你的歌单重新生成'}
        keep = _collections_keep_custom(load_collections())
        data = {'version': 1, 'updated': time.time(),
                'collections': build_collections_from_tracks(tracks) + keep}
        if not _write_collections_locked(data):
            return {'error': '保存合集失败，请检查数据目录写入权限'}
        collections_cache = data
        collections_auto_n = -1
    return collections_summary()


# ---------------- 自建合集（用户自定义名称，可加入本地歌曲 / 在线搜到的歌） ----------------
CUSTOM_COLLECTION_MAX = 50        # 自建合集数量上限
CUSTOM_COLLECTION_NAME_MAX = 24   # 合集名称长度上限


def _clean_coll_name(name):
    s = ' '.join(str(name or '').split()).strip()
    return s[:CUSTOM_COLLECTION_NAME_MAX]


def _clean_song_item(song):
    """把前端/搜索结果传来的歌曲信息清洗成合集条目（只存文本元数据；有本地文件则带 file）"""
    if not isinstance(song, dict):
        return None
    title = str(song.get('title') or song.get('songname') or song.get('name') or '').strip()
    if not title:
        return None
    item = {
        'title': title[:160],
        'artist': str(song.get('artist') or song.get('singers') or '').strip()[:120],
        'album': _clean_album(song.get('album'))[:160],
        'duration': round(max(0.0, _parse_duration_sec(song.get('duration'))), 1),
    }
    f = str(song.get('file') or '').strip()
    if f:
        item['file'] = f[:500]
    return item


def _song_dup_key(item):
    """判重：同一首本地文件，或 歌名+歌手 相同，视为同一首"""
    f = str(item.get('file') or '').strip().lower()
    if f:
        return 'file:' + f
    return 'ta:%s|%s' % (_norm_text(item.get('title')), _norm_text(item.get('artist')))


def _song_in_collection(col, item):
    k = _song_dup_key(item)
    for s in col.get('songs') or []:
        if _song_dup_key(s) == k:
            return True
        # 本地文件与在线条目之间也按 歌名+歌手 判重
        if (_norm_text(s.get('title')) == _norm_text(item.get('title'))
                and _norm_text(s.get('artist')) == _norm_text(item.get('artist'))):
            return True
    return False


def _find_custom_collection(data, cid):
    for c in data.get('collections') or []:
        if c.get('id') == cid and c.get('custom'):
            return c
    return None


def _commit_collections_locked(data):
    """写入合集数据文件并更新内存缓存；失败返回 False（调用方负责回滚）"""
    global collections_cache
    data['updated'] = time.time()
    if not _write_collections_locked(data):
        return False
    collections_cache = data
    return True


def create_custom_collection(name, song=None):
    """新建自建合集；可同时把一首歌（song）放进去"""
    global collections_cache
    nm = _clean_coll_name(name)
    if not nm:
        return {'error': '请输入合集名称'}
    with collections_lock:
        import copy
        data = copy.deepcopy(load_collections())
        cols = data.setdefault('collections', [])
        if any(c.get('custom') and (c.get('name') or '') == nm for c in cols):
            return {'error': '已有同名合集「%s」，换一个名字吧' % nm}
        if len([c for c in cols if c.get('custom')]) >= CUSTOM_COLLECTION_MAX:
            return {'error': '自建合集最多 %d 个，先删掉不用的合集吧' % CUSTOM_COLLECTION_MAX}
        cid = 'user:' + uuid.uuid4().hex[:10]
        col = {'id': cid, 'name': nm, 'desc': '自建合集', 'custom': True,
               'created': time.time(), 'songs': []}
        item = _clean_song_item(song) if song else None
        if item:
            col['songs'].append(item)
        cols.append(col)
        old_cache = collections_cache
        if not _commit_collections_locked(data):
            collections_cache = old_cache
            return {'error': '保存合集失败，请检查数据目录写入权限'}
    out = {'ok': True, 'id': cid, 'name': nm, 'added': bool(item)}
    out.update(collections_summary())
    return out


def rename_custom_collection(cid, name):
    global collections_cache
    nm = _clean_coll_name(name)
    if not nm:
        return {'error': '请输入合集名称'}
    with collections_lock:
        import copy
        data = copy.deepcopy(load_collections())
        col = _find_custom_collection(data, cid)
        if col is None:
            return {'error': '自建合集不存在或已被删除'}
        if any(c.get('custom') and c.get('id') != cid and (c.get('name') or '') == nm
               for c in data.get('collections') or []):
            return {'error': '已有同名合集「%s」，换一个名字吧' % nm}
        col['name'] = nm
        col['desc'] = '自建合集'
        old_cache = collections_cache
        if not _commit_collections_locked(data):
            collections_cache = old_cache
            return {'error': '保存合集失败，请检查数据目录写入权限'}
    out = {'ok': True, 'id': cid, 'name': nm}
    out.update(collections_summary())
    return out


def delete_custom_collection(cid):
    global collections_cache
    with collections_lock:
        import copy
        data = copy.deepcopy(load_collections())
        col = _find_custom_collection(data, cid)
        if col is None:
            return {'error': '自建合集不存在或已被删除'}
        name = col.get('name') or ''
        data['collections'] = [c for c in data.get('collections') or [] if c.get('id') != cid]
        old_cache = collections_cache
        if not _commit_collections_locked(data):
            collections_cache = old_cache
            return {'error': '保存合集失败，请检查数据目录写入权限'}
    out = {'ok': True, 'id': cid, 'name': name}
    out.update(collections_summary())
    return out


def add_song_to_collection(cid, song):
    """把一首歌（本地歌曲或在线搜到的歌）加入自建合集；重复添加不报错"""
    global collections_cache
    with collections_lock:
        import copy
        data = copy.deepcopy(load_collections())
        col = _find_custom_collection(data, cid)
        if col is None:
            return {'error': '只能添加到自建合集：合集不存在，或它不是自建的'}
        item = _clean_song_item(song)
        if not item:
            return {'error': '歌曲信息不完整（缺少歌名），无法添加'}
        songs = col.setdefault('songs', [])
        duplicate = _song_in_collection(col, item)
        if not duplicate:
            songs.append(item)
        old_cache = collections_cache
        if not _commit_collections_locked(data):
            collections_cache = old_cache
            return {'error': '保存合集失败，请检查数据目录写入权限'}
    out = {'ok': True, 'id': cid, 'name': col.get('name') or '', 'duplicate': duplicate,
           'count': len(songs)}
    out.update(collections_summary())
    return out


def remove_song_from_collection(cid, index=None, song=None):
    """从自建合集移除一首歌（按序号，或按歌名+歌手/文件名匹配）"""
    global collections_cache
    with collections_lock:
        import copy
        data = copy.deepcopy(load_collections())
        col = _find_custom_collection(data, cid)
        if col is None:
            return {'error': '自建合集不存在或已被删除'}
        songs = col.setdefault('songs', [])
        pos = -1
        try:
            i = int(index)
        except (TypeError, ValueError):
            i = -1
        if 0 <= i < len(songs):
            pos = i
        elif isinstance(song, dict):
            item = _clean_song_item(song)
            if item:
                k = _song_dup_key(item)
                for j, s in enumerate(songs):
                    if _song_dup_key(s) == k or (
                            _norm_text(s.get('title')) == _norm_text(item.get('title'))
                            and _norm_text(s.get('artist')) == _norm_text(item.get('artist'))):
                        pos = j
                        break
        if pos < 0:
            return {'error': '这首歌不在该合集里（可能已经移除）'}
        removed = songs.pop(pos)
        old_cache = collections_cache
        if not _commit_collections_locked(data):
            collections_cache = old_cache
            return {'error': '保存合集失败，请检查数据目录写入权限'}
    out = {'ok': True, 'id': cid, 'name': col.get('name') or '', 'index': pos,
           'removed': {'title': removed.get('title') or '', 'artist': removed.get('artist') or ''},
           'count': len(songs)}
    out.update(collections_summary())
    return out


def _preview_search(keyword, timeout=8.5):
    """合集试听用：并发检索网易云 + QQ音乐（+ QQ 搜索联想兜底），返回合并后的候选列表"""
    try:
        import dl_worker as dw
    except Exception as e:
        print('[preview_search] import dl_worker failed:', e)
        return []
    kw = ' '.join(str(keyword or '').split())
    if not kw:
        return []
    out, qlock = [], threading.Lock()

    def run(fn, *args):
        try:
            r = fn(*args) or []
        except Exception as e:
            print('[preview_search] %s error: %s' % (getattr(fn, '__name__', 'fn'), e))
            r = []
        with qlock:
            out.extend(r)

    threads = [
        threading.Thread(target=run, args=(dw.netease_search, kw, 20), daemon=True),
        threading.Thread(target=run, args=(dw.qq_search, kw, 20, 2), daemon=True),
        threading.Thread(target=run, args=(dw.qq_smartbox_search, kw), daemon=True),
    ]
    for t in threads:
        t.start()
    end = time.time() + timeout
    for t in threads:
        t.join(max(0.05, end - time.time()))
    with qlock:
        return list(out)


def _preview_score(title, artist, duration, cand):
    """候选在线歌曲评分：歌名匹配为主、歌手匹配加权、时长相符加分、翻唱/伴奏/Beat 扣分。
    返回负数表示明显不是同一首歌。"""
    ct_raw = str(cand.get('songname') or '')
    ct = _norm_text(ct_raw)
    tt = _norm_text(title)
    bt = _norm_text(_base_title(title))
    if not ct or not tt:
        return -999
    if ct == tt:
        ts = 62
    elif bt and ct == bt:
        ts = 54                      # 本地带 Live 等后缀、候选是原版（或反过来）
    elif ct.startswith(tt) or (bt and ct.startswith(bt)):
        ts = 46
    elif tt in ct or (bt and bt in ct):
        ts = 40
    elif ct in tt or (bt and len(ct) >= 2 and ct in bt):
        ts = 34
    else:
        toks = [x for x in re.split(r'[\s\-_/·,，、]+', str(title or '').lower()) if len(x) >= 2]
        ntoks = [_norm_text(x) for x in toks if _norm_text(x)]
        hit = sum(1 for x in ntoks if x in ct)
        if not hit:
            return -999
        ts = 26 * hit / len(ntoks)
    s = ts
    at = _norm_text(artist)
    ca = _norm_text(cand.get('singers'))
    if at and ca:
        if ca == at:
            s += 30
        elif _artist_match(artist, cand.get('singers')) or at in ca or ca in at:
            s += 24
        else:
            s -= 20                  # 歌手不符：多半是翻唱或同名不同曲
    elif at and not ca:
        s -= 8
    cd = _parse_duration_sec(cand.get('duration'))
    wd = float(duration or 0)
    if wd > 0 and cd > 0:
        diff = abs(wd - cd)
        if diff <= 2:
            s += 14
        elif diff <= 5:
            s += 10
        elif diff <= 10:
            s += 5
        elif diff >= 25:
            s -= 12
    raw_low = str(title or '').lower()
    c_low = ct_raw.lower()
    for w in PREVIEW_NOISE_WORDS:
        if w in c_low and w not in raw_low:
            s -= 30
            break
    if ('live' in c_low or '现场' in c_low) and 'live' not in raw_low and '现场' not in raw_low:
        s -= 5
    return s


def _preview_pick(title, artist, duration):
    """按 歌名+歌手 搜索并挑出最匹配的一首在线歌曲；找不到足够匹配的返回 None"""
    title = str(title or '').strip()
    artist = str(artist or '').strip()
    variants = []

    def add(kw):
        kw = ' '.join(str(kw or '').split())
        if kw and kw not in variants:
            variants.append(kw)

    add((title + ' ' + artist).strip())
    base = _base_title(title)
    if base and base != title:
        add((base + ' ' + artist).strip())
    add(base or title)
    best, best_score, seen = None, -1e9, set()
    for kw in variants[:3]:
        for c in _preview_search(kw):
            sig = (_norm_text(c.get('songname')), _norm_text(c.get('singers')))
            if sig in seen:
                continue
            seen.add(sig)
            sc = _preview_score(title, artist, duration, c)
            if sc > best_score:
                best, best_score = c, sc
        if best_score >= 80:
            break
    if best is None or best_score < 60:
        return None
    return best


def resolve_preview(title, artist='', album='', duration=0, quality_key='', sources=None, force=False):
    """合集在线试听取链：搜索匹配 → 洛雪音源取直链 → 生成服务端代理流地址（不保存任何音频文件）"""
    title = str(title or '').strip()
    artist = str(artist or '').strip()
    if not title:
        return {'error': '缺少歌名，无法在线试听'}
    try:
        duration = float(duration or 0)
    except (TypeError, ValueError):
        duration = 0.0
    ck = '%s|%s' % (_norm_text(title), _norm_text(artist))
    now = time.time()
    with preview_lock:
        rec = preview_cache.get(ck)
    if rec and not force and now - rec['created'] < PREVIEW_CACHE_TTL:
        res = dict(rec['result'])
        res['cached'] = True
        return res
    cand = _preview_pick(title, artist, duration)
    if cand is None:
        return {'error': '在线没有找到「%s」的匹配音源，可稍后重试或切换试听音质'
                         % (title + (' - ' + artist if artist else ''))}
    info = {'name': cand.get('songname'), 'title': cand.get('songname'),
            'singer': cand.get('singers'), 'artist': cand.get('singers')}
    if cand.get('songmid'):
        info['songmid'] = cand['songmid']
        info['mid'] = cand['songmid']
    if cand.get('id'):
        info['id'] = cand['id']
        info['hash'] = str(cand['id'])
    preset = config.QUALITY_PRESETS.get(quality_key) or config.QUALITY_PRESETS.get(config.DEFAULT_QUALITY)
    qualities = list(preset['qualities'])
    srcs = [str(s) for s in (sources or []) if s][:20]
    if not srcs:
        try:
            srcs = list(list_sources().get('default') or [])
        except Exception:
            srcs = []
    got = _online_get_url(info, qualities, srcs)
    if not got or not got.get('url'):
        return {'error': '取链失败：在线音源暂时拿不到「%s」的可播直链，可切换试听音质或音源再试' % title}
    prune_online_tokens()
    token = hashlib.md5(('%s|%s|%s' % (got['url'], time.time(), random.random())).encode('utf-8')).hexdigest()
    with online_lock:
        online_tokens[token] = {'url': got['url'], 'created': time.time()}
    result = {
        'ok': True, 'token': token, 'stream': '/api/online/stream?token=' + token,
        'quality': got.get('quality') or '', 'source': got.get('source') or '',
        'title': title, 'artist': artist, 'album': str(album or ''),
        'duration': duration,
        'match': {'songname': cand.get('songname') or '', 'singers': cand.get('singers') or '',
                  'album': cand.get('album') or '', 'platform': cand.get('source') or '',
                  'duration': cand.get('duration') or ''},
    }
    with preview_lock:
        preview_cache[ck] = {'created': time.time(), 'result': result}
        if len(preview_cache) > 300:
            for k, _ in sorted(preview_cache.items(), key=lambda kv: kv[1]['created'])[:100]:
                preview_cache.pop(k, None)
    return dict(result)


# ---------------- 桌面字幕（桌面悬浮歌词：独立置顶透明窗口 subtitle_overlay.py） ----------------
# 页面把当前歌词行/下一行/播放状态推给服务端（内存中保存），悬浮窗定时轮询并绘制；
# 悬浮窗是一个独立的 Win32 分层窗口进程（GDI+ 逐像素透明文字），可拖动、滚轮缩放字号、右键关闭。
subtitle_lock = threading.RLock()
subtitle_proc = None
subtitle_state = {'playing': False, 'title': '', 'artist': '', 'line': '', 'next': '',
                  'updated': 0, 'idx': -1}


def subtitle_proc_alive():
    global subtitle_proc
    with subtitle_lock:
        p = subtitle_proc
        if p is None:
            return False
        if p.poll() is not None:
            subtitle_proc = None
            return False
        return True


def subtitle_start():
    """启动桌面字幕悬浮窗（已启动则直接返回）"""
    global subtitle_proc
    with subtitle_lock:
        if subtitle_proc is not None and subtitle_proc.poll() is None:
            return {'ok': True, 'enabled': True, 'pid': subtitle_proc.pid}
        script = os.path.join(BASE, 'subtitle_overlay.py')
        if not os.path.isfile(script):
            return {'error': '缺少桌面字幕组件（subtitle_overlay.py），请重新解压完整程序包'}
        py = sys.executable
        pw = os.path.join(os.path.dirname(py), 'pythonw.exe')
        if os.path.isfile(pw):
            py = pw
        data_dir = os.path.dirname(USER_CONFIG_PATH) or BASE
        args = [py, script, '--port', str(PORT), '--data-dir', data_dir]
        try:
            kwargs = {'cwd': BASE, 'close_fds': True}
            if os.name == 'nt':
                kwargs['creationflags'] = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
            subtitle_proc = subprocess.Popen(args, **kwargs)
        except Exception as e:
            return {'error': '启动桌面字幕失败：%s' % e}
        return {'ok': True, 'enabled': True, 'pid': subtitle_proc.pid}


def subtitle_stop():
    """关闭桌面字幕悬浮窗"""
    global subtitle_proc
    with subtitle_lock:
        p = subtitle_proc
        subtitle_proc = None
    if p is not None and p.poll() is None:
        try:
            p.terminate()
        except Exception:
            pass
        try:
            p.wait(timeout=2)
        except Exception:
            try:
                p.kill()
            except Exception:
                pass
    return {'ok': True, 'enabled': False}


def subtitle_update(body):
    """更新当前歌词状态（页面在切歌/换歌词/播放暂停/歌词行变化时推送）"""
    with subtitle_lock:
        subtitle_state['playing'] = bool(body.get('playing'))
        subtitle_state['title'] = str(body.get('title') or '')[:200]
        subtitle_state['artist'] = str(body.get('artist') or '')[:200]
        subtitle_state['line'] = str(body.get('line') or '')[:400]
        subtitle_state['next'] = str(body.get('next') or '')[:400]
        try:
            subtitle_state['idx'] = int(body.get('idx', -1))
        except (TypeError, ValueError):
            subtitle_state['idx'] = -1
        subtitle_state['updated'] = time.time()
        snap = dict(subtitle_state)
    snap['ok'] = True
    snap['enabled'] = subtitle_proc_alive()
    snap['settings'] = subtitle_cfg_public()
    return snap


def subtitle_snapshot():
    with subtitle_lock:
        snap = dict(subtitle_state)
    snap['ok'] = True
    snap['enabled'] = subtitle_proc_alive()
    snap['settings'] = subtitle_cfg_public()
    return snap


# ---------------- 设置：界面主题 / 字体 / 桌面歌词 / 一键删除 ----------------
DEFAULT_UI = {'preset': 'violet', 'bg': '#0b0e17', 'bg2': '#111626', 'accent': '#8b6cff',
              'accent2': '#ff6e9c', 'text': '#eef1f8', 'font_scale': 1.0}
UI_COLOR_FIELDS = ('bg', 'bg2', 'accent', 'accent2', 'text')
UI_FONT_MIN, UI_FONT_MAX = 0.85, 1.3


def _norm_hex_color(value, default=None):
    """规范化颜色为 #rrggbb（接受 #rgb / #rrggbb），非法返回 default"""
    v = str(value or '').strip()
    if re.fullmatch(r'#[0-9a-fA-F]{6}', v):
        return v.lower()
    if re.fullmatch(r'#[0-9a-fA-F]{3}', v):
        return ('#' + ''.join(c * 2 for c in v[1:])).lower()
    return default


def ui_settings_public():
    raw = config.load_user_config().get('ui')
    out = dict(DEFAULT_UI)
    if isinstance(raw, dict):
        for k in UI_COLOR_FIELDS:
            c = _norm_hex_color(raw.get(k), '')
            if c:
                out[k] = c
        try:
            fs = float(raw.get('font_scale'))
            out['font_scale'] = round(min(UI_FONT_MAX, max(UI_FONT_MIN, fs)), 3)
        except (TypeError, ValueError):
            pass
        if isinstance(raw.get('preset'), str) and raw.get('preset').strip():
            out['preset'] = raw['preset'].strip()[:20]
    return out


def update_ui_settings(patch):
    if not isinstance(patch, dict):
        return ui_settings_public()
    out = ui_settings_public()
    for k in UI_COLOR_FIELDS:
        if k in patch:
            c = _norm_hex_color(patch.get(k), '')
            if c:
                out[k] = c
    if isinstance(patch.get('preset'), str) and patch.get('preset').strip():
        out['preset'] = patch['preset'].strip()[:20]
    if 'font_scale' in patch:
        try:
            out['font_scale'] = round(min(UI_FONT_MAX, max(UI_FONT_MIN, float(patch.get('font_scale')))), 3)
        except (TypeError, ValueError):
            pass
    try:
        config.save_user_config({'ui': out})
    except Exception as e:
        print('保存界面设置失败:', e)
    return out


# 桌面歌词（subtitle_overlay.py）显示配置：与字幕窗共用数据目录的 subtitle.json（x / y / scale 由字幕窗写入）
SUBTITLE_CFG_PATH = os.path.join(os.path.dirname(USER_CONFIG_PATH) or BASE, 'subtitle.json')
DEFAULT_SUBTITLE = {'played_color': '#ffffff', 'next_color': '#e8ecfa', 'scale': 1.0, 'locked': False}
SUBTITLE_SCALE_MIN, SUBTITLE_SCALE_MAX = 0.6, 1.8
subtitle_cfg_lock = threading.RLock()
_subtitle_cfg_cache = {'sig': None, 'data': {}}


def _read_subtitle_file():
    try:
        st = os.stat(SUBTITLE_CFG_PATH)
        sig = (st.st_mtime_ns, st.st_size)
    except OSError:
        return {}
    with subtitle_cfg_lock:
        if _subtitle_cfg_cache['sig'] == sig:
            return dict(_subtitle_cfg_cache['data'])
        try:
            with open(SUBTITLE_CFG_PATH, 'r', encoding='utf-8') as fp:
                d = json.load(fp)
            if not isinstance(d, dict):
                d = {}
        except Exception:
            d = {}
        _subtitle_cfg_cache['sig'] = sig
        _subtitle_cfg_cache['data'] = d
        return dict(d)


def subtitle_cfg_public():
    raw = _read_subtitle_file()
    out = dict(DEFAULT_SUBTITLE)
    pc = _norm_hex_color(raw.get('played_color'), '')
    if pc:
        out['played_color'] = pc
    nc = _norm_hex_color(raw.get('next_color'), '')
    if nc:
        out['next_color'] = nc
    try:
        out['scale'] = round(min(SUBTITLE_SCALE_MAX, max(SUBTITLE_SCALE_MIN, float(raw.get('scale')))), 3)
    except (TypeError, ValueError):
        pass
    out['locked'] = bool(raw.get('locked'))
    return out


def update_subtitle_cfg(patch):
    with subtitle_cfg_lock:
        raw = dict(_read_subtitle_file())
        if isinstance(patch, dict):
            for k in ('played_color', 'next_color'):
                if k in patch:
                    c = _norm_hex_color(patch.get(k), '')
                    if c:
                        raw[k] = c
            if 'scale' in patch:
                try:
                    raw['scale'] = round(min(SUBTITLE_SCALE_MAX, max(SUBTITLE_SCALE_MIN,
                                                              float(patch.get('scale')))), 3)
                except (TypeError, ValueError):
                    pass
            if 'locked' in patch:
                raw['locked'] = bool(patch.get('locked'))
        try:
            os.makedirs(os.path.dirname(SUBTITLE_CFG_PATH) or '.', exist_ok=True)
            tmp = SUBTITLE_CFG_PATH + '.tmp.%d' % os.getpid()
            with open(tmp, 'w', encoding='utf-8') as fp:
                json.dump(raw, fp, ensure_ascii=False)
            os.replace(tmp, SUBTITLE_CFG_PATH)
            _subtitle_cfg_cache['sig'] = None
            _subtitle_cfg_cache['data'] = {}
        except Exception as e:
            print('保存桌面歌词设置失败:', e)
    return subtitle_cfg_public()


def settings_payload():
    return {'ok': True, 'ui': ui_settings_public(), 'subtitle': subtitle_cfg_public(),
            'defaults': {'ui': dict(DEFAULT_UI), 'subtitle': dict(DEFAULT_SUBTITLE)}}


def apply_settings_post(body):
    if not isinstance(body, dict):
        body = {}
    if isinstance(body.get('ui'), dict):
        update_ui_settings(body['ui'])
    if isinstance(body.get('subtitle'), dict):
        update_subtitle_cfg(body['subtitle'])
    return settings_payload()


# ---------------- 一键删除：结束相关进程并清理程序生成的全部文件 ----------------
class _PE32W(ctypes.Structure):
    _fields_ = [
        ('dwSize', ctypes.c_ulong), ('cntUsage', ctypes.c_ulong), ('th32ProcessID', ctypes.c_ulong),
        ('th32DefaultHeapID', ctypes.c_void_p), ('th32ModuleID', ctypes.c_ulong),
        ('cntThreads', ctypes.c_ulong), ('th32ParentProcessID', ctypes.c_ulong),
        ('pcPriClassBase', ctypes.c_long), ('dwFlags', ctypes.c_ulong),
        ('szExeFile', ctypes.c_wchar * 260),
    ]


def _proc_image_path(pid):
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


def _list_process_images():
    """列出系统所有进程 (pid, 可执行文件完整路径)"""
    out = []
    if os.name != 'nt':
        return out
    try:
        k32 = ctypes.windll.kernel32
        snap = k32.CreateToolhelp32Snapshot(0x2, 0)   # TH32CS_SNAPPROCESS
        if not snap or snap == -1:
            return out
        try:
            pe = _PE32W()
            pe.dwSize = ctypes.sizeof(_PE32W)
            ok = k32.Process32FirstW(snap, ctypes.byref(pe))
            while ok:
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


def _path_norm(p):
    return os.path.normcase(os.path.normpath(p)) if p else ''


def _path_within(path, root):
    if not path or not root:
        return False
    p = _path_norm(path)
    r = _path_norm(root)
    return p == r or p.startswith(r.rstrip('\\/') + os.sep)


def _safe_delete_root(p):
    """防止误删磁盘根目录 / 用户主目录 / 桌面文档等个人目录 / 源码仓库"""
    if not p:
        return False
    rp = os.path.abspath(p)
    if os.path.dirname(rp) == rp:
        return False
    home = os.path.abspath(os.path.expanduser('~'))
    if _path_norm(rp) == _path_norm(home):
        return False
    for sub in ('Desktop', 'Documents', 'Downloads', 'Pictures', 'Videos', 'Music', 'AppData',
                '桌面', '文档', '下载', '图片', '音乐'):
        if _path_norm(rp) == _path_norm(os.path.join(home, sub)):
            return False
    if os.path.isdir(os.path.join(rp, '.git')):
        return False
    return True


def _uninstall_targets():
    """计算一键删除目标：数据根目录、程序目录（便携版）、外部自定义缓存目录、启动器 exe。
    「读取」的歌曲原位置（EXTRA_PATHS）绝不删除。"""
    data_root = os.path.abspath(os.path.dirname(USER_CONFIG_PATH) or BASE)
    base = os.path.abspath(BASE)
    items, kept = [], []
    if os.path.isdir(data_root) and _safe_delete_root(data_root):
        label = ('程序与数据目录（程序本体、配置、缓存歌曲、封面缓存）'
                 if os.path.normcase(data_root) == os.path.normcase(base)
                 else '程序数据目录（配置、缓存歌曲、歌词、封面缓存、合集、下载记录）')
        items.append({'id': 'main', 'path': data_root, 'label': label, 'required': True, 'external': False})
    elif os.path.isdir(data_root):
        kept.append({'label': '程序数据目录（位于受保护位置，未纳入删除）', 'path': data_root})
    if os.path.normcase(base) != os.path.normcase(data_root) and not _path_within(base, data_root) \
            and os.path.isdir(base) and _safe_delete_root(base):
        items.append({'id': 'base', 'path': base, 'label': '程序文件目录', 'required': True, 'external': False})
    if MUSIC_FOLDER and os.path.isdir(MUSIC_FOLDER):
        mf = os.path.abspath(MUSIC_FOLDER)
        covered = any(_path_within(mf, it['path']) for it in items)
        if not covered:
            refs_inside = any(_path_within(r, mf) or _path_within(mf, r) for r in EXTRA_PATHS)
            if _safe_delete_root(mf) and not refs_inside:
                items.append({'id': 'music', 'path': mf, 'external': True, 'required': False,
                              'label': '自定义缓存 / 下载目录（下载的歌曲、歌词、歌手图）'})
            else:
                kept.append({'label': '缓存 / 下载目录（含可能不属于本程序的歌曲，已保留）', 'path': mf})
    exe = os.environ.get('DHH_EXE_PATH') or ''
    if exe and os.path.isfile(exe) and not any(_path_within(exe, it['path']) for it in items):
        items.append({'id': 'exe', 'path': os.path.abspath(exe), 'external': True, 'required': False,
                      'label': '启动器程序（大杂烩音乐播放器 exe 本身）'})
    for r in EXTRA_PATHS:
        kept.append({'label': '原地读取的歌曲位置（不会删除）', 'path': r})
    mode = 'single' if (_path_within(base, data_root) and os.path.normcase(base) != os.path.normcase(data_root)) else (
        'portable' if os.path.normcase(base) == os.path.normcase(data_root) else 'custom')
    return {'ok': True, 'mode': mode, 'items': items, 'kept': kept}


def uninstall_plan():
    plan = _uninstall_targets()
    roots = [it['path'] for it in plan['items']]
    me = os.getpid()
    n = 0
    for pid, img in _list_process_images():
        if pid != me and img and any(_path_within(img, r) for r in roots):
            n += 1
    plan['processes'] = n
    return plan


def _prepare_uninstall(ids):
    plan = _uninstall_targets()
    by_id = {it['id']: it for it in plan['items']}
    if ids is None:
        ids = list(by_id.keys())
    if not isinstance(ids, list):
        return {'error': '参数格式不正确'}
    chosen = []
    for it in plan['items']:
        if it['required']:
            chosen.append(it['path'])
    for i in ids:
        it = by_id.get(str(i))
        if it and it['path'] not in chosen:
            chosen.append(it['path'])
    chosen = [p for p in chosen if os.path.exists(p)]
    if not chosen:
        return {'error': '没有可删除的文件'}
    return {'paths': chosen}


def _spawn_cleanup(paths):
    """用 PowerShell 延迟清理：等服务退出后循环尝试删除（最多约 30 秒，处理文件占用）"""
    if os.name != 'nt':
        return
    def q(t):
        return "'" + str(t).replace("'", "''") + "'"
    arr = ','.join(q(t) for t in paths)
    ps = (
        "Start-Sleep -Milliseconds 700;"
        "$targets = @(%s);"
        "for ($i = 0; $i -lt 60; $i++) {"
        "  $left = 0;"
        "  foreach ($t in $targets) {"
        "    if (Test-Path -LiteralPath $t) {"
        "      try { Remove-Item -LiteralPath $t -Recurse -Force -ErrorAction Stop } catch { }"
        "      if (Test-Path -LiteralPath $t) { $left++ }"
        "    }"
        "  }"
        "  if ($left -eq 0) { break }"
        "  Start-Sleep -Milliseconds 500"
        "}"
    ) % arr
    enc = base64.b64encode(ps.encode('utf-16le')).decode('ascii')
    sysroot = os.environ.get('SystemRoot', r'C:\Windows')
    ps_exe = os.path.join(sysroot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if not os.path.isfile(ps_exe):
        ps_exe = 'powershell.exe'
    # 注意：不能用 DETACHED_PROCESS（PowerShell 5.1 无控制台时会立刻静默退出、什么都不执行），
    # CREATE_NO_WINDOW 已经不会再弹出窗口
    flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0) | getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0)
    subprocess.Popen(
        [ps_exe, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
         '-EncodedCommand', enc],
        cwd=sysroot, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=flags, close_fds=True)


def _run_uninstall(paths):
    """一键删除：稍等响应发完 → 结束相关进程 → 启动延迟清理脚本 → 关闭服务退出"""
    time.sleep(0.5)
    me = os.getpid()
    try:
        subtitle_stop()
    except Exception:
        pass
    try:
        roots = list(paths)
        pids = []
        for pid, img in _list_process_images():
            if pid == me or not img:
                continue
            if any(_path_within(img, r) for r in roots):
                pids.append(pid)
        if pids:
            _kill_pids(pids)
    except Exception as e:
        print('结束相关进程失败:', e)
    try:
        safe = os.path.dirname(os.path.abspath(paths[0])) if paths else ''
        if safe and os.path.isdir(safe):
            os.chdir(safe)   # 离开待删目录，释放工作目录句柄
    except Exception:
        pass
    try:
        _spawn_cleanup(paths)
    except Exception as e:
        print('启动清理脚本失败:', e)
    try:
        shutdown_server()
    except Exception:
        pass
    threading.Timer(1.2, lambda: os._exit(0)).start()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        if '/api/' in self.path:
            print('[%s] %s' % (self.command, self.path))

    def _send(self, data, ctype='application/json; charset=utf-8', code=200):
        if isinstance(data, (dict, list)):
            data = json.dumps(data, ensure_ascii=False).encode('utf-8')
        elif isinstance(data, str):
            data = data.encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass

    def _file(self, path, ctype):
        if not os.path.isfile(path):
            self._send({'error': 'not found'}, code=404)
            return
        with open(path, 'rb') as fp:
            self._send(fp.read(), ctype)

    def _send_audio(self, path):
        """流式输出音频，支持 HTTP Range（浏览器 <audio> 拖动进度必需）"""
        if not os.path.isfile(path):
            self._send({'error': 'not found'}, code=404)
            return
        ext = os.path.splitext(path)[1].lower()
        ctype = {'.flac': 'audio/flac', '.mp3': 'audio/mpeg',
                 '.ogg': 'audio/ogg', '.wav': 'audio/wav',
                 '.m4a': 'audio/mp4', '.aac': 'audio/aac'}.get(ext, 'application/octet-stream')
        size = os.path.getsize(path)
        rng = self.headers.get('Range')
        start, end = 0, size - 1
        code = 200
        if rng:
            m = re.match(r'bytes=(\d*)-(\d*)', rng.strip())
            if m:
                s, e = m.group(1), m.group(2)
                if s:
                    start = int(s)
                    if e:
                        end = min(int(e), size - 1)
                elif e:  # bytes=-N 后缀：最后 N 字节
                    start = max(0, size - int(e))
                    end = size - 1
                if start > end or start >= size:
                    self.send_response(416)
                    self.send_header('Content-Range', 'bytes */%d' % size)
                    self.send_header('Content-Length', '0')
                    self.end_headers()
                    return
                code = 206
        length = end - start + 1
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Accept-Ranges', 'bytes')
        if code == 206:
            self.send_header('Content-Range', 'bytes %d-%d/%d' % (start, end, size))
        self.send_header('Content-Length', str(length))
        # 不缓存：避免服务重启/文件被替换后浏览器仍用旧的分片缓存导致播放卡住
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        try:
            with open(path, 'rb') as fp:
                fp.seek(start)
                left = length
                while left > 0:
                    chunk = fp.read(min(65536, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass

    def do_GET(self):
        u = urlparse(self.path)
        path = unquote(u.path)
        qs = parse_qs(u.query)
        if path in ('/', '/index.html'):
            return self._file(os.path.join(BASE, 'index.html'), 'text/html; charset=utf-8')
        if path == '/app.js':
            return self._file(os.path.join(BASE, 'app.js'), 'application/javascript; charset=utf-8')
        if path == '/style.css':
            return self._file(os.path.join(BASE, 'style.css'), 'text/css; charset=utf-8')
        if path == '/fx.js':
            return self._file(os.path.join(BASE, 'fx.js'), 'application/javascript; charset=utf-8')
        if path == '/manifest.webmanifest':
            return self._file(os.path.join(BASE, 'manifest.webmanifest'), 'application/manifest+json; charset=utf-8')
        if path == '/favicon.ico':
            return self._file(os.path.join(BASE, 'icons', 'icon-192.png'), 'image/png')
        if path.startswith('/icons/'):
            name = os.path.basename(path)
            if not re.fullmatch(r'[A-Za-z0-9_.-]+\.(png|svg|ico)', name):
                return self._send({'error': 'not found'}, code=404)
            ctype = 'image/png' if name.lower().endswith('.png') else (
                'image/svg+xml' if name.lower().endswith('.svg') else 'image/x-icon')
            return self._file(os.path.join(BASE, 'icons', name), ctype)
        if path.startswith('/covers/'):
            name = os.path.basename(path)
            ctype = 'image/png' if name.lower().endswith('.png') else 'image/jpeg'
            return self._file(os.path.join(COVER_DIR, name), ctype)
        if path.startswith('/images/'):
            name = os.path.basename(path)
            ctype = 'image/png' if name.lower().endswith('.png') else 'image/jpeg'
            return self._file(os.path.join(IMAGE_DIR, name), ctype)
        if path.startswith('/audio/'):
            # 优先按文件名定位（稳定标识，不受歌单增删导致的 id 偏移影响）
            fname = qs.get('file', [''])[0]
            if fname:
                t = track_by_file.get(fname.lower())
                p = _track_abs(t) if t else None
                if p:
                    return self._send_audio(p)
            tid = qs.get('id', [path.rsplit('/', 1)[-1]])[0]
            try:
                t = track_by_id[int(tid)]
                p = _track_abs(t)
                if p:
                    return self._send_audio(p)
                return self._send({'error': 'file missing'}, code=404)
            except (KeyError, ValueError):
                return self._send({'error': 'invalid track id'}, code=404)
        if path == '/api/version':
            return self._send({'sig': BOOT_SIG or code_sig(), 'pid': os.getpid(), 'base': BASE})
        if path == '/api/tracks':
            refresh_library_if_changed()   # 外部拷入/删除歌曲文件后自动重扫
            sig = hashlib.md5('|'.join(sorted(t['file'].lower() for t in tracks)).encode('utf-8')).hexdigest()
            return self._send({'tracks': tracks, 'folder': MUSIC_FOLDER,
                               'potplayer': os.path.exists(POTPLAYER), 'count': len(tracks), 'sig': sig})
        if path == '/api/now':
            return self._send(get_potplayer_status())
        if path == '/api/fx/status':
            return self._send(fx_status())
        if path == '/api/lyric':
            name = qs.get('name', [''])[0]
            file_arg = qs.get('file', [''])[0]
            # 用完整文件名（含版本后缀，如「隐形游乐场 (情绪过山车)」）精确匹配，避免多版本串词
            t = track_by_file.get(file_arg.lower()) if file_arg else None
            real = ''
            if t:
                real = t.get('name') or os.path.basename(t.get('path') or '')
            real = real or file_arg
            stem = os.path.splitext(os.path.basename(real))[0] if real else name
            stems = []
            for sname in (stem, name):
                if sname and sname not in stems:
                    stems.append(sname)
            # 查找顺序：手动指定/在线选定 → 歌曲所在文件夹（含子文件夹）→ 音乐库/歌词（含子文件夹）
            # → 音乐库（含子文件夹）→ 引用目录（含子文件夹）
            text, matched, source, found_path = find_local_lyric(t, stems)
            if not text and stems:
                cached_txt = lyrics.get(stems[0].lower(), '')
                if cached_txt:
                    text, matched, source = cached_txt, stems[0], 'cache'
            return self._send({'name': name, 'matched': matched, 'lrc': text,
                               'source': source,
                               'path': (os.path.basename(found_path) if found_path else ''),
                               'has_manual': bool(t and _find_manual_lyric(t))})
        if path == '/api/storage':
            return self._send(storage_info())
        if path == '/api/settings':
            return self._send(settings_payload())
        if path == '/api/playlist/hidden':
            return self._send({'items': playlist_hidden_items(), 'count': len(tracks)})
        if path == '/api/uninstall/plan':
            return self._send(uninstall_plan())
        if path == '/api/lyric/search':
            try:
                res = search_online_lyrics(qs.get('title', [''])[0], qs.get('artist', [''])[0],
                                           qs.get('duration', [''])[0], qs.get('q', [''])[0])
                # 当前曲目音频文件内嵌歌词优先作为第一条候选（与文件同源，最不容易串版本）
                farg = qs.get('file', [''])[0]
                t = track_by_file.get(farg.lower()) if farg else None
                emb = _read_embedded_lyric(t) if t else ''
                if emb and isinstance(res, dict):
                    res['items'] = [{
                        'source': 'embedded',
                        'title': t.get('title') or '',
                        'artist': t.get('artist') or '',
                        'album': t.get('album') or '',
                        'duration': float(t.get('duration') or 0),
                        'lrc': emb,
                        'match': 'embedded',
                    }] + list(res.get('items') or [])
            except Exception as e:
                return self._send({'error': '搜索歌词失败：%s' % e}, code=500)
            return self._send(res)
        if path == '/api/online/lyric':
            res = get_online_lyric(qs.get('title', [''])[0], qs.get('artist', [''])[0],
                                   qs.get('album', [''])[0], qs.get('duration', [''])[0])
            return self._send(res)
        if path == '/api/covers/status':
            return self._send(cover_status())
        if path == '/api/online/cover':
            cover = online_cover(qs.get('title', [''])[0], qs.get('artist', [''])[0],
                                 qs.get('album', [''])[0])
            return self._send({'cover': cover})
        if path == '/api/history':
            with lock:
                return self._send({'history': play_history[-50:]})
        if path == '/api/dl/status':
            return self._send(read_dl_status())
        if path == '/api/dl/sources':
            return self._send(list_sources(force=('refresh' in qs)))
        if path == '/api/lan':
            return self._send(lan_payload())
        if path == '/api/collections':
            return self._send(collections_summary())
        if path == '/api/collections/detail':
            return self._send(collection_detail(qs.get('id', [''])[0]))
        if path == '/api/subtitle/state':
            return self._send(subtitle_snapshot())
        if path == '/api/online/stream':
            tok = qs.get('token', [''])[0]
            with online_lock:
                rec = online_tokens.get(tok)
            if not rec:
                return self._send({'error': '在线链接已失效，请重新点选歌曲'}, code=404)
            return stream_online_audio(self, rec['url'], self.headers.get('Range'))
        return self._send({'error': 'not found'}, code=404)

    def _handle_import(self, qs):
        """原始二进制上传：?name=文件名。音频存入音乐库，.lrc 存入 音乐库/歌词"""
        raw_name = (qs.get('name', [''])[0] or '').replace('\\', '/').split('/')[-1].strip()
        if not raw_name:
            return self._send({'error': '缺少文件名'}, code=400)
        safe = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', raw_name).strip(' .')
        stem, ext = os.path.splitext(safe)
        ext = ext.lower()
        if not stem:
            return self._send({'error': '文件名无效'}, code=400)
        if ext == '.lrc':
            dest_dir, kind = LYRIC_FOLDER, 'lyric'
        elif ext in meta.AUDIO_EXTS:
            dest_dir, kind = MUSIC_FOLDER, 'music'
        else:
            return self._send({'error': '不支持的格式：' + (ext or '未知')}, code=400)
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return self._send({'error': '空文件'}, code=400)
        try:
            os.makedirs(dest_dir, exist_ok=True)
        except OSError as e:
            return self._send({'error': '无法创建目录：%s' % e}, code=500)
        target = os.path.join(dest_dir, safe)
        skipped = False
        remaining = length
        if os.path.isfile(target) and os.path.getsize(target) == length:
            skipped = True
            while remaining > 0:   # 同名同大小已存在：跳过但仍需把请求体读完
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
        else:
            if os.path.isfile(target):
                i = 1
                while os.path.exists(os.path.join(dest_dir, '%s (%d)%s' % (stem, i, ext))):
                    i += 1
                target = os.path.join(dest_dir, '%s (%d)%s' % (stem, i, ext))
            tmp = target + '.part'
            try:
                with open(tmp, 'wb') as fp:
                    while remaining > 0:
                        chunk = self.rfile.read(min(65536, remaining))
                        if not chunk:
                            break
                        fp.write(chunk)
                        remaining -= len(chunk)
                if remaining > 0:
                    raise IOError('连接中断，文件不完整')
                os.replace(tmp, target)
            except Exception as e:
                try:
                    os.remove(tmp)
                except OSError:
                    pass
                return self._send({'error': '写入失败：%s' % e}, code=500)
        return self._send({'ok': True, 'name': os.path.basename(target), 'kind': kind,
                           'size': os.path.getsize(target), 'skipped': skipped})

    def do_POST(self):
        u = urlparse(self.path)
        path = unquote(u.path)
        qs = parse_qs(u.query)
        if path == '/api/import':
            return self._handle_import(qs)
        if path in LAN_LOCAL_ONLY and not _is_loopback_client(self):
            # 手机/局域网访问：只开放听歌、搜索、合集等日常功能，涉及电脑文件/进程的操作只能在电脑本机做
            length = int(self.headers.get('Content-Length', 0) or 0)
            if length:
                try:
                    left = length
                    while left > 0:
                        chunk = self.rfile.read(min(65536, left))
                        if not chunk:
                            break
                        left -= len(chunk)
                except Exception:
                    pass
            return self._send({'error': '这个操作只能在电脑本机进行（手机端暂不支持）'}, code=403)
        length = int(self.headers.get('Content-Length', 0))
        body = {}
        if length:
            try:
                body = json.loads(self.rfile.read(length).decode('utf-8'))
            except Exception:
                body = {}
        if path == '/api/library/pick':
            kind = body.get('kind') or 'files'
            if kind not in ('files', 'folder'):
                kind = 'files'
            paths, err = _pick_paths(kind)
            if err:
                return self._send({'error': err}, code=500)
            return self._send({'ok': True, 'paths': paths, 'cancelled': not paths})
        if path == '/api/library/refs':
            raw = body.get('paths')
            if not isinstance(raw, list) or not raw:
                return self._send({'error': '缺少要读取的路径'}, code=400)
            try:
                return self._send(_add_refs(raw[:300]))
            except Exception as e:
                return self._send({'error': '添加读取目录失败：%s' % e}, code=500)
        if path == '/api/library/refs/remove':
            raw = body.get('paths') if isinstance(body.get('paths'), list) else [body.get('path')]
            try:
                return self._send(_remove_refs(raw[:300]))
            except Exception as e:
                return self._send({'error': '移除读取目录失败：%s' % e}, code=500)
        if path == '/api/lyric/apply':
            file_arg = str(body.get('file') or '')
            lrc = str(body.get('lrc') or '').replace('\r\n', '\n').replace('\r', '\n').strip()
            if not _has_timed_lrc(lrc):
                return self._send({'error': '歌词内容为空或没有时间轴，无法应用'}, code=400)
            t = track_by_file.get(file_arg.lower()) if file_arg else None
            saved = False
            if t:
                try:
                    _save_manual_lyric(t, lrc)
                    saved = True
                except Exception as e:
                    return self._send({'error': '保存歌词失败：%s' % e}, code=500)
            return self._send({'ok': True, 'saved': saved, 'lrc': lrc})
        if path == '/api/lyric/pick':
            file_arg = str(body.get('file') or '')
            paths, err = _pick_paths('lyric')
            if err:
                return self._send({'error': err}, code=500)
            if not paths:
                return self._send({'cancelled': True})
            src = paths[0]
            text = _read_text_auto(src).replace('\r\n', '\n').replace('\r', '\n').strip()
            if not _has_timed_lrc(text):
                return self._send({'error': '所选文件不是带时间轴的 .lrc 歌词：' + os.path.basename(src)}, code=400)
            t = track_by_file.get(file_arg.lower()) if file_arg else None
            saved = False
            if t:
                try:
                    _save_manual_lyric(t, text)
                    saved = True
                except Exception as e:
                    return self._send({'error': '保存歌词失败：%s' % e}, code=500)
            return self._send({'ok': True, 'saved': saved, 'lrc': text,
                               'filename': os.path.basename(src)})
        if path == '/api/storage':
            try:
                ok, info = _set_music_folder(body.get('music_folder'), bool(body.get('move')))
            except Exception as e:
                return self._send({'error': '更改缓存目录失败：%s' % e}, code=500)
            try:
                print('[storage] 更改缓存目录 -> %s' % (info if ok else ('失败: ' + str(info))), flush=True)
            except Exception:
                pass
            if not ok:
                return self._send({'error': info}, code=400)
            return self._send(dict({'ok': True}, **info))
        if path == '/api/settings':
            return self._send(apply_settings_post(body))
        if path == '/api/playlist/remove':
            return self._send(playlist_remove(body))
        if path == '/api/playlist/restore':
            return self._send(playlist_restore(body))
        if path == '/api/tracks/delete':
            return self._send(delete_local_track(body))
        if path == '/api/covers/fetch':
            return self._send(start_cover_fetch())
        if path == '/api/uninstall':
            if not _is_loopback_client(self):
                return self._send({'error': 'forbidden'}, code=403)
            if not body.get('confirm'):
                return self._send({'error': '缺少确认（confirm）'}, code=400)
            res = _prepare_uninstall(body.get('ids'))
            if res.get('error'):
                return self._send(res, code=400)
            paths = res['paths']
            threading.Thread(target=_run_uninstall, args=(paths,), daemon=True).start()
            return self._send({'ok': True, 'paths': paths, 'count': len(paths)})
        if path == '/api/shutdown':
            # 只允许本机调用：启动器升级单文件版时先让旧服务优雅退出，再替换程序目录
            if not _is_loopback_client(self):
                return self._send({'error': 'forbidden'}, code=403)
            self._send({'ok': True, 'pid': os.getpid()})
            threading.Thread(target=shutdown_server, daemon=True).start()
            return
        if path == '/api/play':
            files = body.get('files') or []
            index = int(body.get('index', 0))
            try:
                if files:
                    items = [track_by_file.get(f.lower()) for f in files]
                    items = [t for t in items if t]
                else:
                    items = [track_by_id.get(i) for i in (body.get('ids') or [])]
                    items = [t for t in items if t]
                order = [_track_abs(t) for t in items]
                order = [p for p in order if p]
                if not order:
                    return self._send({'error': '无效的曲目列表'}, code=400)
                index = max(0, min(index, len(order) - 1))
                queue = order[index:]
                n = launch_potplayer(queue)
                cur = items[index]
                with lock:
                    global current_id
                    current_id = cur['id']
                    play_history.append(cur['id'])
                    if len(play_history) > 200:
                        del play_history[:100]
                return self._send({'ok': True, 'title': cur['title'],
                                   'queued': n, 'id': cur['id']})
            except FileNotFoundError as e:
                return self._send({'error': str(e)}, code=500)
            except Exception as e:
                return self._send({'error': str(e)}, code=500)
        if path == '/api/control':
            action = body.get('action', '')
            mapping = {
                'toggle': VK_MEDIA_PLAY_PAUSE,
                'pause': VK_MEDIA_PLAY_PAUSE,
                'next': VK_MEDIA_NEXT_TRACK,
                'prev': VK_MEDIA_PREV_TRACK,
                'stop': VK_MEDIA_STOP,
            }
            if action in mapping:
                ok = send_media_key(mapping[action])
                return self._send({'ok': ok, 'action': action})
            return self._send({'error': 'unknown action'}, code=400)
        if path == '/api/rescan':
            load_catalog(force=True)
            return self._send({'ok': True, 'count': len(tracks)})
        if path == '/api/open':
            if not os.path.exists(POTPLAYER):
                return self._send({'error': '未找到 PotPlayer：' + POTPLAYER}, code=500)
            try:
                subprocess.Popen([POTPLAYER], close_fds=True)
                return self._send({'ok': True})
            except Exception as e:
                return self._send({'error': str(e)}, code=500)
        if path == '/api/fx/launch':
            if not os.path.isfile(FXSOUND_EXE):
                return self._send({'error': '未找到 FxSound：' + FXSOUND_EXE}, code=500)
            if not fx_driver_installed():
                # 首次使用：自动拉起管理员安装虚拟声卡驱动，前端随后轮询状态
                ok, msg, already = fx_setup_start()
                return self._send({'need_setup': True, 'ok': ok,
                                   'error': '' if ok else msg,
                                   'setup': fx_read_setup_state()}, code=409)
            try:
                subprocess.Popen([FXSOUND_EXE, '--run_minimized'], close_fds=True,
                                 creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
                return self._send({'ok': True})
            except Exception as e:
                return self._send({'error': str(e)}, code=500)
        if path == '/api/fx/setup':
            ok, msg, already = fx_setup_start()
            if not ok:
                return self._send({'error': msg}, code=500)
            return self._send({'ok': True, 'already': already,
                               'driver': fx_driver_installed(), 'setup': fx_read_setup_state()})
        if path == '/api/fx/control':
            if not fx_driver_installed():
                return self._send({'error': '音效驱动尚未安装，请先点击「一键启用音效」', 'need_setup': True}, code=409)
            ok, err, state = fx_control(body)
            if not ok:
                return self._send({'error': err}, code=500)
            return self._send({'ok': True, 'fx': state})
        if path == '/api/dl/search':
            kw = (body.get('keyword') or '').strip()
            if not kw:
                return self._send({'error': '请输入歌曲名或歌手'}, code=400)
            ok, info = start_search_worker(kw)
            if not ok:
                return self._send({'error': info}, code=409)
            return self._send({'ok': True, 'keyword': kw})
        if path == '/api/dl/download':
            keys = body.get('keys') or []
            if not isinstance(keys, list) or not keys:
                return self._send({'error': '请至少勾选一首歌曲'}, code=400)
            # 用户勾选的取链音源（文件名列表，按勾选顺序优先）；为空则用默认优先音源
            raw_sources = body.get('sources') or []
            sources = []
            if isinstance(raw_sources, list):
                for s in raw_sources:
                    fn = os.path.basename(str(s or '').replace('\\', '/')).strip()
                    if fn and fn not in sources:
                        sources.append(fn)
            sources = sources[:20]
            # 优先音质档：从预设映射到逐档回退列表；无效值退回默认（母带优先）
            qkey = str(body.get('quality') or config.DEFAULT_QUALITY)
            preset = config.QUALITY_PRESETS.get(qkey) or config.QUALITY_PRESETS[config.DEFAULT_QUALITY]
            qualities = list(preset['qualities'])
            # 任务开始时复制一份本次搜索结果缓存，供该任务独立使用
            ok, info = start_download_job([str(k) for k in keys[:50]], sources, qualities)
            if not ok:
                return self._send({'error': info}, code=409)
            return self._send({'ok': True, 'job_id': info, 'count': len(keys), 'sources': sources, 'quality': qkey})
        if path == '/api/online/url':
            # 在线播放取链：按搜索结果 key 找到原始元数据，取直链并生成服务端代理地址
            key = str(body.get('key') or '').strip()
            env = os.environ.copy()
            env['DHH_SOURCES'] = SOURCE_DIR
            cache = None
            try:
                with open(os.path.join(DL_WORK_DIR, 'last_search.json'), 'r', encoding='utf-8') as fp:
                    cache = json.load(fp)
            except Exception:
                pass
            # 插播队列自带歌曲元数据，优先使用；否则回退到最近一次搜索缓存
            d = body.get('meta')
            if not isinstance(d, dict) or not d.get('songname'):
                d = (cache or {}).get(key)
            if not d:
                return self._send({'error': '搜索结果已过期，请重新搜索这首歌'}, code=404)
            raw_sources = body.get('sources') or []
            sources = []
            if isinstance(raw_sources, list):
                for s in raw_sources:
                    fn = os.path.basename(str(s or '').replace('\\', '/')).strip()
                    if fn and fn not in sources:
                        sources.append(fn)
            sources = sources[:20]
            qkey = str(body.get('quality') or config.DEFAULT_QUALITY)
            preset = config.QUALITY_PRESETS.get(qkey) or config.QUALITY_PRESETS[config.DEFAULT_QUALITY]
            info = {
                'name': d.get('songname'), 'title': d.get('songname'),
                'singer': d.get('singers'), 'artist': d.get('singers'),
            }
            if d.get('songmid'):
                info['songmid'] = d['songmid']; info['mid'] = d['songmid']
            if d.get('id'):
                info['id'] = d['id']; info['hash'] = str(d['id'])
            got = _online_get_url(info, list(preset['qualities']), sources)
            if not got or not got.get('url'):
                return self._send({'error': '取链失败：该音源暂未提供可播直链，可换音质档或音源，或点搜歌下载重试'}, code=502)
            prune_online_tokens()
            token = hashlib.md5(('%s|%s|%s' % (got['url'], time.time(), random.random())).encode('utf-8')).hexdigest()
            with online_lock:
                online_tokens[token] = {'url': got['url'], 'created': time.time()}
            return self._send({'ok': True, 'token': token,
                               'stream': '/api/online/stream?token=' + token,
                               'quality': got['quality'], 'source': got['source'],
                               'title': d.get('songname'), 'artist': d.get('singers'),
                               'album': d.get('album'), 'duration': d.get('duration')})
        if path == '/api/dl/cancel':
            jid = str(body.get('id') or body.get('job_id') or '').strip()
            if not jid:
                return self._send({'error': '缺少任务 id'}, code=400)
            ok, info = cancel_download_job(jid)
            if not ok:
                return self._send({'error': info}, code=409)
            return self._send({'ok': True, 'id': info})
        if path == '/api/dl/dismiss':
            jid = str(body.get('id') or body.get('job_id') or '').strip()
            if not jid:
                return self._send({'error': '缺少任务 id'}, code=400)
            ok, info = dismiss_download_job(jid)
            if not ok:
                return self._send({'error': info}, code=409)
            return self._send({'ok': True, 'id': info})
        if path == '/api/collections/refresh':
            r = refresh_collections()
            if r.get('error'):
                return self._send(r, code=500)
            return self._send(r)
        if path == '/api/collections/create':
            r = create_custom_collection(body.get('name'), body.get('song'))
            if r.get('error'):
                return self._send(r, code=400)
            return self._send(r)
        if path == '/api/collections/rename':
            r = rename_custom_collection(str(body.get('id') or ''), body.get('name'))
            if r.get('error'):
                return self._send(r, code=400)
            return self._send(r)
        if path == '/api/collections/delete':
            r = delete_custom_collection(str(body.get('id') or ''))
            if r.get('error'):
                return self._send(r, code=400)
            return self._send(r)
        if path == '/api/collections/songs/add':
            r = add_song_to_collection(str(body.get('id') or ''), body.get('song'))
            if r.get('error'):
                return self._send(r, code=400)
            return self._send(r)
        if path == '/api/collections/songs/remove':
            r = remove_song_from_collection(str(body.get('id') or ''), body.get('index'), body.get('song'))
            if r.get('error'):
                return self._send(r, code=400)
            return self._send(r)
        if path == '/api/subtitle/state':
            return self._send(subtitle_update(body))
        if path == '/api/subtitle/toggle':
            want = body.get('on')
            if want is None:
                want = not subtitle_proc_alive()
            r = subtitle_start() if want else subtitle_stop()
            if r.get('error'):
                return self._send(r, code=500)
            return self._send(r)
        if path == '/api/preview/resolve':
            # 合集在线试听：按歌名+歌手匹配在线音源并生成代理流地址（只读流式播放，不落盘）
            raw_sources = body.get('sources') or []
            srcs = []
            if isinstance(raw_sources, list):
                for s in raw_sources:
                    fn = os.path.basename(str(s or '').replace('\\', '/')).strip()
                    if fn and fn not in srcs:
                        srcs.append(fn)
            res = resolve_preview(body.get('title'), body.get('artist'), body.get('album') or '',
                                  body.get('duration') or 0, str(body.get('quality') or ''),
                                  srcs, bool(body.get('force')))
            if res.get('error'):
                return self._send(res, code=502)
            return self._send(res)
        return self._send({'error': 'not found'}, code=404)


CODE_FILES = ('server.py', 'config.py', 'meta.py', 'cover_fetch.py', 'dl_worker.py', 'fx_setup.py',
              'subtitle_overlay.py', 'qr_mini.py',
              'index.html', 'app.js', 'style.css', 'fx.js', 'lx_sandbox.js', 'pinyin_map.json')

SERVER = None   # 当前 HTTP 服务实例（供 /api/shutdown 优雅退出）
BOOT_SIG = ''   # 服务启动时计算的代码指纹（判断磁盘上的程序是否已更新）


def code_sig():
    """当前程序代码指纹：启动器用它判断正在运行的服务是否已是本地最新版本。"""
    h = hashlib.sha256()
    for fn in CODE_FILES:
        p = os.path.join(BASE, fn)
        try:
            with open(p, 'rb') as fp:
                data = fp.read()
        except OSError:
            continue
        h.update(fn.encode('utf-8'))
        h.update(len(data).to_bytes(8, 'big'))
        h.update(data)
    return h.hexdigest()[:16]


def shutdown_server():
    """优雅停掉服务：结束本进程启动的下载/搜索子进程，再关闭 HTTP 监听。
    单文件版升级替换解压目录前，启动器会调用 /api/shutdown 让旧服务先退出，
    避免旧 python 进程占用目录导致新版本无法替换。"""
    try:
        subtitle_stop()   # 桌面字幕悬浮窗随服务一起关闭
    except Exception:
        pass
    try:
        with dl_lock:
            procs = [j.get('proc') for j in dl_jobs.values()]
            if search_proc is not None:
                procs.append(search_proc)
        for p in procs:
            try:
                if p is not None and p.poll() is None:
                    p.terminate()
            except Exception:
                pass
    except Exception:
        pass
    srv = SERVER
    if srv is not None:
        try:
            srv.shutdown()
        except Exception:
            pass
        try:
            srv.server_close()
        except Exception:
            pass


def main():
    global SERVER, BOOT_SIG
    BOOT_SIG = code_sig()
    load_catalog()
    try:
        load_collections()   # 首次运行用随包合集种子初始化数据目录的 collections.json
    except Exception as e:
        print('加载合集失败:', e)
    init_dl_jobs()
    if not os.path.exists(POTPLAYER):
        print('警告：未找到 PotPlayer，请检查 config.json 中的 potplayer 或安装目录')
    else:
        print('PotPlayer 已就绪:', POTPLAYER)
    print('音源目录:', SOURCE_DIR, '· Node:', NODE_EXE)
    listen_host = '0.0.0.0' if LAN_ACCESS else '127.0.0.1'
    server = ThreadingHTTPServer((listen_host, PORT), Handler)
    SERVER = server
    print('=' * 56)
    print('  大杂烩 · 可视化音乐播放界面')
    print('  打开: http://127.0.0.1:%d' % PORT)
    if LAN_ACCESS:
        for _ip in _lan_ips():
            print('  手机访问（同一 Wi-Fi）: http://%s:%d' % (_ip, PORT))
    print('  音乐库: %s (%d 首)' % (MUSIC_FOLDER, len(tracks)))
    print('  按 Ctrl+C 停止服务')
    print('=' * 56)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\n已停止')
        server.shutdown()


if __name__ == '__main__':
    main()

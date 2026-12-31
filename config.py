# -*- coding: utf-8 -*-
"""运行配置与路径解析（本地开发 / 便携发行版共用）

- 本地开发：没有 config.json 时沿用个人环境（D:\\大杂烩、已安装的 PotPlayer、本机 node）
- 便携发行版：同目录放 config.json，用相对路径指向包内的 音乐库 / 音源 / runtime / PotPlayer
"""
import os
import json
import shutil

BASE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE, 'config.json')


def _load_config():
    try:
        with open(CONFIG_PATH, 'r', encoding='utf-8') as fp:
            data = json.load(fp)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


CFG = _load_config()


def _resolve(value):
    """config 里的相对路径按程序目录解析"""
    if not value:
        return ''
    value = os.path.expandvars(os.path.expanduser(str(value)))
    return value if os.path.isabs(value) else os.path.normpath(os.path.join(BASE, value))


def _data_root():
    """用户配置（更改过的存储目录、引用目录）存放位置：
    - 单文件 exe：解压目录是 %LOCALAPPDATA%\\大杂烩音乐播放器\\app，配置放到上一级数据目录，升级不丢；
    - 便携目录：直接放在程序目录（config.json 旁边），随文件夹一起拷走；
    - 可用环境变量 DHH_DATA_DIR 指定。"""
    env = os.environ.get('DHH_DATA_DIR')
    if env:
        return env
    parent = os.path.dirname(BASE)
    bn = os.path.basename(BASE).lower()
    versioned = bn.startswith('app-') and len(bn) == 12 and all(c in '0123456789abcdef' for c in bn[4:])
    if (bn == 'app' or versioned) and os.path.basename(parent) == '大杂烩音乐播放器':
        return parent
    return BASE


USER_CONFIG_PATH = os.path.join(_data_root(), 'user_config.json')


def load_user_config():
    try:
        with open(USER_CONFIG_PATH, 'r', encoding='utf-8') as fp:
            data = json.load(fp)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_user_config(patch):
    """合并写入用户配置（原子替换），返回最新配置。"""
    data = load_user_config()
    if isinstance(patch, dict):
        data.update(patch)
    root = os.path.dirname(USER_CONFIG_PATH) or '.'
    os.makedirs(root, exist_ok=True)
    tmp = USER_CONFIG_PATH + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as fp:
        json.dump(data, fp, ensure_ascii=False, indent=2)
    os.replace(tmp, USER_CONFIG_PATH)
    return data


USER_CFG = load_user_config()


def _clean_user_refs(values):
    out = []
    if not isinstance(values, (list, tuple)):
        return out
    for v in values:
        p = _resolve(v)
        if p and p not in out:
            out.append(p)
    return out


def _first_file(*cands):
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return ''


def _first_dir(*cands):
    for c in cands:
        if c and os.path.isdir(c):
            return c
    return ''


def _same_path(a, b):
    try:
        return os.path.normcase(os.path.normpath(a)) == os.path.normcase(os.path.normpath(b))
    except Exception:
        return False


def _default_music_folder():
    """程序默认的缓存/下载目录（单文件版在数据根目录，便携版在程序目录）"""
    return os.path.join(_data_root(), '音乐库')


def save_program_config(patch):
    """更新程序目录的 config.json（保留其它字段，原子替换）。
    界面「更改目录」时与 user_config.json 同步写入，用户手动改 config.json 也能生效。"""
    data = _load_config()
    if isinstance(patch, dict):
        data.update(patch)
    tmp = CONFIG_PATH + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as fp:
        json.dump(data, fp, ensure_ascii=False, indent=2)
    os.replace(tmp, CONFIG_PATH)
    return data


# 音乐库（下载缓存目录）优先级：
#   环境变量 DHH_MUSIC >
#   config.json 里手动改过的其它路径（与程序默认目录不同） >
#   user_config.json（界面「更改目录」保存的） >
#   config.json 的默认值 > 兼容个人环境 D:\大杂烩 > 程序目录/音乐库
_env_m = _resolve(os.environ.get('DHH_MUSIC'))
_cfg_m = _resolve(CFG.get('music_folder'))
_user_m = _resolve(USER_CFG.get('music_folder'))
if _cfg_m and not (_same_path(_cfg_m, _default_music_folder()) or _same_path(_cfg_m, _resolve('音乐库'))):
    _picked_m = _cfg_m          # 用户在 config.json 里手动指定了其它目录
else:
    _picked_m = _user_m or _cfg_m
MUSIC_FOLDER = _env_m or _picked_m
if not MUSIC_FOLDER:
    MUSIC_FOLDER = r'D:\大杂烩' if os.path.isdir(r'D:\大杂烩') else os.path.join(BASE, '音乐库')
LYRIC_FOLDER = os.path.join(MUSIC_FOLDER, '歌词')
IMAGE_DIR = os.path.join(MUSIC_FOLDER, 'images')
COVER_DIR = os.path.join(_data_root(), 'covers')   # 封面缓存放数据根目录：单文件版升级替换 app 目录也不会丢

# 引用目录：用户通过「读取歌曲/文件夹」添加的原位置目录或单曲文件，只读取不复制
EXTRA_PATHS = [p for p in _clean_user_refs(USER_CFG.get('extra_paths')) if p != MUSIC_FOLDER]

# 洛雪音源目录：环境变量 DHH_SOURCES > config 指定 > 程序目录/音源 > 个人环境 D:\大杂烩\music\音源
SOURCE_DIR = _first_dir(
    _resolve(os.environ.get('DHH_SOURCES')),
    _resolve(CFG.get('sources_folder')),
    os.path.join(BASE, '音源'),
    os.path.join(BASE, 'sources'),
    r'D:\大杂烩\music\音源',
) or os.path.join(BASE, '音源')

# 默认勾选的取链音源（按顺序优先）；实际以音源目录中存在的文件为准
DEFAULT_SOURCES = [str(x) for x in (CFG.get('default_sources') or ['栖弦Dev1.1.2蛊.js', '裤佬SVIP音源(二改整合版) （优+）v3.1.0.js', '椰子音源 春·清明.js'])]

# 优先音质档：key -> 说明 + 逐档回退的音质列表（从所选档起向下回退，绝不尝试更高档）
# 注意：320k / 128k / 192k 等低码率档容易取到串歌（不是搜索的那首）或取链失败，
# 已从可选档位和回退链中彻底移除，只保留无损档（master / hires / flac24bit / flac）
QUALITY_PRESETS = {
    'master': {'label': '母带优先（最高音质·最慢）', 'qualities': ['master', 'hires', 'flac24bit', 'flac']},
    'hires':  {'label': 'Hi-Res / 无损',          'qualities': ['hires', 'flac24bit', 'flac']},
    'flac':   {'label': 'FLAC 无损（较快）',       'qualities': ['flac']},
}
DEFAULT_QUALITY = 'master'

# PotPlayer：config 指定 > 程序目录/PotPlayer > 已安装路径
POTPLAYER = _first_file(
    _resolve(CFG.get('potplayer')),
    os.path.join(BASE, 'PotPlayer', 'PotPlayer64.exe'),
    os.path.join(BASE, 'PotPlayer', 'PotPlayerMini64.exe'),
    r'C:\Program Files\DAUM\PotPlayer\PotPlayer64.exe',
) or r'C:\Program Files\DAUM\PotPlayer\PotPlayer64.exe'


def _find_node():
    """Node 运行时（执行洛雪音源沙盒）：config 指定 > 程序目录/runtime/node > PATH > 本机固定路径"""
    cfg_node = _resolve(os.environ.get('DHH_NODE')) or _resolve(CFG.get('node'))
    cands = [
        cfg_node,
        os.path.join(BASE, 'runtime', 'node', 'node.exe'),
        shutil.which('node') or '',
        r'C:\Users\Lenovo\.workbuddy\binaries\node\versions\22.22.2-2\node.exe',
    ]
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return 'node'


NODE_EXE = _find_node()
PORT = int(os.environ.get('DHH_PORT') or CFG.get('port') or 8765)
# 局域网访问：允许同一 Wi-Fi 下的手机/平板通过本机 IP 打开界面（默认开启；
# 便携版 config.json 写 "lan": false，或环境变量 DHH_LAN=0 可关闭，仅允许本机访问）
LAN_ACCESS = (os.environ.get('DHH_LAN', '').strip().lower() not in ('0', 'false', 'no', 'off')
              and CFG.get('lan', True) is not False)

# FxSound：系统级音效增强，官方支持命令行调参（--status / --power / --preset / --set_effect / --set_band_gain ...）
# 便携包优先使用包内 FxSound；若目标电脑尚未安装虚拟音频驱动，需先运行包内官方安装器。
FXSOUND_EXE = _first_file(
    _resolve(CFG.get('fxsound_exe')),
    os.path.join(BASE, 'FxSound', 'FxSound.exe'),
    r'C:\Program Files\FxSound LLC\FxSound\FxSound.exe',
    r'C:\Program Files (x86)\FxSound LLC\FxSound\FxSound.exe',
) or os.path.join(BASE, 'FxSound', 'FxSound.exe')
FXSOUND_INSTALLER = _first_file(
    _resolve(CFG.get('fxsound_installer')),
    os.path.join(BASE, 'FxSound安装程序.exe'),
) or os.path.join(BASE, 'FxSound安装程序.exe')
FXSOUND_STATUS = _resolve(CFG.get('fxsound_status')) or os.path.join(
    os.environ.get('APPDATA', ''), 'FxSound', 'status.json')

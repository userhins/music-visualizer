# -*- coding: utf-8 -*-
"""FxSound 音效驱动一键准备助手（解压即用关键组件）

背景：FxSound 的系统级音效依赖一个虚拟声卡驱动（fxvad）。程序本体可以随包携带，
但驱动必须写入系统（需要一次管理员权限），这是 Windows 的硬性限制。

本脚本由 server.py 以普通权限拉起：
  1. 普通权限进程：通过 UAC 以管理员身份重新启动自身（用户只需在弹窗点一次「是」）。
  2. 管理员进程：
     - 用 FxSound 自带的驱动安装组件 fxdevcon64.exe install <fxvad.inf> 安装驱动
       （与官方安装器 DfxInstall 插件执行的命令一致，不安装程序到 Program Files）
     - 补一次 powercfg 延迟豁免、设备显示名设置
     - 若直接安装失败，则回退静默运行官方安装程序（FxSound安装程序.exe /silent）
  3. 每一步的进度/结果写入 --state 指定的 JSON 文件，server.py 轮询读取后反馈给前端。

用法（一般不用手动执行）：
  python fx_setup.py --base <程序目录> --state <状态文件> [--installer <官方安装器>]
"""
import argparse
import ctypes
import json
import os
import platform
import subprocess
import sys
import time
import winreg

NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
DRIVER_SERVICE_KEY = r'SYSTEM\CurrentControlSet\Services\fxvad'
DEFAULT_PROGRAMDATA_SETTINGS = '''<?xml version="1.0" encoding="UTF-8"?>
<PROPERTIES>
  <VALUE name="power" val="1"/>
  <VALUE name="hotkeys" val="1"/>
  <VALUE name="preset" val="General"/>
  <VALUE name="cmd_on_off" val="393297"/>
  <VALUE name="cmd_open_close" val="393285"/>
  <VALUE name="cmd_next_preset" val="393281"/>
  <VALUE name="cmd_previous_preset" val="393306"/>
  <VALUE name="cmd_change_output" val="393303"/>
</PROPERTIES>
'''


def is_admin():
    try:
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


def write_state(path, state, phase='', msg=''):
    if not path:
        return
    data = {'state': state, 'phase': phase, 'msg': msg, 'time': time.time()}
    try:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as fp:
            json.dump(data, fp, ensure_ascii=False)
        os.replace(tmp, path)
    except Exception:
        pass


def _decode(raw):
    for enc in ('utf-8', 'mbcs', 'gbk', 'latin-1'):
        try:
            return raw.decode(enc)
        except Exception:
            continue
    return ''


def run_cmd(cmd, cwd=None, timeout=120):
    """执行外部命令，返回 (returncode, 合并输出文本)"""
    try:
        p = subprocess.run(cmd, cwd=cwd, capture_output=True, timeout=timeout,
                           creationflags=NO_WINDOW)
        out = _decode((p.stdout or b'') + b'\n' + (p.stderr or b'')).strip()
        return p.returncode, out
    except subprocess.TimeoutExpired:
        return -1, '命令执行超时'
    except Exception as e:
        return -2, str(e)


def resolve_paths(base, installer_arg=''):
    """返回包内 FxSound 相关组件路径"""
    base = os.path.abspath(base)
    fx_dir = os.path.join(base, 'FxSound')
    if not os.path.isfile(os.path.join(fx_dir, 'FxSound.exe')):
        alt = os.path.join(os.path.dirname(base), 'FxSound')
        if os.path.isfile(os.path.join(alt, 'FxSound.exe')):
            fx_dir = alt
    arch = 'x64' if platform.machine().lower() in ('amd64', 'x86_64', 'arm64') else 'x86'
    drv_dir = os.path.join(fx_dir, 'Drivers', 'win10', arch)
    devcon = os.path.join(drv_dir, 'fxdevcon64.exe' if arch == 'x64' else 'fxdevcon32.exe')
    inf = os.path.join(drv_dir, 'fxvad.inf')
    apps_dir = os.path.join(fx_dir, 'Apps')
    inst = installer_arg if (installer_arg and os.path.isfile(installer_arg)) else ''
    if not inst:
        for cand in (os.path.join(base, 'FxSound安装程序.exe'),
                     os.path.join(os.path.dirname(base), 'FxSound安装程序.exe')):
            if os.path.isfile(cand):
                inst = cand
                break
    return {
        'base': base, 'fx_dir': fx_dir, 'drv_dir': drv_dir, 'devcon': devcon, 'inf': inf,
        'apps_dir': apps_dir, 'installer': inst,
        'exe': os.path.join(fx_dir, 'FxSound.exe'),
    }


def driver_installed(apps_dir):
    """驱动服务已注册，且设备检查未报 not found/failed"""
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, DRIVER_SERVICE_KEY):
            pass
    except OSError:
        return False
    drv_tool = os.path.join(apps_dir, 'DfxSetupDrv.exe')
    if os.path.isfile(drv_tool):
        rc, out = run_cmd([drv_tool, 'check'], cwd=apps_dir, timeout=10)
        low = (out or '').lower()
        if 'not found' in low or 'failed' in low:
            return False
    return True


def ensure_programdata_settings():
    """首次使用时补一份 FxSound 全局默认设置（官方安装器会释放这个文件）"""
    try:
        folder = os.path.join(os.environ.get('ProgramData', r'C:\ProgramData'), 'FxSound')
        path = os.path.join(folder, 'FxSound.settings')
        if not os.path.isfile(path):
            os.makedirs(folder, exist_ok=True)
            with open(path, 'w', encoding='utf-8') as fp:
                fp.write(DEFAULT_PROGRAMDATA_SETTINGS)
    except Exception:
        pass


def try_install_via_devcon(paths, state_path):
    devcon, inf, drv_dir = paths['devcon'], paths['inf'], paths['drv_dir']
    if not (os.path.isfile(devcon) and os.path.isfile(inf)):
        return False, '包内缺少驱动安装组件：%s' % drv_dir
    rc, out = run_cmd([devcon, 'install', inf], cwd=drv_dir, timeout=120)
    for _ in range(12):
        if driver_installed(paths['apps_dir']):
            return True, out
        time.sleep(0.5)
    return False, 'fxdevcon 返回 %s：%s' % (rc, (out or '')[:200])


def try_install_via_official(paths, state_path):
    inst = paths['installer']
    if not (inst and os.path.isfile(inst)):
        return False, '未找到官方安装程序'
    write_state(state_path, 'running', 'installer', '正在运行 FxSound 官方安装程序（自动模式）…')
    old_cwd = os.getcwd()
    try:
        os.chdir(os.path.dirname(inst))
    except Exception:
        pass
    try:
        rc, out = run_cmd([inst, '/silent'], cwd=os.path.dirname(inst), timeout=600)
    finally:
        try:
            os.chdir(old_cwd)
        except Exception:
            pass
    for _ in range(20):
        if driver_installed(paths['apps_dir']):
            return True, out
        time.sleep(1)
    return False, '官方安装程序返回 %s：%s' % (rc, (out or '')[:200])


def post_install(paths):
    """驱动就绪后的附加设置（失败不影响主流程）"""
    try:
        powercfg = os.path.join(os.environ.get('SystemRoot', r'C:\Windows'), 'System32', 'powercfg.exe')
        run_cmd([powercfg if os.path.isfile(powercfg) else 'powercfg',
                 '-REQUESTSOVERRIDE', 'DRIVER', 'FxSound Audio Enhancer', 'SYSTEM'], timeout=15)
    except Exception:
        pass
    drv_tool = os.path.join(paths['apps_dir'], 'DfxSetupDrv.exe')
    if os.path.isfile(drv_tool):
        run_cmd([drv_tool, 'setname'], cwd=paths['apps_dir'], timeout=15)
        run_cmd([drv_tool, 'seticon'], cwd=paths['apps_dir'], timeout=15)
    ensure_programdata_settings()


def elevated_flow(args, paths):
    state_path = args.state
    write_state(state_path, 'running', 'check', '正在检查音效驱动…')
    if driver_installed(paths['apps_dir']):
        write_state(state_path, 'done', 'check', '音效驱动已就绪')
        return 0

    write_state(state_path, 'running', 'driver', '正在安装 FxSound 虚拟声卡驱动…')
    ok, detail = try_install_via_devcon(paths, state_path)
    if not ok:
        # 直接装驱动失败：回退到官方安装程序静默安装（会顺带装上驱动与程序本体）
        ok, detail2 = try_install_via_official(paths, state_path)
        if not ok:
            msg = '音效驱动安装失败：%s；%s' % (detail, detail2)
            write_state(state_path, 'error', 'failed', msg[:300])
            return 1

    write_state(state_path, 'running', 'post', '驱动已安装，正在完成收尾设置…')
    post_install(paths)
    write_state(state_path, 'done', 'done', '音效驱动安装完成')
    return 0


def relaunch_as_admin(args):
    """通过 UAC 以管理员身份重启自身；成功交给新进程写状态，这里只处理失败"""
    script = os.path.abspath(__file__)
    exe = sys.executable
    sibling_pw = os.path.join(os.path.dirname(exe), 'pythonw.exe')
    if os.path.isfile(sibling_pw):
        exe = sibling_pw
    params = subprocess.list2cmdline([script, '--elevated', '--base', args.base,
                                      '--state', args.state, '--installer', args.installer or ''])
    try:
        rc = ctypes.windll.shell32.ShellExecuteW(None, 'runas', exe, params,
                                                 os.path.dirname(script), 0)
    except Exception as e:
        write_state(args.state, 'error', 'elevate', '无法请求管理员权限：%s' % e)
        return 1
    if rc <= 32:
        # 5 = 用户取消 UAC；32 = 找不到程序
        write_state(args.state, 'error', 'elevate',
                    '未获得管理员授权，音效驱动尚未安装。点击重试并在系统弹窗中选「是」。')
        return 1
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default=os.path.dirname(os.path.abspath(__file__)))
    ap.add_argument('--state', default='')
    ap.add_argument('--installer', default='')
    ap.add_argument('--elevated', action='store_true')
    args = ap.parse_args()
    paths = resolve_paths(args.base, args.installer)
    if args.elevated:
        return elevated_flow(args, paths)
    if is_admin():
        # 已经是管理员（例如服务本身以管理员运行）时直接执行
        return elevated_flow(args, paths)
    return relaunch_as_admin(args)


if __name__ == '__main__':
    sys.exit(main())

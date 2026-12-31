# -*- coding: utf-8 -*-
"""桌面字幕（桌面悬浮歌词）：独立置顶透明窗口，轮询本地服务的 /api/subtitle/state 显示当前歌词。

- 纯 Win32 分层窗口（UpdateLayeredWindow 逐像素透明）+ GDI+ 绘制文字（白色填充 + 黑色描边 + 阴影），
  不依赖第三方库；打包版用自带 Python 运行时启动。
- 操作：按住拖动移动位置；滚轮缩放字号；右键关闭。位置与字号保存在数据目录 subtitle.json。
- 由 server.py 的 /api/subtitle/toggle 启动/关闭，服务关停时一并结束。
"""
import argparse
import ctypes
import ctypes.wintypes as wt
import json
import os
import sys
import threading
import time
import urllib.request

# ---------------------------------------------------------------- Win32 基础
user32 = ctypes.WinDLL('user32', use_last_error=True)
gdi32 = ctypes.WinDLL('gdi32', use_last_error=True)
gdiplus = ctypes.WinDLL('gdiplus', use_last_error=True)
kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
kernel32.GetModuleHandleW.argtypes = [wt.LPCWSTR]
kernel32.GetModuleHandleW.restype = ctypes.c_void_p

WS_POPUP = 0x80000000
WS_EX_LAYERED = 0x00080000
WS_EX_TOPMOST = 0x00000008
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000
SW_SHOWNOACTIVATE = 4
SWP_NOSIZE = 0x0001
SWP_NOZORDER = 0x0004
SWP_NOACTIVATE = 0x0010
HWND_TOPMOST = -1
LWA_ALPHA = 0x2
ULW_ALPHA = 0x2
AC_SRC_OVER = 0
AC_SRC_ALPHA = 1
DIB_RGB_COLORS = 0
BI_RGB = 0
IDC_ARROW = 32512
SPI_GETWORKAREA = 0x0030
WM_DESTROY = 0x0002
WM_MOUSEMOVE = 0x0200
WM_LBUTTONDOWN = 0x0201
WM_LBUTTONUP = 0x0202
WM_RBUTTONUP = 0x0205
WM_MOUSEWHEEL = 0x020A
WM_MOUSEACTIVATE = 0x0021
WM_APP_REFRESH = 0x8001
MA_NOACTIVATE = 3
MONITOR_DEFAULTTONEAREST = 2
PROCESS_PER_MONITOR_DPI_AWARE = 2

# GDI+ 常量
PixelFormat32bppPARGB = 0x000E200B
SmoothingModeAntiAlias = 4
PixelOffsetModeHighQuality = 2
TextRenderingHintAntiAlias = 4
StringAlignmentCenter = 1
StringAlignmentNear = 0
StringFormatFlagsNoWrap = 0x1000
StringFormatFlagsNoClip = 0x4000
UnitPixel = 2
FontStyleRegular = 0
FontStyleBold = 1
LineJoinRound = 2


class POINT(ctypes.Structure):
    _fields_ = [('x', ctypes.c_long), ('y', ctypes.c_long)]


class SIZE(ctypes.Structure):
    _fields_ = [('cx', ctypes.c_long), ('cy', ctypes.c_long)]


class RECT(ctypes.Structure):
    _fields_ = [('left', ctypes.c_long), ('top', ctypes.c_long),
                ('right', ctypes.c_long), ('bottom', ctypes.c_long)]


class RectF(ctypes.Structure):
    _fields_ = [('X', ctypes.c_float), ('Y', ctypes.c_float),
                ('Width', ctypes.c_float), ('Height', ctypes.c_float)]


class BLENDFUNCTION(ctypes.Structure):
    _fields_ = [('BlendOp', ctypes.c_ubyte), ('BlendFlags', ctypes.c_ubyte),
                ('SourceConstantAlpha', ctypes.c_ubyte), ('AlphaFormat', ctypes.c_ubyte)]


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [('biSize', wt.DWORD), ('biWidth', wt.LONG), ('biHeight', wt.LONG),
                ('biPlanes', wt.WORD), ('biBitCount', wt.WORD), ('biCompression', wt.DWORD),
                ('biSizeImage', wt.DWORD), ('biXPelsPerMeter', wt.LONG),
                ('biYPelsPerMeter', wt.LONG), ('biClrUsed', wt.DWORD),
                ('biClrImportant', wt.DWORD)]


class RGBQUAD(ctypes.Structure):
    _fields_ = [('rgbBlue', ctypes.c_ubyte), ('rgbGreen', ctypes.c_ubyte),
                ('rgbRed', ctypes.c_ubyte), ('rgbReserved', ctypes.c_ubyte)]


class BITMAPINFO(ctypes.Structure):
    _fields_ = [('bmiHeader', BITMAPINFOHEADER), ('bmiColors', RGBQUAD * 1)]


class GdiplusStartupInput(ctypes.Structure):
    _fields_ = [('GdiplusVersion', ctypes.c_uint32), ('DebugEventCallback', ctypes.c_void_p),
                ('SuppressBackgroundThread', ctypes.c_int), ('SuppressExternalCodecs', ctypes.c_int)]


WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, ctypes.c_void_p, ctypes.c_uint,
                             ctypes.c_size_t, ctypes.c_ssize_t)


class WNDCLASSEXW(ctypes.Structure):
    _fields_ = [('cbSize', wt.UINT), ('style', wt.UINT), ('lpfnWndProc', WNDPROC),
                ('cbClsExtra', ctypes.c_int), ('cbWndExtra', ctypes.c_int),
                ('hInstance', ctypes.c_void_p), ('hIcon', ctypes.c_void_p),
                ('hCursor', ctypes.c_void_p), ('hbrBackground', ctypes.c_void_p),
                ('lpszMenuName', wt.LPCWSTR), ('lpszClassName', wt.LPCWSTR),
                ('hIconSm', ctypes.c_void_p)]


# user32
user32.DefWindowProcW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
user32.DefWindowProcW.restype = ctypes.c_ssize_t
user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
user32.RegisterClassExW.restype = wt.ATOM
user32.CreateWindowExW.argtypes = [wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD, ctypes.c_int, ctypes.c_int,
                                   ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p,
                                   ctypes.c_void_p, ctypes.c_void_p]
user32.CreateWindowExW.restype = ctypes.c_void_p
user32.ShowWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
user32.ShowWindow.restype = ctypes.c_int
user32.SetWindowPos.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
                                ctypes.c_int, ctypes.c_int, ctypes.c_uint]
user32.SetWindowPos.restype = ctypes.c_int
user32.GetCursorPos.argtypes = [ctypes.POINTER(POINT)]
user32.GetCursorPos.restype = ctypes.c_int
user32.SetCapture.argtypes = [ctypes.c_void_p]
user32.SetCapture.restype = ctypes.c_void_p
user32.ReleaseCapture.argtypes = []
user32.ReleaseCapture.restype = ctypes.c_int
user32.PostMessageW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
user32.PostMessageW.restype = ctypes.c_int
user32.PostQuitMessage.argtypes = [ctypes.c_int]
user32.PostQuitMessage.restype = None
user32.GetMessageW.argtypes = [ctypes.POINTER(wt.MSG), ctypes.c_void_p, ctypes.c_uint, ctypes.c_uint]
user32.GetMessageW.restype = ctypes.c_int
user32.TranslateMessage.argtypes = [ctypes.POINTER(wt.MSG)]
user32.TranslateMessage.restype = ctypes.c_int
user32.DispatchMessageW.argtypes = [ctypes.POINTER(wt.MSG)]
user32.DispatchMessageW.restype = ctypes.c_ssize_t
user32.DestroyWindow.argtypes = [ctypes.c_void_p]
user32.DestroyWindow.restype = ctypes.c_int
user32.GetDC.argtypes = [ctypes.c_void_p]
user32.GetDC.restype = ctypes.c_void_p
user32.ReleaseDC.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
user32.ReleaseDC.restype = ctypes.c_int
user32.SystemParametersInfoW.argtypes = [ctypes.c_uint, ctypes.c_uint, ctypes.POINTER(RECT), ctypes.c_uint]
user32.SystemParametersInfoW.restype = ctypes.c_int
user32.GetSystemMetrics.argtypes = [ctypes.c_int]
user32.GetSystemMetrics.restype = ctypes.c_int
user32.LoadCursorW.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
user32.LoadCursorW.restype = ctypes.c_void_p
user32.MonitorFromPoint.argtypes = [POINT, wt.DWORD]
user32.MonitorFromPoint.restype = ctypes.c_void_p
user32.GetMonitorInfoW.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
user32.GetMonitorInfoW.restype = ctypes.c_int


class MONITORINFO(ctypes.Structure):
    _fields_ = [('cbSize', wt.DWORD), ('rcMonitor', RECT), ('rcWork', RECT), ('dwFlags', wt.DWORD)]


# gdi32
gdi32.CreateCompatibleDC.argtypes = [ctypes.c_void_p]
gdi32.CreateCompatibleDC.restype = ctypes.c_void_p
gdi32.CreateDIBSection.argtypes = [ctypes.c_void_p, ctypes.POINTER(BITMAPINFO), ctypes.c_uint,
                                   ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p, wt.DWORD]
gdi32.CreateDIBSection.restype = ctypes.c_void_p
gdi32.SelectObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
gdi32.SelectObject.restype = ctypes.c_void_p
gdi32.DeleteObject.argtypes = [ctypes.c_void_p]
gdi32.DeleteObject.restype = ctypes.c_int
gdi32.DeleteDC.argtypes = [ctypes.c_void_p]
gdi32.DeleteDC.restype = ctypes.c_int
user32.UpdateLayeredWindow.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(POINT),
                                       ctypes.POINTER(SIZE), ctypes.c_void_p, ctypes.POINTER(POINT),
                                       wt.DWORD, ctypes.POINTER(BLENDFUNCTION), wt.DWORD]
user32.UpdateLayeredWindow.restype = ctypes.c_int

# gdiplus
gdiplus.GdiplusStartup.argtypes = [ctypes.POINTER(ctypes.c_size_t), ctypes.POINTER(GdiplusStartupInput),
                                   ctypes.c_void_p]
gdiplus.GdiplusStartup.restype = ctypes.c_int
gdiplus.GdipCreateBitmapFromScan0.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                              ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
gdiplus.GdipCreateBitmapFromScan0.restype = ctypes.c_int
gdiplus.GdipGetImageGraphicsContext.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
gdiplus.GdipGetImageGraphicsContext.restype = ctypes.c_int
gdiplus.GdipSetSmoothingMode.argtypes = [ctypes.c_void_p, ctypes.c_int]
gdiplus.GdipSetTextRenderingHint.argtypes = [ctypes.c_void_p, ctypes.c_int]
gdiplus.GdipSetPixelOffsetMode.argtypes = [ctypes.c_void_p, ctypes.c_int]
gdiplus.GdipCreateStringFormat.argtypes = [ctypes.c_int, wt.USHORT, ctypes.POINTER(ctypes.c_void_p)]
gdiplus.GdipCreateStringFormat.restype = ctypes.c_int
gdiplus.GdipSetStringFormatAlign.argtypes = [ctypes.c_void_p, ctypes.c_int]
gdiplus.GdipSetStringFormatLineAlign.argtypes = [ctypes.c_void_p, ctypes.c_int]
gdiplus.GdipSetStringFormatFlags.argtypes = [ctypes.c_void_p, ctypes.c_int]
gdiplus.GdipCreateFontFamilyFromName.argtypes = [wt.LPCWSTR, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
gdiplus.GdipCreateFontFamilyFromName.restype = ctypes.c_int
gdiplus.GdipCreateFont.argtypes = [ctypes.c_void_p, ctypes.c_float, ctypes.c_int, ctypes.c_int,
                                   ctypes.POINTER(ctypes.c_void_p)]
gdiplus.GdipCreateFont.restype = ctypes.c_int
gdiplus.GdipDeleteFont.argtypes = [ctypes.c_void_p]
gdiplus.GdipDeleteFontFamily.argtypes = [ctypes.c_void_p]
gdiplus.GdipDeleteStringFormat.argtypes = [ctypes.c_void_p]
gdiplus.GdipCreateSolidFill.argtypes = [ctypes.c_uint, ctypes.POINTER(ctypes.c_void_p)]
gdiplus.GdipCreateSolidFill.restype = ctypes.c_int
gdiplus.GdipDeleteBrush.argtypes = [ctypes.c_void_p]
gdiplus.GdipCreatePen1.argtypes = [ctypes.c_uint, ctypes.c_float, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)]
gdiplus.GdipCreatePen1.restype = ctypes.c_int
gdiplus.GdipSetPenLineJoin.argtypes = [ctypes.c_void_p, ctypes.c_int]
gdiplus.GdipDeletePen.argtypes = [ctypes.c_void_p]
gdiplus.GdipCreatePath.argtypes = [ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)]
gdiplus.GdipCreatePath.restype = ctypes.c_int
gdiplus.GdipAddPathString.argtypes = [ctypes.c_void_p, wt.LPCWSTR, ctypes.c_int, ctypes.c_void_p,
                                      ctypes.c_int, ctypes.c_float, ctypes.POINTER(RectF), ctypes.c_void_p]
gdiplus.GdipAddPathString.restype = ctypes.c_int
gdiplus.GdipFillPath.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
gdiplus.GdipDrawPath.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
gdiplus.GdipFillRectangleI.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
                                       ctypes.c_int, ctypes.c_int]
gdiplus.GdipFillRectangleI.restype = ctypes.c_int
gdiplus.GdipDeletePath.argtypes = [ctypes.c_void_p]
gdiplus.GdipMeasureString.argtypes = [ctypes.c_void_p, wt.LPCWSTR, ctypes.c_int, ctypes.c_void_p,
                                      ctypes.POINTER(RectF), ctypes.c_void_p, ctypes.POINTER(RectF),
                                      ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
gdiplus.GdipMeasureString.restype = ctypes.c_int
gdiplus.GdipDeleteGraphics.argtypes = [ctypes.c_void_p]
gdiplus.GdipDisposeImage.argtypes = [ctypes.c_void_p]


def enable_dpi_awareness():
    """高分屏下按物理像素绘制，文字不发虚"""
    try:
        user32.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
        user32.SetProcessDpiAwarenessContext.restype = ctypes.c_int
        user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))   # PER_MONITOR_AWARE_V2
        return
    except Exception:
        pass
    try:
        ctypes.WinDLL('shcore').SetProcessDpiAwareness(PROCESS_PER_MONITOR_DPI_AWARE)
    except Exception:
        pass


def argb(r, g, b, a=255):
    return ((a & 0xFF) << 24) | ((r & 0xFF) << 16) | ((g & 0xFF) << 8) | (b & 0xFF)


def hex_to_rgb(value):
    """'#rrggbb' / '#rgb' -> (r, g, b)，非法返回 None"""
    v = str(value or '').strip()
    if len(v) == 7 and v[0] == '#':
        try:
            return int(v[1:3], 16), int(v[3:5], 16), int(v[5:7], 16)
        except ValueError:
            return None
    if len(v) == 4 and v[0] == '#':
        try:
            return int(v[1] * 2, 16), int(v[2] * 2, 16), int(v[3] * 2, 16)
        except ValueError:
            return None
    return None


class GdiPlus:
    """GDI+ 启动与字体/字符串格式句柄"""

    def __init__(self):
        self.token = ctypes.c_size_t(0)
        inp = GdiplusStartupInput(1, None, 0, 0)
        gdiplus.GdiplusStartup(ctypes.byref(self.token), ctypes.byref(inp), None)
        self.family = None
        for name in ('Microsoft YaHei UI', 'Microsoft YaHei', '微软雅黑', 'SimHei', 'Segoe UI'):
            fam = ctypes.c_void_p()
            if gdiplus.GdipCreateFontFamilyFromName(name, None, ctypes.byref(fam)) == 0 and fam.value:
                self.family = fam
                break
        if not self.family:
            fam = ctypes.c_void_p()
            gdiplus.GdipCreateFontFamilyFromName('Arial', None, ctypes.byref(fam))
            self.family = fam
        self.fmt_center = self._make_format(StringAlignmentCenter)
        self.fmt_left = self._make_format(StringAlignmentNear)

    def _make_format(self, align):
        fmt = ctypes.c_void_p()
        gdiplus.GdipCreateStringFormat(0, 0, ctypes.byref(fmt))
        gdiplus.GdipSetStringFormatAlign(fmt, align)
        gdiplus.GdipSetStringFormatLineAlign(fmt, StringAlignmentCenter)
        gdiplus.GdipSetStringFormatFlags(fmt, StringFormatFlagsNoWrap | StringFormatFlagsNoClip)
        return fmt

    def font(self, size, bold=False):
        f = ctypes.c_void_p()
        style = FontStyleBold if bold else FontStyleRegular
        gdiplus.GdipCreateFont(self.family, ctypes.c_float(size), style, UnitPixel, ctypes.byref(f))
        return f

    def measure_width(self, g, text, size, bold, fmt):
        """测量文字宽度（像素）"""
        f = self.font(size, bold)
        rect = RectF(0, 0, 6000, 400)
        bound = RectF()
        cps, lines = ctypes.c_int(0), ctypes.c_int(0)
        gdiplus.GdipMeasureString(g, text, len(text), f, ctypes.byref(rect), fmt, ctypes.byref(bound),
                                  ctypes.byref(cps), ctypes.byref(lines))
        gdiplus.GdipDeleteFont(f)
        return bound.Width

    def fit_text(self, g, text, size, bold, max_w, fmt):
        """长句自动缩小字号；仍放不下则截断加省略号"""
        text = text or ''
        if not text:
            return size, text
        w = self.measure_width(g, text, size, bold, fmt)
        if w > max_w and w > 0:
            size = max(size * 0.55, size * max_w / w * 0.98)
            w = self.measure_width(g, text, size, bold, fmt)
        if w > max_w and w > 0:
            lo, hi = 1, len(text)
            best = 1
            while lo <= hi:
                mid = (lo + hi) // 2
                cand = text[:mid] + '…'
                if self.measure_width(g, cand, size, bold, fmt) <= max_w:
                    best = mid
                    lo = mid + 1
                else:
                    hi = mid - 1
            text = text[:best] + '…'
        return size, text

    def draw_path_text(self, g, text, size, bold, rect, fmt, fill, alpha=1.0, outline=True, shadow=True):
        """描边 + 阴影 + 填充绘制一行文字（逐像素透明背景上依然清晰可读）"""
        if not text:
            return
        path = ctypes.c_void_p()
        gdiplus.GdipCreatePath(0, ctypes.byref(path))
        gdiplus.GdipAddPathString(path, text, len(text), self.family,
                                  FontStyleBold if bold else FontStyleRegular,
                                  ctypes.c_float(size), ctypes.byref(rect), fmt)
        if shadow:
            sr = RectF(rect.X, rect.Y + max(1.5, size * 0.055), rect.Width, rect.Height)
            sp = ctypes.c_void_p()
            gdiplus.GdipCreatePath(0, ctypes.byref(sp))
            gdiplus.GdipAddPathString(sp, text, len(text), self.family,
                                      FontStyleBold if bold else FontStyleRegular,
                                      ctypes.c_float(size), ctypes.byref(sr), fmt)
            brush = ctypes.c_void_p()
            gdiplus.GdipCreateSolidFill(argb(0, 0, 0, int(120 * alpha)), ctypes.byref(brush))
            gdiplus.GdipFillPath(g, brush, sp)
            gdiplus.GdipDeleteBrush(brush)
            gdiplus.GdipDeletePath(sp)
        if outline:
            pen = ctypes.c_void_p()
            gdiplus.GdipCreatePen1(argb(8, 10, 18, int(225 * alpha)), ctypes.c_float(max(2.0, size * 0.09)),
                                   UnitPixel, ctypes.byref(pen))
            gdiplus.GdipSetPenLineJoin(pen, LineJoinRound)
            gdiplus.GdipDrawPath(g, pen, path)
            gdiplus.GdipDeletePen(pen)
        r, gg, b = fill
        brush = ctypes.c_void_p()
        gdiplus.GdipCreateSolidFill(argb(r, gg, b, int(255 * alpha)), ctypes.byref(brush))
        gdiplus.GdipFillPath(g, brush, path)
        gdiplus.GdipDeleteBrush(brush)
        gdiplus.GdipDeletePath(path)


class SubtitleOverlay:
    CLASS_NAME = 'DhhDesktopSubtitle'

    def __init__(self, port, data_dir):
        self.port = port
        self.data_dir = data_dir
        self.cfg_path = os.path.join(data_dir, 'subtitle.json')
        self.gp = GdiPlus()
        self.state = {'playing': False, 'title': '', 'artist': '', 'line': '', 'next': '', 'updated': 0}
        self.state_lock = threading.Lock()
        self.hwnd = None
        self.scale = 1.0
        self.x = 0
        self.y = 0
        self.w = 900
        self.h = 130
        self.dragging = False
        self.drag_cursor = (0, 0)
        self.drag_win = (0, 0)
        self._wndproc = WNDPROC(self._proc)
        self.last_error = ''
        self.played_color = (255, 255, 255)   # 已播放（当前句）歌词颜色
        self.next_color = (232, 236, 250)     # 未播放（下一句）歌词颜色
        self.locked = False                   # 锁定位置：锁定后不能用鼠标拖动
        self._load_config()
        self._compute_size()
        self._place_default()

    # ---------- 配置 ----------
    def _load_config(self):
        try:
            with open(self.cfg_path, 'r', encoding='utf-8') as fp:
                cfg = json.load(fp)
            if isinstance(cfg, dict):
                self.scale = min(1.8, max(0.6, float(cfg.get('scale') or 1.0)))
                pc = hex_to_rgb(cfg.get('played_color'))
                if pc:
                    self.played_color = pc
                nc = hex_to_rgb(cfg.get('next_color'))
                if nc:
                    self.next_color = nc
                self.locked = bool(cfg.get('locked'))
                if cfg.get('x') is not None and cfg.get('y') is not None:
                    self.x, self.y = int(cfg['x']), int(cfg['y'])
                    self._placed = True
                    return
        except Exception:
            pass
        self._placed = False

    def save_config(self):
        """保存位置 / 字号；保留字幕窗里不在本类管理范围内的其它字段（如播放器写入的颜色、锁定）"""
        try:
            os.makedirs(self.data_dir, exist_ok=True)
            data = {}
            try:
                with open(self.cfg_path, 'r', encoding='utf-8') as fp:
                    old = json.load(fp)
                if isinstance(old, dict):
                    data = old
            except Exception:
                pass
            data.update({'x': int(self.x), 'y': int(self.y), 'scale': round(self.scale, 3)})
            tmp = self.cfg_path + '.tmp.%d' % os.getpid()
            with open(tmp, 'w', encoding='utf-8') as fp:
                json.dump(data, fp)
            os.replace(tmp, self.cfg_path)
        except Exception:
            pass

    def _clamp_visible(self):
        """确保窗口仍在虚拟屏幕范围内（换了显示器/分辨率也不会跑丢）"""
        vx = user32.GetSystemMetrics(76)
        vy = user32.GetSystemMetrics(77)
        vw = user32.GetSystemMetrics(78)
        vh = user32.GetSystemMetrics(79)
        if vw > 0 and vh > 0:
            self.x = min(max(self.x, vx - self.w + 120), vx + vw - 120)
            self.y = min(max(self.y, vy), vy + vh - 40)

    def apply_settings(self, cfg):
        """同步播放器设置弹窗里改的桌面歌词配置：已播放/未播放颜色、大小（scale）、是否锁定位置"""
        if not isinstance(cfg, dict):
            return
        changed = False
        pc = hex_to_rgb(cfg.get('played_color'))
        if pc and pc != self.played_color:
            self.played_color = pc
            changed = True
        nc = hex_to_rgb(cfg.get('next_color'))
        if nc and nc != self.next_color:
            self.next_color = nc
            changed = True
        lock = bool(cfg.get('locked'))
        if lock != self.locked:
            self.locked = lock
            changed = True
        try:
            sc = float(cfg.get('scale'))
        except (TypeError, ValueError):
            sc = self.scale
        sc = min(1.8, max(0.6, round(sc, 2)))
        if abs(sc - self.scale) > 1e-4:
            cx = self.x + self.w // 2
            cy = self.y + self.h // 2
            self.scale = sc
            self._compute_size()
            self.x = cx - self.w // 2
            self.y = cy - self.h // 2
            self._clamp_visible()
            if self.hwnd:
                user32.SetWindowPos(self.hwnd, HWND_TOPMOST, self.x, self.y, self.w, self.h, SWP_NOACTIVATE)
            self.save_config()
            changed = True
        if changed and self.hwnd:
            user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)

    # ---------- 几何 ----------
    def _work_area(self):
        wa = RECT()
        try:
            if user32.SystemParametersInfoW(SPI_GETWORKAREA, 0, ctypes.byref(wa), 0) and wa.right > wa.left:
                return wa.left, wa.top, wa.right - wa.left, wa.bottom - wa.top
        except Exception:
            pass
        return 0, 0, user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)

    def _compute_size(self):
        l, t, aw, ah = self._work_area()
        s = self.scale
        self.pad_x = int(26 * s)
        self.pad_y = int(14 * s)
        self.main_size = 42.0 * s
        self.sub_size = 25.0 * s
        self.main_h = int(self.main_size * 1.42)
        self.sub_h = int(self.sub_size * 1.52)
        self.w = int(min(max(aw * 0.62, 700), 1280))
        self.h = self.pad_y + self.main_h + self.sub_h + self.pad_y
        self.work = (l, t, aw, ah)

    def _place_default(self):
        l, t, aw, ah = self.work
        if not self._placed:
            self.x = int(l + (aw - self.w) / 2)
            self.y = int(t + ah - self.h - max(46, int(ah * 0.07)))
            return
        # 已保存位置：确保窗口仍落在虚拟屏幕范围内（换了显示器/分辨率也不会跑丢）
        self._clamp_visible()

    # ---------- 绘制 ----------
    def _build_lines(self):
        with self.state_lock:
            st = dict(self.state)
        line = (st.get('line') or '').strip()
        nxt = (st.get('next') or '').strip()
        title = (st.get('title') or '').strip()
        artist = (st.get('artist') or '').strip()
        playing = bool(st.get('playing'))
        if line:
            return line, nxt, playing
        if title:
            art = artist.split(' · ')[0].strip() if artist else ''
            return '♪ ' + title + (' - ' + art if art else ''), nxt, playing
        return '大杂烩音乐播放器 · 桌面字幕', '播放歌曲后，这里会显示同步歌词', playing

    def render(self):
        try:
            self._render()
        except Exception as e:   # 渲染失败不影响窗口存活，下次刷新再试
            self.last_error = str(e)
            if os.environ.get('DHH_SUBTITLE_DEBUG'):
                print('[subtitle] render error:', e)

    def _render(self):
        w, h = self.w, self.h
        hdc_screen = user32.GetDC(None)
        if not hdc_screen:
            return
        mem_dc = hbmp = None
        bitmap = gfx = None
        try:
            bmi = BITMAPINFO()
            bmi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
            bmi.bmiHeader.biWidth = w
            bmi.bmiHeader.biHeight = -h      # 负值：自上而下的位图
            bmi.bmiHeader.biPlanes = 1
            bmi.bmiHeader.biBitCount = 32
            bmi.bmiHeader.biCompression = BI_RGB
            mem_dc = gdi32.CreateCompatibleDC(hdc_screen)
            bits = ctypes.c_void_p()
            hbmp = gdi32.CreateDIBSection(hdc_screen, ctypes.byref(bmi), DIB_RGB_COLORS,
                                          ctypes.byref(bits), None, 0)
            if not mem_dc or not hbmp or not bits.value:
                return
            gdi32.SelectObject(mem_dc, hbmp)
            bitmap = ctypes.c_void_p()
            if gdiplus.GdipCreateBitmapFromScan0(w, h, w * 4, PixelFormat32bppPARGB, bits,
                                                 ctypes.byref(bitmap)) != 0:
                return
            gfx = ctypes.c_void_p()
            gdiplus.GdipGetImageGraphicsContext(bitmap, ctypes.byref(gfx))
            gdiplus.GdipSetSmoothingMode(gfx, SmoothingModeAntiAlias)
            gdiplus.GdipSetPixelOffsetMode(gfx, PixelOffsetModeHighQuality)
            gdiplus.GdipSetTextRenderingHint(gfx, TextRenderingHintAntiAlias)

            main, sub, playing = self._build_lines()
            inner_w = w - self.pad_x * 2
            alpha = 1.0 if playing else 0.62
            fmt = self.gp.fmt_center
            ms, mt = self.gp.fit_text(gfx, main, self.main_size, True, inner_w, fmt)
            mw = self.gp.measure_width(gfx, mt, ms, True, fmt)
            ss, st, sw = 0, '', 0.0
            if sub:
                ss, st = self.gp.fit_text(gfx, sub, self.sub_size, False, inner_w, fmt)
                sw = self.gp.measure_width(gfx, st, ss, False, fmt)
            # 几乎全透明（alpha=3）的底板：让整块文字区域都能接住鼠标（拖动/滚轮/右键），
            # 空白处不会把点击漏给后面的窗口；视觉上完全看不出来
            hit_w = int(max(mw, sw) + 44)
            hit_x = max(0, (w - hit_w) // 2)
            hit_y = max(0, self.pad_y - 6)
            hit_h = min(h, self.pad_y * 2 + self.main_h + self.sub_h + 8)
            hbrush = ctypes.c_void_p()
            gdiplus.GdipCreateSolidFill(argb(8, 10, 18, 3), ctypes.byref(hbrush))
            gdiplus.GdipFillRectangleI(gfx, hbrush, hit_x, hit_y, hit_w, hit_h)
            gdiplus.GdipDeleteBrush(hbrush)

            rect = RectF(self.pad_x, self.pad_y + (self.main_h - ms * 1.36) / 2.0, inner_w, ms * 1.36)
            self.gp.draw_path_text(gfx, mt, ms, True, rect, fmt, self.played_color, alpha=alpha)
            if sub:
                rect2 = RectF(self.pad_x, self.pad_y + self.main_h + (self.sub_h - ss * 1.36) / 2.0,
                              inner_w, ss * 1.36)
                self.gp.draw_path_text(gfx, st, ss, False, rect2, fmt, self.next_color, alpha=alpha * 0.92)

            if gfx:
                gdiplus.GdipDeleteGraphics(gfx)
                gfx = None
            if bitmap:
                gdiplus.GdipDisposeImage(bitmap)
                bitmap = None

            pt_dst = POINT(self.x, self.y)
            pt_src = POINT(0, 0)
            size = SIZE(w, h)
            blend = BLENDFUNCTION(AC_SRC_OVER, 0, 255, AC_SRC_ALPHA)
            ok = user32.UpdateLayeredWindow(self.hwnd, hdc_screen, ctypes.byref(pt_dst), ctypes.byref(size),
                                            mem_dc, ctypes.byref(pt_src), 0, ctypes.byref(blend), ULW_ALPHA)
            if not ok and os.environ.get('DHH_SUBTITLE_DEBUG'):
                print('[subtitle] UpdateLayeredWindow failed:', ctypes.get_last_error())
        finally:
            if gfx:
                try:
                    gdiplus.GdipDeleteGraphics(gfx)
                except Exception:
                    pass
            if bitmap:
                try:
                    gdiplus.GdipDisposeImage(bitmap)
                except Exception:
                    pass
            if hbmp:
                gdi32.DeleteObject(hbmp)
            if mem_dc:
                gdi32.DeleteDC(mem_dc)
            user32.ReleaseDC(None, hdc_screen)

    # ---------- 交互 ----------
    def change_scale(self, delta):
        new_scale = min(1.8, max(0.6, round(self.scale + delta, 2)))
        if abs(new_scale - self.scale) < 1e-6:
            return
        cx = self.x + self.w // 2
        cy = self.y + self.h // 2
        self.scale = new_scale
        self._compute_size()
        self.x = cx - self.w // 2
        self.y = cy - self.h // 2
        user32.SetWindowPos(self.hwnd, HWND_TOPMOST, self.x, self.y, self.w, self.h, SWP_NOACTIVATE)
        self.save_config()
        self.render()

    def _proc(self, hwnd, msg, wparam, lparam):
        try:
            if msg == WM_LBUTTONDOWN:
                if self.locked:
                    return 0        # 已锁定位置：不能拖动（可在播放器「设置 → 桌面歌词」里解锁）
                self.dragging = True
                pt = POINT()
                user32.GetCursorPos(ctypes.byref(pt))
                self.drag_cursor = (pt.x, pt.y)
                self.drag_win = (self.x, self.y)
                user32.SetCapture(hwnd)
                return 0
            if msg == WM_MOUSEMOVE and self.dragging:
                pt = POINT()
                user32.GetCursorPos(ctypes.byref(pt))
                nx = self.drag_win[0] + (pt.x - self.drag_cursor[0])
                ny = self.drag_win[1] + (pt.y - self.drag_cursor[1])
                self.x, self.y = nx, ny
                user32.SetWindowPos(hwnd, None, nx, ny, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE)
                return 0
            if msg == WM_LBUTTONUP and self.dragging:
                self.dragging = False
                user32.ReleaseCapture()
                self.save_config()
                return 0
            if msg == WM_MOUSEWHEEL:
                delta = ctypes.c_short((wparam >> 16) & 0xFFFF).value
                self.change_scale(0.08 if delta > 0 else -0.08)
                return 0
            if msg == WM_RBUTTONUP:
                self.save_config()
                user32.DestroyWindow(hwnd)
                return 0
            if msg == WM_MOUSEACTIVATE:
                return MA_NOACTIVATE
            if msg == WM_APP_REFRESH:
                self.render()
                return 0
            if msg == WM_DESTROY:
                user32.PostQuitMessage(0)
                return 0
        except Exception as e:
            self.last_error = str(e)
            if os.environ.get('DHH_SUBTITLE_DEBUG'):
                print('[subtitle] wndproc error:', e)
        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    # ---------- 主循环 ----------
    def create_window(self):
        hinst = kernel32.GetModuleHandleW(None)
        wc = WNDCLASSEXW()
        wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
        wc.style = 0
        wc.lpfnWndProc = self._wndproc
        wc.cbClsExtra = 0
        wc.cbWndExtra = 0
        wc.hInstance = hinst
        wc.hIcon = None
        wc.hCursor = user32.LoadCursorW(None, ctypes.c_void_p(IDC_ARROW))
        wc.hbrBackground = None
        wc.lpszMenuName = None
        wc.lpszClassName = self.CLASS_NAME
        wc.hIconSm = None
        user32.RegisterClassExW(ctypes.byref(wc))
        ex = WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
        self.hwnd = user32.CreateWindowExW(ex, self.CLASS_NAME, '桌面字幕', WS_POPUP,
                                           self.x, self.y, self.w, self.h, None, None, hinst, None)
        if not self.hwnd:
            raise RuntimeError('CreateWindowExW failed: %s' % ctypes.get_last_error())
        user32.ShowWindow(self.hwnd, SW_SHOWNOACTIVATE)
        user32.SetWindowPos(self.hwnd, HWND_TOPMOST, self.x, self.y, self.w, self.h,
                            SWP_NOACTIVATE)
        self.render()

    def poll_loop(self, stop_evt):
        url = 'http://127.0.0.1:%d/api/subtitle/state' % self.port
        started = time.time()
        fail = 0
        last_sig = None
        last_csig = None
        while not stop_evt.is_set():
            try:
                with urllib.request.urlopen(url, timeout=0.9) as resp:
                    st = json.loads(resp.read().decode('utf-8', 'replace') or '{}')
                fail = 0
                if st.get('ok') and st.get('enabled') is False and time.time() - started > 4:
                    # 服务端已不再管理本窗口（被关闭或换了服务进程）：自动退出
                    if self.hwnd:
                        user32.PostMessageW(self.hwnd, WM_DESTROY, 0, 0)
                    stop_evt.set()
                    break
                cfg = st.get('settings')
                if isinstance(cfg, dict):
                    csig = (cfg.get('played_color'), cfg.get('next_color'), cfg.get('scale'),
                            bool(cfg.get('locked')))
                    if csig != last_csig:
                        last_csig = csig
                        self.apply_settings(cfg)
                sig = (bool(st.get('playing')), st.get('title') or '', st.get('artist') or '',
                       st.get('line') or '', st.get('next') or '')
                if sig != last_sig:
                    last_sig = sig
                    with self.state_lock:
                        self.state = {'playing': sig[0], 'title': sig[1], 'artist': sig[2],
                                      'line': sig[3], 'next': sig[4]}
                    if self.hwnd:
                        user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
            except Exception:
                fail += 1
                if fail >= 100:    # 约 25 秒连不上服务：退出，避免留下孤儿窗口
                    if self.hwnd:
                        user32.PostMessageW(self.hwnd, WM_DESTROY, 0, 0)
                    stop_evt.set()
                    break
            stop_evt.wait(0.22)

    def run(self):
        stop_evt = threading.Event()
        self.create_window()
        th = threading.Thread(target=self.poll_loop, args=(stop_evt,), daemon=True)
        th.start()
        msg = wt.MSG()
        while True:
            r = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
            if r <= 0:
                break
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))
        stop_evt.set()
        return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=8765)
    ap.add_argument('--data-dir', default='')
    args = ap.parse_args()
    enable_dpi_awareness()
    data_dir = args.data_dir or os.path.dirname(os.path.abspath(__file__))
    try:
        ov = SubtitleOverlay(args.port, data_dir)
    except Exception as e:
        if os.environ.get('DHH_SUBTITLE_DEBUG'):
            print('[subtitle] init failed:', e)
        return 1
    return ov.run()


if __name__ == '__main__':
    sys.exit(main())

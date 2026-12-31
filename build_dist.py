# -*- coding: utf-8 -*-
"""构建便携版发行包：收集代码/音源/运行时/PotPlayer/FxSound，写配置与说明，压缩为 zip
用法：python build_dist.py    （输出到 ../outputs/大杂烩音乐播放器_便携版.zip）
"""
import os
import shutil
import json
import zipfile
import sys
import time
import urllib.request

BASE = os.path.dirname(os.path.abspath(__file__))
OUT_ROOT = os.path.normpath(os.path.join(BASE, '..', 'outputs'))
PKG_NAME = '大杂烩音乐播放器'
TMP = os.path.join(os.environ.get('TEMP', BASE), 'dhh_build')
STAGE_PARENT = os.path.join(TMP, 'stage')
STAGE = os.path.join(STAGE_PARENT, PKG_NAME)
ZIP_PATH = os.path.join(OUT_ROOT, '大杂烩音乐播放器_便携版.zip')
EMBED_ZIP = os.path.join(TMP, 'python-embed.zip')
EMBED_URL = 'https://www.python.org/ftp/python/3.13.12/python-3.13.12-embed-amd64.zip'
POT_SRC = r'C:\Program Files\DAUM\PotPlayer'
FXSOUND_SRC = r'C:\Program Files\FxSound LLC\FxSound'
FXSOUND_INSTALLER_CANDS = [
    os.path.join(os.path.expanduser('~'), 'Downloads', 'fxsound_setup.exe'),
    r'C:\Users\Lenovo\Downloads\fxsound_setup.exe',
]
NODE_CANDS = [r'C:\Users\Lenovo\.workbuddy\binaries\node\versions\22.22.2-2\node.exe']
SOURCES_SRC = r'D:\大杂烩\music\音源'
DESKTOP_EXE_SRC = os.path.join(OUT_ROOT, '大杂烩音乐播放器.exe')

APP_FILES = ['server.py', 'config.py', 'meta.py', 'cover_fetch.py', 'dl_worker.py', 'lx_sandbox.js',
             'pinyin_map.json', 'index.html', 'app.js', 'style.css', 'fx.js', 'subtitle_overlay.py',
             'qr_mini.py', 'manifest.webmanifest', 'collections_seed.json', 'desktop_app.py', 'fx_setup.py']

CONFIG = {
    'music_folder': '音乐库',
    'sources_folder': '音源',
    'potplayer': 'PotPlayer/PotPlayer64.exe',
    'fxsound_exe': 'FxSound/FxSound.exe',
    'fxsound_installer': 'FxSound安装程序.exe',
    'node': 'runtime/node/node.exe',
    'default_sources': ['栖弦Dev1.1.2蛊.js', '裤佬SVIP音源(二改整合版) （优+）v3.1.0.js', '椰子音源 春·清明.js'],
}

START_BAT = '''@echo off
cd /d "%~dp0"
set "PY=%~dp0runtime\\python\\python.exe"
if not exist "%PY%" set "PY=python"

echo [1/3] Stopping leftover PotPlayer...
taskkill /F /IM PotPlayer64.exe >nul 2>&1
taskkill /F /IM PotPlayerMini64.exe >nul 2>&1
taskkill /F /IM PotPlayer.exe >nul 2>&1

echo [2/3] Releasing port 8765...
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8765" ^| findstr "LISTENING"') do taskkill /F /PID %%p >nul 2>&1

echo [3/3] Starting fresh server...
start "MusicVisualizer" /min "%PY%" "%~dp0server.py"
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:8765"
'''

STOP_BAT = '''@echo off
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8765" ^| findstr "LISTENING"') do taskkill /F /PID %%a >nul 2>nul
'''

README = '''大杂烩音乐播放器 · 便携版
========================================

这是一个开箱即用的本地音乐播放器：读取电脑里的歌曲即可在网页里播放（无损 FLAC 直出、歌词、频谱可视化、歌词关键词全屏特效）。另支持网络搜歌在线试听、并行下载、在线歌曲插播、多版本歌词精确匹配、歌单歌曲移出与删除、列表多选（批量加入合集 / 收藏）、自建合集、桌面悬浮字幕、界面与桌面歌词自定义、一键抓取缺失封面、一键删除（卸载清理），以及内置 FxSound 调音台。同一 Wi-Fi 下还可以用手机 / 平板浏览器直接打开手机版界面（扫二维码即可，详见「补充：手机访问」）。

一、启动
  1. 把整个文件夹解压到任意位置（路径尽量不含特殊符号）。
  2. 双击「大杂烩音乐播放器.exe」（桌面窗口模式），或双击「启动.bat」（浏览器模式）。exe 是目录内的桌面启动器，不是单文件独立版，请不要单独拷出。
  3. 稍等片刻会自动打开播放页面；若没有自动打开，请手动用 Edge / Chrome 访问 http://127.0.0.1:8765 。
  4. 更新版本：直接双击新的单文件版 exe 即可。启动器会自动关闭正在运行的旧版服务、替换程序文件并启动新版；设置和音乐库保存在数据目录里，升级不会丢失。若旧目录暂时被其它程序占用无法替换，会自动改用带版本号的新目录运行，不影响使用。
  5. 退出：关闭浏览器窗口不会停止后台下载；需要停服务时双击「停止服务.bat」。
  6. FxSound 音效：解压后无需手动安装。首次打开「🎛 音效」面板时会自动准备虚拟声卡驱动，只需在 Windows 弹窗中点一次「是」（系统驱动限制，仅首次约几秒），之后自动启动 FxSound 并可直接调音。

补充：手机访问（在手机 / 平板上使用）
  · 电脑和手机连在同一个 Wi-Fi / 局域网，启动播放器后点页面顶部（或左侧栏底部）的「📱 手机访问」，弹窗里会显示二维码和局域网地址（例如 http://192.168.1.5:8765）。
  · 手机扫二维码，或在手机浏览器地址栏输入该地址即可打开手机版：竖屏自适应布局、侧栏变成抽屉（左上角 ☰ 打开）、触摸滑动歌词、弹窗全屏；也可以「添加到主屏幕」，像 App 一样从桌面图标打开。
  · 手机端可以听电脑里的本地歌单、在线搜歌试听、打开合集（我的歌单 / 自建合集）试听、切换来源、查看歌词与放大页；本地歌曲直接读取电脑里的文件（不占手机空间、不复制到手机），需要电脑上的播放器保持运行。
  · 手机端点歌/切歌第一次没有声音时再点一次播放键即可（iOS Safari 要求用户手势后才能播放）。
  · 权限：手机端只开放听歌、搜索、合集、歌词等日常功能；删除本地歌曲、读取/更改文件夹、PotPlayer、FxSound、一键删除、关闭服务等涉及电脑文件与进程的操作只能在电脑本机进行（手机端会提示「这个操作只能在电脑本机进行」）。
  · 手机打不开：确认手机与电脑在同一个 Wi-Fi（不是访客网络 / 开了 AP 隔离），首次启动时 Windows 防火墙弹窗点「允许访问」（勾选专用网络）；也可以在电脑浏览器里先访问弹窗里的地址确认正常。
  · 不想开放手机访问：在程序目录 config.json 里加 "lan": false（或设置环境变量 DHH_LAN=0）后重启，服务只监听本机 127.0.0.1。

二、首次使用：读取歌曲（原地读取，不复制）
  · 音乐库为空时，界面中间会出现「读取歌曲」按钮：可一次多选歌曲文件，或点「读取整个文件夹」。
  · 也可以随时点顶部「＋ 导入」（同样是读取歌曲文件，不复制）。
  · 读取的歌曲留在原来的磁盘位置（例如 D 盘的歌曲文件夹），程序只登记路径、直接读取播放，不会复制到 C 盘，不占额外空间。
  · 文件夹会包含子文件夹；如果写入了新歌曲，切回窗口或刷新页面会自动识别。
  · 支持格式：FLAC / MP3 / OGG / OPUS / WAV / M4A / APE / AAC。
  · 歌词：优先读取音频文件内嵌的同步歌词（MP3 的 ID3 歌词、FLAC/OGG 的 LYRICS 标签，与文件同版本最准）；没有内嵌歌词时，自动在歌曲所在文件夹及子文件夹（例如「专辑/歌词」子目录）、缓存目录的「歌词」文件夹（含子文件夹）里查找同名 .lrc；都找不到时，播放页歌词区会显示「⌕ 在线搜索歌词」和「导入 .lrc 歌词」两个按钮。
  · 拖拽歌曲文件到列表区域仍可把文件复制进缓存目录（适合想把文件集中存放时使用）。
  · 左下角「⚙ 设置」可更改界面颜色、字体颜色与字号、桌面歌词样式、文件保存路径，还能一键抓取缺失封面、一键删除（卸载清理），详见下一节。

补充：设置（左下角「⚙ 设置」）
  · 界面外观：5 套主题配色（紫夜 / 星蓝 / 森绿 / 绯樱 / 琥珀）一键切换，也可以单独挑选界面背景色、主题色（按钮、选中高亮、频谱等）、字体颜色和整体字号（85%~130%）；改动立即生效并自动保存，下次打开沿用（页面会先用上次保存的配色渲染，不会闪一下默认配色）；「恢复默认外观」可一键还原。播放页光晕仍会跟随封面取色，但界面主题色以这里设置为准，不会被封面覆盖。
  · 桌面歌词：提供 6 套配色预设（经典白 / 暖金 / 樱粉 / 星蓝 / 森绿 / 荧光）一键设定歌词颜色，也可单独设置「已播放歌词颜色」「未播放歌词颜色」「歌词大小（60%~180%）」以及「锁定位置（禁止拖动）」，另有「恢复默认歌词样式」按钮。修改会实时同步到正在显示的悬浮歌词窗；锁定后不能用鼠标拖动，仍可滚轮缩放，需要回到设置里解锁。这些设置与字幕窗的位置保存在同一个 subtitle.json 里。
  · 专辑封面：块内显示「歌单共 N 首，其中 M 首还没有封面」；点「◇ 一键抓取缺失封面」会自动联网重试所有没封面的歌（忽略 7 天冷却，先查网易云音乐，再查 iTunes），显示进度条（当前第几首、已抓到、没找到），完成后给出结果「本次共 N 首缺封面，成功抓到 X 首，没找到 Y 首」。抓到的封面立即保存到 covers 并同步到列表缩略图、播放页封面和当前歌曲，下次启动直接读取、不再重复联网；没找到的歌曲按无封面（渐变占位）显示。
  · 文件保存路径：见下方「补充：文件保存路径」。
  · 一键删除：见下方「补充：一键删除（卸载并清理）」。

补充：文件保存路径（设置里的缓存目录与读取位置）
  · 「缓存 / 下载目录」：搜歌下载的歌曲、拖拽导入的歌曲、歌词都存放在这里。默认位于 C 盘用户目录（单文件版为 %LOCALAPPDATA%\\大杂烩音乐播放器\\音乐库），想省 C 盘空间可点「更改目录…」选到 D 盘等其它磁盘。
  · 更改目录时可勾选「同时把已有歌曲、歌词和图片迁移到新目录」：同一磁盘内迁移是瞬间完成的，跨盘会复制后删除原文件；若有文件正在播放被占用会提示并回滚，取消更改，不会丢歌。不勾选迁移时，原目录的歌曲会自动保留为读取位置，歌单不受影响。
  · 「读取的歌曲位置」：显示当前原地读取的文件夹/单曲，可随时「移除」（只取消读取，不会删除原文件）。
  · 设置保存在用户配置文件里（便携版为程序目录的 user_config.json，单文件版在数据目录里），重启或升级播放器后依然生效。
  · 缓存/下载目录（music_folder）会同时写入 user_config.json 和程序目录的 config.json；也可以直接编辑 config.json 把 "music_folder" 改成其它磁盘上的目录（与程序默认的「音乐库」不同时优先生效），升级或重装程序后保留不丢。
  · 手动导入或在线选定的歌词保存在缓存目录的「歌词\\_manual」子文件夹里，随缓存目录迁移；升级不会丢失。

补充：歌单歌曲的移出与删除（歌曲行末尾两个按钮）
  · 歌单每一行最右侧有「移出」（圆圈减号）和「删除」（垃圾桶）两个按钮；在合集（我的歌单 / 自建合集）里打开时，歌曲行右侧也有对应按钮。
  · 移出（只隐藏，不删文件）：点「移出」把这首歌从歌单里隐藏，本地文件原样保留在原位置。之后可在「⚙ 设置 → 已移出歌单的歌曲」里看到被移出的歌，点「恢复」或「全部恢复」即可重新加回歌单（只改记录，不动文件）。隐藏记录保存在数据目录的 playlist_hidden.json 中，重启后依然生效。
  · 删除（删除本地文件）：点「删除」会先弹出确认框，显示歌名、歌手和完整文件路径；确认后从读取的文件夹（或音乐库）里永久删除这首音频文件，并从歌单和「我的歌单」合集移除，删除后无法恢复（不进回收站）。如果正在播放这首歌，会先自动停止播放并释放文件，然后执行删除。
  · 合集里的区别：「我的歌单」里的歌都来自本地歌单，按钮是「移出歌单」和「删除本地歌曲」，每首歌还会标明「本地 / 在线」；自建合集里「✕」只把歌移出合集（不删文件），带「本地」标记的歌额外显示垃圾桶按钮，删除时会同时把这条从合集里移除；带「在线」标记的在线歌只有「✕」。
  · 安全范围：只允许删除音乐库或已读取文件夹 / 单曲引用范围内的音频文件，且只删除音频文件本身；单曲引用的文件被删后会顺手移除这条失效引用。

补充：列表多选（批量加入合集 / 收藏）
  · 入口：曲目列表上方右侧（表头上面）有「☑ 多选」按钮；点一下进入多选模式，每首歌前面的序号变成勾选圈，点整行或勾选圈即可选中（不会触发播放），行末的播放 / 收藏 / 删除等按钮会暂时淡出，避免误点。
  · 全选 / 取消全选：多选工具条上的「全选」和电脑端表头「#」处都能全选当前列表（搜索 / 筛选后的结果），全部选中后按钮变成「取消全选」，再点一下清空；工具栏会实时显示「已选 N 首」。
  · 取消：点工具条上的「取消」会退出多选，并把这批已选的歌曲全部清空（不需要逐首取消）；切换左侧视图、切换到在线模式、打开合集或歌单为空时也会自动退出并清空已选。
  · 批量加入合集：选中多首后点「＋ 加入合集（N）」，弹窗会列出所有自建合集，点一个合集即可把已选歌曲一次性加入（已在合集里的会自动跳过，完成后提示「已添加 X 首到某合集（D 首原本就在合集里）」）；也可以直接输入名称「新建并添加」，把已选歌曲一次加进新合集。加入完成后自动退出多选。
  · 批量收藏：点「♥ 收藏（N）」可把已选歌曲一次性加入「我的喜欢」（已在喜欢里的自动跳过）。
  · 搜索后全选：先搜索 / 筛选再点「全选」，只选中当前筛选出来的歌曲，方便只把某个歌手或某个关键词的歌批量加入合集。

补充：一键删除（卸载并清理）
  · 点设置底部的「🗑 一键删除」，会先列出将要删除的内容：程序数据目录（配置、缓存歌曲、歌词、封面缓存、合集、下载记录）、程序文件目录（程序本体）、自定义缓存 / 下载目录（下载的歌曲等，可取消勾选）、桌面启动器 exe，同时列出「不会删除」的位置。
  · 点「确认删除全部」后会先结束正在运行的相关进程（播放器服务、桌面歌词窗、下载任务等），再删除上面勾选的全部文件；约 2~10 秒完成，页面会显示「一键删除完成」，关闭页面即可。
  · 你「读取」的原位置歌曲文件夹绝不删除；位于系统保护位置（磁盘根目录、桌面/文档/下载等个人目录、源码仓库）的目录也不会纳入删除。删除后无法恢复，请确认后再操作。

补充：专辑封面（自动联网抓取并缓存）
  · 初次使用时，没有内嵌封面的歌曲会由后台线程自动联网抓取专辑封面（先查网易云音乐，再查 iTunes），界面先显示渐变占位，抓到后自动补上列表缩略图与播放页封面，无需手动操作。
  · 抓到的封面保存在 covers 文件夹（单文件版在数据目录 %LOCALAPPDATA%\\大杂烩音乐播放器\\covers，便携版在程序目录 covers），下次启动直接使用，不会重复联网；升级版本也会保留。
  · 优先级：歌曲内嵌封面 > 网络专辑封面 > 歌手图兜底（音乐库/images）；没抓到的歌曲按无封面处理（渐变占位），7 天后才会再尝试一次；断网时不记为失败，下次启动自动重试。
  · 在线播放（试听）的歌曲同样会自动抓取并显示封面，缓存在 covers/online_* 里，同一首歌再次在线播放直接命中。

三、在线搜歌下载
  · 点右上角「⬇ 搜歌下载」，输入歌名或歌手，勾选想要的版本后点「下载所选」。
  · 支持并行下载：开始下载后，弹窗顶部会显示每个下载任务的独立进度条（可一边看进度一边继续搜索、继续下载其他歌曲，互不阻塞）；关闭弹窗不影响后台下载，右上角按钮会显示进行中的任务数量。
  · 下载中的任务可随时点「取消」中断，半成品会自动清理；已完成/已取消/失败的记录可点「×」移除。
  · 同一任务勾选多首时会自动同时下载 3 首，最多可同时运行 8 个下载任务，整体进度按每首歌的进度汇总。
  · 下载弹窗里的「取链音源」可以自己勾选想用的音源（默认已勾选 栖弦、裤佬、椰子 三个）；可多选，按勾选顺序依次尝试所选音质档。
  · 「优先音质」可选母带（最高音质）、Hi-Res / 无损、FLAC；已移除 320k / 128k 低码率档（容易出现不是所搜歌曲或取链失败的问题），所有档位都只取无损音源。
  · 音源文件都放在「音源」文件夹。想换音源：把新的 .js 放进该文件夹并重启程序，即可在弹窗里勾选。
  · 下载的歌曲存入「缓存 / 下载目录」（默认「音乐库」，可在「⚙ 设置」里改到其它磁盘），歌词自动存入其下的「歌词」文件夹。
  · 搜索与下载需要联网；个别歌曲因版权或音源失效可能取链失败，换一个音源勾选再试即可。

四、在线播放与插播
  · 顶部「自行导入 / 在线播放」可随时切换；切换不会打断当前正在播放的歌曲。
  · 在线模式下搜索框搜索网络歌曲，点结果即可试听，不下载、不导入音乐库。
  · 在线试听默认 FLAC 无损，可单独切换「试听音质」（可选 Hi-Res / 母带）；网络较慢时不建议选母带。
  · 在线结果行末尾的「⤭」是插播按钮：加入下一首队列，当前本地歌曲播完后自动播放该在线歌曲，播完再回到原本地歌单。
  · 在线播放需要联网，首次取链通常等待几秒；直链失效时重新点一次歌曲即可。
  · 在线试听会自动匹配并显示在线同步歌词（LRCLIB / 网易云）；没找到时可点歌词区的「⌕ 在线搜索歌词」手动搜索挑选。

五、合集与在线试听（左侧栏）
  · 左侧栏「合集」默认只保留「我的歌单」（全部歌曲），不再按歌手自动生成合集；自己新建的自建合集也会列在这里。点合集名即可在右侧查看曲目清单。
  · 合集只保存歌名 / 歌手 / 专辑 / 时长等文字信息，不含音频文件；点任意歌曲即按「歌名 + 歌手」在线匹配音源并流式播放，边下边播，不下载也不保存到本地。
  · 把程序（或单文件版 exe）发给别人，对方即使没有这些歌曲文件，也能在左侧栏看到合集并直接点歌试听（需要联网）；首次运行会把随程序附带的合集清单 collections_seed.json 复制到数据目录的 collections.json。
  · 合集试听默认匹配 FLAC 无损，可在合集面板右上角「试听音质」切换 Hi-Res / 母带；取链一般 1~6 秒，同一首歌 4 分钟内再次播放直接命中缓存，连播 / 下一首基本秒开，播放成功后还会在后台预取下一首。
  · 合集里支持「▶ 播放全部」、上一首 / 下一首、随机 / 单曲循环、点歌曲行暂停或继续；在线直链失效时会自动重新取链一次并回到原来的播放位置继续播放。
  · 合集试听（以及在线播放）时同样可以点黑胶唱片进入放大播放页：显示自动匹配的在线同步歌词，也可随时「⌕ 搜索歌词」更换；右上角「🎛 音效」照常打开 FxSound 调音台。
  · 合集歌曲属于在线试听，不会写入本地歌单或「我的喜欢」。
  · 歌单变化后想更新合集：点左侧栏「合集」右边的「⟳ 刷新」，按当前本地歌单重新生成（本地歌单为空时不会覆盖随程序附带的合集）。
  · 自建合集：点左侧栏「合集」右边的「＋ 新建」，输入自定义名称即可创建自己的合集（左侧栏里带金色边框的就是自建合集，排在自动合集前面）。打开自建合集后，面板上方有「＋ 添加歌曲」（从本地歌单搜索挑选，可连续添加多首）、「✎ 重命名」「✕ 删除」；合集里每首歌右侧的「✕」可单独移除（只删合集条目，不动本地文件），带「本地」标记的歌旁边还有垃圾桶按钮可直接删除本地歌曲文件。
  · 「我的歌单」合集里每首歌右侧有「移出歌单」和「删除本地歌曲」两个按钮，用法与歌单列表里相同（详见「补充：歌单歌曲的移出与删除」）。
  · 添加歌曲的两个入口：本地歌单每行末尾的「＋」按钮、在线搜索结果每行末尾的「＋」按钮——点开会列出所有自建合集，点一个即可加入，也可以直接输入名称「新建并添加」。要一次加入多首，可在本地歌单点列表上方的「☑ 多选」勾选多首后点「＋ 加入合集」（详见「补充：列表多选」）。
  · 自建合集中的歌曲会标明来源：「本地」标记的歌直接从你电脑读取本地文件播放（无损、无需联网）；「在线」标记的歌（从在线搜索加进来的）在线匹配音源流式试听，同样支持上一首 / 下一首、放大歌词与 FxSound 音效。把程序发给别人听时，对方没有本地文件的自建合集歌曲会自动走在线试听。
  · 自建合集保存在数据目录的 collections.json 里，点「⟳ 刷新」重新生成自动合集时自建合集会原样保留；删除合集只删除合集本身，不会删除本地歌曲文件（最多 50 个自建合集，名称最长 24 个字）。

六、歌词
  · 歌词按完整文件名匹配，「隐形游乐场」与「隐形游乐场（情绪过山车）」等不同版本不会串词。
  · 自动查找顺序：手动指定（导入或在线选定）→ 音频文件内嵌歌词 → 歌曲所在文件夹及子文件夹 → 缓存目录/歌词（含子文件夹）→ 缓存目录（含子文件夹）→ 已读取的文件夹（含子文件夹）；.lrc 为 UTF-8 或 GBK 编码都能正常显示。
  · 歌词不对（例如歌词是别的歌手的同名版本）：在放大播放页歌名右侧点「⌕ 搜索歌词」（或歌词抽屉右上角「⌕ 搜歌词」），弹窗第一条通常是本文件内嵌歌词，下面列出在线搜索到的各版本；点「使用此歌词」立即更换并记住（保存在 音乐库/歌词/_manual，不改动歌曲原目录）。
  · 没有歌词的歌：歌词抽屉和放大播放页都会显示「⌕ 在线搜索歌词」「导入 .lrc 歌词」按钮。
  · 在线搜索歌词：同时检索 LRCLIB 与网易云，每条结果都显示歌名、歌手、专辑、时长（并标出与当前歌曲时长是否一致）、歌词预览，可展开查看全部歌词；带「✓ 匹配当前歌曲」标记的排在前面。挑中后点「使用此歌词」立即生效并保存，下次播放自动加载（保存在 音乐库/歌词/_manual，不改动歌曲原目录）。
  · 导入 .lrc：弹出文件选择窗口选本机 .lrc 文件，带时间轴即可导入使用；本地歌曲同样会记住这次选择。也可以随时在放大播放页歌名右侧或歌词抽屉右上角点「⌕ 搜索歌词」更换已匹配的歌词。
  · 放大播放页可滚轮或按住鼠标拖动歌词；停止操作 3 秒后自动回到当前播放句。
  · 手动浏览时中心锁定条显示时间和歌词，点金色 ▶ 从该句开始播放。
  · 桌面字幕：点主控制栏的「幕」按钮（或放大播放页右上角「🖥 桌面字幕」）会在桌面悬浮显示当前歌词（当前句 + 下一句，白色描边字），本地、在线、合集试听都支持，随播放实时更新，暂停时变淡。
  · 桌面字幕窗始终置顶、不抢焦点：按住鼠标左键拖动可移动位置，滚轮可缩放字号，右键单击关闭（按钮状态会同步恢复）；位置和字号保存在数据目录的 subtitle.json 里，下次开启沿用。停止服务或关闭播放器时字幕窗会自动退出。
  · 桌面字幕的配色预设（经典白 / 暖金 / 樱粉 / 星蓝 / 森绿 / 荧光）、已播放 / 未播放歌词颜色、大小与「锁定位置（禁止拖动）」可以在「⚙ 设置 → 桌面歌词」里调整，修改实时同步到正在显示的字幕窗；「恢复默认歌词样式」一键还原；锁定后只能滚轮缩放和右键关闭，需要到设置里解锁才能拖动。

七、FxSound 音效调音台
  · 进入放大播放页，点右上角「🎛 音效」。
  · 可调电源、预设、清晰度/氛围/环绕/动态/低音、10 段均衡器、主增益、平衡与输出设备。
  · 参数通过 FxSound 官方命令行接口实时生效，与 FxSound 本体设置同步。
  · 首次使用（新电脑）打开面板时会自动安装 FxSound 虚拟声卡驱动：系统会弹出一次管理员确认，点「是」即可，无需手动运行安装程序；若误点了「否」，面板里点「重新一键启用音效」再试即可。
  · 驱动安装完成后会自动启动 FxSound 并载入调音面板。
  · FxSound 是系统级音效，会影响整个 Windows 系统的声音；可在面板关掉电源或恢复原预设。
  · 如自动安装失败，包内仍保留「FxSound安装程序.exe」可手动运行一次（安装后 FxSound 与调音面板照常联动）。

八、PotPlayer
  · 右上角「↗ PotPlayer」会用压缩包内自带的 PotPlayer 打开当前歌曲（无需另装）。
  · 也可以直接双击「PotPlayer\\PotPlayer64.exe」使用。
  · 网页内已可直接播放音频，PotPlayer 作为备用解析器（例如个别网页无法解码的格式）。

九、常见问题
  · 浏览器打不开 / 启动失败：确认 8765 端口没被占用；可先运行「停止服务.bat」再重新启动。
  · 「搜歌下载」没有音源或报错：确认「音源」文件夹内是 .js 文件且没有被杀毒软件删除。
  · 拷贝给别人：换电脑/换目录请拷贝整个文件夹（含「音乐库」）；程序会自动按新位置重建歌单。别人电脑上的歌曲如果在其它盘，直接点「读取歌曲/文件夹」原地读取即可，不用复制。
  · 别人没有我的歌曲文件也能试听：左侧栏「合集」清单随程序携带（collections_seed.json），打开即可看到「我的歌单」（全部歌曲）；点歌是在线匹配音源、流式播放，不下载也不保存到本地（需要联网）。
  · 合集里点歌提示取链失败：多为网络波动或音源临时失效，再点一次即可；也可以在合集面板右上角把「试听音质」切到 FLAC 再试。
  · C 盘空间不够：打开左下角「⚙ 设置」，把「缓存 / 下载目录」改到 D 盘等其它磁盘，并勾选迁移已有歌曲。
  · 如果别人直接往「音乐库」或已读取的文件夹里拷入/删除了歌曲，回到页面刷新一下（或切回窗口）会自动识别。
  · 不小心加错歌单 / 想删掉本地歌曲：歌单每行末尾有「移出」（只隐藏不删文件，可在「⚙ 设置 → 已移出歌单的歌曲」恢复）和「删除」（确认后从读取的文件夹删除本地音频文件）两个按钮。
  · 想把很多首歌一次加进合集 / 我的喜欢：点列表上方的「☑ 多选」，勾选或点「全选」，再点「＋ 加入合集（N）」或「♥ 收藏（N）」；点「取消」会把已选歌曲全部清空。
  · 个别杀毒软件可能对 PotPlayer 或 Node 组件误报，如被拦截请添加信任。
  · 系统要求：Windows 10 / 11 64 位；浏览器建议 Edge 或 Chrome。
  · 更换应用图标（源码目录操作）：把图片（jpg/png）放到任意位置，执行 `python make_icons.py --src 图片路径` 生成 `icons\\` 三张 PNG 与 `app.ico`（需要 Pillow：`pip install pillow`；加 `--dry` 可先出预览），再依次运行 `build_desktop.py → build_dist.py → build_standalone.py` 重新打包，桌面 exe 与网页/PWA 图标会一起更新；只改网页图标的话替换 `icons\\` 下三张 PNG 后刷新即可，手机端已添加的主屏图标需删除后重新添加。
  · 歌词特效：顶部「✦ 特效」可开关；只在本页面处于前台时触发，切到其他窗口会自动停止。
  · 进度条：可拖动到任意位置（包括接近末尾）；若音频加载中断会自动恢复播放，也可再点播放键或重拖进度条恢复。

十、目录说明
  大杂烩音乐播放器.exe       Windows 桌面启动器（Edge/Chrome 应用窗口）
  启动.bat / 停止服务.bat    启动、停止本地服务
  FxSound\\                  包内 FxSound 程序与驱动组件（首次打开音效面板自动启用）
  FxSound安装程序.exe        官方安装程序（仅在自动启用失败时作为兜底手动运行）
  音乐库\\                   默认缓存/下载目录：下载与拖拽导入的歌曲、歌词（歌词\\）、歌手封面（images\\）
  covers\\                   专辑封面缓存（内嵌封面、网络抓取的 album_* / online_* 封面；单文件版在数据目录里）
  user_config.json           用户设置（界面颜色/字体/字号、更改过的缓存目录、读取的歌曲位置；首次修改后生成）
  collections_seed.json      随程序附带的合集清单（只有「我的歌单」，仅文字信息；单文件版在 app 目录里）
  collections.json           合集数据（首次运行由 collections_seed.json 复制生成；点「⟳ 刷新」后按当前歌单更新，自建合集保存在这里；单文件版在数据目录 %LOCALAPPDATA%\\大杂烩音乐播放器）
  subtitle.json              桌面字幕窗的位置、字号、已播放/未播放歌词颜色与位置锁定（首次调整后生成；单文件版在数据目录 %LOCALAPPDATA%\\大杂烩音乐播放器）
  playlist_hidden.json       被「移出歌单」隐藏的歌曲清单（不删文件，可在设置里恢复；首次移出后生成；单文件版在数据目录 %LOCALAPPDATA%\\大杂烩音乐播放器）
  音源\\                     洛雪音源 .js 文件（在下载弹窗里选择）
  PotPlayer\\                便携版 PotPlayer
  runtime\\                  内置 Python 与 Node 运行环境（请勿删除）
  manifest.webmanifest       手机端网页应用清单（「添加到主屏幕」时显示名称与图标）
  icons\\                    手机端 / 桌面图标（icon-192、icon-512、apple-touch-icon）
  config.json               路径配置（一般不用改；加 "lan": false 可关闭手机访问）
'''


def ensure_embed_zip():
    if os.path.isfile(EMBED_ZIP) and os.path.getsize(EMBED_ZIP) > 1000000:
        return
    os.makedirs(TMP, exist_ok=True)
    print('下载嵌入版 Python:', EMBED_URL)
    urllib.request.urlretrieve(EMBED_URL, EMBED_ZIP)


def find_node():
    for c in NODE_CANDS:
        if os.path.isfile(c):
            return c
    w = shutil.which('node')
    if w:
        return w
    raise FileNotFoundError('未找到 node.exe')


def main():
    t0 = time.time()
    ensure_embed_zip()
    node_exe = find_node()
    if os.path.isdir(STAGE_PARENT):
        shutil.rmtree(STAGE_PARENT)
    os.makedirs(STAGE)
    os.makedirs(OUT_ROOT, exist_ok=True)

    # 1. 应用代码
    for f in APP_FILES:
        shutil.copy2(os.path.join(BASE, f), os.path.join(STAGE, f))
    # 手机端 PWA 图标（manifest.webmanifest 已在 APP_FILES 中）
    shutil.copytree(os.path.join(BASE, 'icons'), os.path.join(STAGE, 'icons'))
    print('代码文件:', len(APP_FILES), '+ icons/')

    # 2. 音乐库目录（空）
    os.makedirs(os.path.join(STAGE, '音乐库', '歌词'), exist_ok=True)

    # 3. 音源
    src_dst = os.path.join(STAGE, '音源')
    os.makedirs(src_dst)
    n_src = 0
    for f in sorted(os.listdir(SOURCES_SRC)):
        if f.lower().endswith('.js'):
            shutil.copy2(os.path.join(SOURCES_SRC, f), os.path.join(src_dst, f))
            n_src += 1
    print('音源:', n_src)

    # 4. 嵌入版 Python
    py_dir = os.path.join(STAGE, 'runtime', 'python')
    os.makedirs(py_dir)
    with zipfile.ZipFile(EMBED_ZIP) as z:
        z.extractall(py_dir)
    print('Python 嵌入版:', len(os.listdir(py_dir)), '个文件')

    # 5. Node
    node_dir = os.path.join(STAGE, 'runtime', 'node')
    os.makedirs(node_dir)
    shutil.copy2(node_exe, os.path.join(node_dir, 'node.exe'))
    print('Node:', round(os.path.getsize(node_exe) / 1048576, 1), 'MB')

    # 6. PotPlayer（去掉个人历史与 Whisper 语音模块）
    pot_dst = os.path.join(STAGE, 'PotPlayer')

    def _ignore(d, names):
        skip = {'History', 'Whisper', 'uninstall.exe'}
        return [n for n in names if n in skip or n.lower().startswith('uninstall') or n.lower().endswith('.log')]

    shutil.copytree(POT_SRC, pot_dst, ignore=_ignore)
    pot_files = sum(len(fs) for _, _, fs in os.walk(pot_dst))
    pot_size = sum(os.path.getsize(os.path.join(dp, f)) for dp, _, fs in os.walk(pot_dst) for f in fs)
    print('PotPlayer:', pot_files, '个文件', round(pot_size / 1048576, 1), 'MB')

    # 6.5 FxSound（程序 + 官方安装器；虚拟音频驱动仍需在目标电脑安装一次）
    if not os.path.isdir(FXSOUND_SRC):
        raise FileNotFoundError('未找到 FxSound 安装目录：' + FXSOUND_SRC)
    fx_dst = os.path.join(STAGE, 'FxSound')
    shutil.copytree(FXSOUND_SRC, fx_dst, ignore=_ignore)
    fx_files = sum(len(fs) for _, _, fs in os.walk(fx_dst))
    fx_size = sum(os.path.getsize(os.path.join(dp, f)) for dp, _, fs in os.walk(fx_dst) for f in fs)
    print('FxSound:', fx_files, '个文件', round(fx_size / 1048576, 1), 'MB')
    installer = next((p for p in FXSOUND_INSTALLER_CANDS if os.path.isfile(p)), '')
    if not installer:
        raise FileNotFoundError('未找到 FxSound 官方安装器 fxsound_setup.exe')
    shutil.copy2(installer, os.path.join(STAGE, 'FxSound安装程序.exe'))
    print('FxSound 安装器:', round(os.path.getsize(installer) / 1048576, 1), 'MB')

    # 6.6 Windows 桌面启动器（若已构建则随包携带）
    if os.path.isfile(DESKTOP_EXE_SRC):
        shutil.copy2(DESKTOP_EXE_SRC, os.path.join(STAGE, '大杂烩音乐播放器.exe'))
        print('桌面 exe:', round(os.path.getsize(DESKTOP_EXE_SRC) / 1048576, 1), 'MB')
    else:
        print('提示：尚未构建桌面 exe，可运行 build_desktop.py 后重新打包')

    # 7. 配置 / 启动脚本 / 说明
    with open(os.path.join(STAGE, 'config.json'), 'w', encoding='utf-8') as fp:
        json.dump(CONFIG, fp, ensure_ascii=False, indent=2)
    with open(os.path.join(STAGE, '启动.bat'), 'w', encoding='ascii', newline='\r\n') as fp:
        fp.write(START_BAT)
    with open(os.path.join(STAGE, '停止服务.bat'), 'w', encoding='ascii', newline='\r\n') as fp:
        fp.write(STOP_BAT)
    with open(os.path.join(STAGE, '使用说明.txt'), 'w', encoding='utf-8-sig', newline='\r\n') as fp:
        fp.write(README)

    # 8. 压缩（保持单个根目录，含空目录条目）
    if os.path.exists(ZIP_PATH):
        os.remove(ZIP_PATH)
    total = 0
    count = 0
    with zipfile.ZipFile(ZIP_PATH, 'w', zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as zf:
        for dp, dns, fns in os.walk(STAGE):
            rel_dir = os.path.relpath(dp, STAGE_PARENT).replace('\\', '/')
            if not fns and not dns:
                zf.writestr(zipfile.ZipInfo(rel_dir + '/'), b'')
            for f in sorted(fns):
                full = os.path.join(dp, f)
                arc = os.path.relpath(full, STAGE_PARENT).replace('\\', '/')
                zf.write(full, arc)
                count += 1
                total += os.path.getsize(full)
    zsize = os.path.getsize(ZIP_PATH)
    print('打包完成：%d 个文件，原始 %.1f MB → zip %.1f MB，用时 %.1fs' % (
        count, total / 1048576, zsize / 1048576, time.time() - t0))
    print('输出：', ZIP_PATH)


if __name__ == '__main__':
    main()

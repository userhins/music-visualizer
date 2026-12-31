# 大杂烩音乐播放器（music-visualizer）

一个开箱即用的本地 / 在线音乐播放器：读取电脑里的歌曲在网页里播放（无损 FLAC 直出、歌词、频谱可视化、歌词关键词全屏特效），支持搜歌下载、歌单合集在线试听、并行下载、在线歌曲插播、多版本歌词精确匹配，以及内置 FxSound 音效调音台。

> 更新记录见 [CHANGELOG.md](CHANGELOG.md)，每次改动都会提交并发布到 [Releases](../../releases)。

## 手机离线版（PWA，不依赖电脑）

`music-pwa/` 是独立的纯前端离线播放器（不启动电脑、不需要服务器）：手机浏览器打开 <https://userhins.github.io/music-visualizer/music-pwa/>，导入手机本地歌曲（FLAC / MP3 / M4A / WAV / OGG，复制到浏览器 IndexedDB），即可离线播放、封面、内嵌/同名 `.lrc` 歌词、歌单、拼音搜索、3 段均衡器；支持「添加到主屏幕」像 App 一样使用，断网、电脑关机都不影响。详见 [music-pwa/README.md](music-pwa/README.md)。

## 下载安装

到本仓库的 **Releases** 页面下载最新版本：

| 文件（Release 附件名） | 说明 |
| --- | --- |
| `DaZaHui-Music-Player_v0.4.0_Standalone.exe`（即单文件版 `大杂烩音乐播放器_单文件版.exe`） | 单个 exe，双击即用（自动解压程序文件并启动，升级直接双击新版 exe；歌单、设置、音乐库保存在 `%LOCALAPPDATA%\大杂烩音乐播放器`） |
| `DaZaHui-Music-Player_v0.4.0_Portable.zip`（即便携版 `大杂烩音乐播放器_便携版.zip`） | 解压到任意目录，双击 `大杂烩音乐播放器.exe` 或 `启动.bat` 使用；设置与数据随文件夹走 |
| `DaZaHui-Music-Player_v0.4.0_README.txt`（即 `说明文档.txt`） | 详细使用说明 |

> 两个安装包都内置运行环境（Python / Node / PotPlayer / FxSound），无需另外安装。文件较大（约 237MB），放在 Release 附件里。
> GitHub 的 Release 附件名只支持 ASCII（中文会被替换成下划线），所以附件用英文名；下载后解压/改名即为中文名文件，内容完全一致。

最新版直链（把 `v0.4.0` 换成对应版本号，或访问 [最新 Release](../../releases/latest)）：

- 单文件版：`https://github.com/userhins/music-visualizer/releases/download/v0.4.0/DaZaHui-Music-Player_v0.4.0_Standalone.exe`
- 便携版：`https://github.com/userhins/music-visualizer/releases/download/v0.4.0/DaZaHui-Music-Player_v0.4.0_Portable.zip`
- 说明文档：`https://github.com/userhins/music-visualizer/releases/download/v0.4.0/DaZaHui-Music-Player_v0.4.0_README.txt`

## 主要功能

- **本地播放**：原地读取本地歌曲文件夹（不复制），无损 FLAC 直出，支持拖动进度、顺序 / 随机 / 单曲循环、插播下一首。
- **歌词**：内嵌歌词（ID3 USLT / FLAC LYRICS）优先 → 同名 `.lrc` → 在线搜索（LRCLIB / 网易云）手动挑选；放大页歌名右侧可随时「搜索歌词」更换。
- **单曲放大页**：黑胶 + 唱臂 + 封面模糊背景 + 星空粒子 + 逐行歌词滚动高亮，可拖动歌词、点句播放。
- **歌词关键词特效**：16 种全屏 Canvas 特效 + 单曲专属时间轴脚本，仅页面在前台时触发。
- **搜歌下载**：网易云 + QQ 音乐搜索，洛雪自定义音源取链，并行下载、单独取消，自动补抓歌词。
- **歌单合集 + 在线试听**：左侧栏「合集」列出我的歌单与各歌手合集；自己听本地歌曲时仍直接读取本地音乐库（如 `D:\大杂烩`），点合集歌曲时改为在线匹配音源、流式播放，不下载不保存到本地——把程序发给别人（对方没有歌曲文件）也能看到合集并试听，对方也可以自行「＋ 导入」自己的歌曲文件/文件夹。
- **在线播放**：在线搜索并试听网络歌曲，可插播到当前队列，播完回到原本地歌单。
- **FxSound 音效**：放大页右上角「🎛 音效」实时调节清晰度 / 环绕 / 低音 / 均衡器等，首次使用自动准备虚拟声卡驱动。
- **专辑封面**：内嵌封面优先，其次自动联网抓取并缓存，最后用歌手图兜底。

## 运行环境

- Windows 10 / 11 64 位，浏览器建议 Edge / Chrome。
- 开发运行只需 Python 3.13（服务端为纯标准库，零第三方依赖）；打包需 Node（用于执行洛雪音源沙盒）。

## 本地开发与打包

```bash
# 本地开发启动（默认端口 8765，读取 D:\大杂烩 或项目下 音乐库）
python server.py

# 生成合集种子（歌单变化后执行）
python gen_collections.py

# 打包便携版 zip（输出到 ../outputs）
python build_dist.py

# 生成单文件版 exe（需先执行 build_dist.py）
python build_standalone.py

# 一键发布到 GitHub：提交 → 打 tag → 推送 → 创建 Release 并上传 zip / exe / 说明文档
python release_github.py -m "feat: 本次改动说明" --tag v0.4.1 --title "v0.4.1 标题"
```

发布脚本凭据：环境变量 `GITHUB_TOKEN`，或 `%USERPROFILE%\.dhh_github_token` 文件（内容为 token）；仓库地址用 `--repo owner/name` 或项目内 `.github_repo` 文件指定。

## 目录结构

```
server.py             本地 HTTP 服务（歌单、音频流、歌词、在线搜索、合集与在线试听、下载调度、导入等）
config.py             路径与配置解析（config.json / 环境变量 / 默认值）
meta.py               音频元数据解析（时长、标签、内嵌封面、拼音索引）
dl_worker.py          搜歌下载 worker（搜索、洛雪音源取链、流式下载、歌词）
lx_sandbox.js         Node 沙盒（加载 音源/*.js 并执行取链）
cover_fetch.py        专辑封面抓取
fx.js                 歌词关键词全屏特效引擎
fx_setup.py           FxSound 调音台桥接（命令行实时调参）
desktop_app.py        桌面启动器（Edge/Chrome 应用窗口）
gen_collections.py    由 catalog.json 生成 collections_seed.json
collections_seed.json 随包分发的合集清单（歌单文字信息，不含音频）
index.html / style.css / app.js   前端页面与逻辑
pinyin_map.json       离线汉字拼音表（搜索用）
build_dist.py         便携版打包脚本
build_standalone.py   单文件版构建脚本
build_desktop.py      桌面启动器构建脚本
release_github.py     一键发布脚本（提交 + Release + 上传附件）
CHANGELOG.md          更新日志（记录每一次更改）
```

## 说明

- 歌单、封面缓存、下载状态等个人数据（`catalog.json`、`covers/`、`_dlwork/`、`.venv/`）不纳入版本管理。
- 安装包内的 PotPlayer 便携版、FxSound、`音源/*.js` 脚本均为第三方组件，版权归各自作者所有，仅用于个人学习与自用。

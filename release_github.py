# -*- coding: utf-8 -*-
"""一键发布到 GitHub：打包 → 提交 → 打 tag → 推送 → 创建 Release 并上传 zip / exe / 说明文档。

用法示例：
  python release_github.py -m "feat: 新增 XXX" --tag v0.4.1 --title "v0.4.1 新增 XXX"
  python release_github.py -m "fix: 修复 XXX" --tag v0.4.1 --notes "本次更新：..." --no-build

凭据：
  - Token：--token 参数 > 环境变量 GITHUB_TOKEN / GH_TOKEN > 文件 %USERPROFILE%/.dhh_github_token（第一行）
  - 仓库：--repo 参数 > 环境变量 DHH_GH_REPO > 项目目录 .github_repo 文件（内容 owner/name）> git remote origin
  - 仓库不存在时可加 --create-repo 让脚本通过 API 新建（默认私有，加 --public 则公开）

说明：
  - 便携版 zip / 单文件版 exe 都超过 GitHub 单文件 100MB 限制，不能进 git 历史，只作为 Release 附件上传（单个附件上限 2GB）。
  - Release 说明默认取 CHANGELOG.md 中与 tag 对应的小节（形如 `## [v0.4.1] - 2026-12-30`），找不到则用 --title / 提交说明。
"""
import argparse
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = os.path.dirname(os.path.abspath(__file__))
OUT_ROOT = os.path.normpath(os.path.join(BASE, '..', 'outputs'))
API = 'https://api.github.com'
UPLOADS = 'https://uploads.github.com'
ASSETS = ['大杂烩音乐播放器_便携版.zip', '大杂烩音乐播放器_单文件版.exe', '说明文档.txt']
# GitHub Release 附件名只保留 ASCII（中文会被替换成下划线），上传时用英文名
ASSET_ASCII = {
    '大杂烩音乐播放器_便携版.zip': 'DaZaHui-Music-Player_{ver}_Portable.zip',
    '大杂烩音乐播放器_单文件版.exe': 'DaZaHui-Music-Player_{ver}_Standalone.exe',
    '说明文档.txt': 'DaZaHui-Music-Player_{ver}_README.txt',
}


def asset_name(local_name, tag):
    return ASSET_ASCII.get(local_name, local_name).format(ver=tag)
TOKEN_FILES = [
    os.path.join(os.path.expanduser('~'), '.dhh_github_token'),
    os.path.join(BASE, '.github_token'),
]


def die(msg):
    print('错误：' + msg)
    sys.exit(1)


def run(cmd, cwd=None, env=None, check=True, capture=True):
    e = dict(os.environ)
    e['GIT_TERMINAL_PROMPT'] = '0'
    if env:
        e.update(env)
    p = subprocess.run(cmd, cwd=cwd or BASE, env=e, check=False,
                       stdout=subprocess.PIPE if capture else None,
                       stderr=subprocess.STDOUT if capture else None,
                       text=True, encoding='utf-8', errors='replace')
    if check and p.returncode != 0:
        die('命令失败（%s）：%s\n%s' % (p.returncode, ' '.join(cmd[:4]), (p.stdout or '').strip()[-1500:]))
    return (p.stdout or '').strip()


def git_out(args, check=True):
    p = subprocess.run(['git'] + args, cwd=BASE, env=dict(os.environ, GIT_TERMINAL_PROMPT='0'),
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                       encoding='utf-8', errors='replace')
    if p.returncode != 0:
        if check:
            die('命令失败（%d）：git %s\n%s' % (p.returncode, ' '.join(args[:3]), (p.stdout or '').strip()[-1500:]))
        return ''
    return (p.stdout or '').strip()


def load_token(args):
    if args.token:
        return args.token.strip()
    for k in ('GITHUB_TOKEN', 'GH_TOKEN'):
        if os.environ.get(k):
            return os.environ[k].strip()
    for p in TOKEN_FILES:
        try:
            with open(p, 'r', encoding='utf-8') as fp:
                t = fp.readline().strip()
            if t:
                return t
        except Exception:
            continue
    return ''


def api(method, path, token, body=None, timeout=30):
    url = path if path.startswith('http') else API + path
    data = None
    headers = {
        'Authorization': 'Bearer ' + token,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'dhh-music-release-script',
    }
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode('utf-8')
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return json.loads(raw.decode('utf-8')) if raw else {}
    except urllib.error.HTTPError as e:
        raw = e.read().decode('utf-8', 'replace')
        try:
            info = json.loads(raw)
        except Exception:
            info = {'message': raw[:500]}
        raise RuntimeError('HTTP %d %s %s：%s' % (e.code, method, path, json.dumps(info, ensure_ascii=False)[:600]))


def resolve_repo(args, token):
    repo = args.repo or os.environ.get('DHH_GH_REPO') or ''
    if not repo:
        f = os.path.join(BASE, '.github_repo')
        if os.path.isfile(f):
            repo = open(f, 'r', encoding='utf-8').read().strip()
    if not repo:
        url = git_out(['remote', 'get-url', 'origin'], check=False)
        m = re.search(r'github\.com[:/]([^/]+)/([^/]+?)(?:\.git)?/?$', url or '')
        if m:
            repo = m.group(1) + '/' + m.group(2)
    repo = (repo or '').strip().strip('/')
    if repo.startswith('https://github.com/'):
        repo = repo[len('https://github.com/'):]
    if repo.endswith('.git'):
        repo = repo[:-4]
    if not re.match(r'^[\w.-]+/[\w.-]+$', repo or ''):
        die('未确定 GitHub 仓库（owner/name）。请用 --repo owner/name，或把 owner/name 写入项目目录 .github_repo 文件。')
    return repo


def extract_notes(tag, title, message):
    """从 CHANGELOG.md 取与 tag 对应的小节作为 Release 说明"""
    path = os.path.join(BASE, 'CHANGELOG.md')
    if os.path.isfile(path):
        text = open(path, 'r', encoding='utf-8').read().replace('\r\n', '\n')
        ver = tag[1:] if tag.startswith('v') else tag
        pat = re.compile(r'^## \[?v?' + re.escape(ver) + r'\]?[^\n]*\n(.*?)(?=^## |\Z)', re.M | re.S)
        m = pat.search(text)
        if m and m.group(1).strip():
            return m.group(1).strip()
    return (title or tag) + ('\n\n' + message if message else '')


def find_curl():
    for c in (r'C:\Windows\System32\curl.exe', shutil.which('curl'), 'curl'):
        if c and (os.path.isfile(c) or c == 'curl'):
            return c
    return 'curl'


def upload_asset(repo, release_id, token, file_path, upload_name=''):
    name = upload_name or os.path.basename(file_path)
    size = os.path.getsize(file_path)
    q = urllib.parse.quote(name)
    url = '%s/repos/%s/releases/%d/assets?name=%s' % (UPLOADS, repo, release_id, q)
    cmd = [find_curl(), '-sS', '-X', 'POST', url,
           '-H', 'Authorization: Bearer ' + token,
           '-H', 'Content-Type: application/octet-stream',
           '-H', 'Content-Length: %d' % size,
           '-H', 'User-Agent: dhh-music-release-script',
           '--data-binary', '@' + file_path,
           '--max-time', '3600', '--retry', '2', '--retry-delay', '5']
    t0 = time.time()
    print('  上传 %s（%.1f MB）…' % (name, size / 1048576))
    out = run(cmd, check=False)
    try:
        info = json.loads(out)
    except Exception:
        die('上传 %s 失败：%s' % (name, out[:500]))
    if info.get('state') != 'uploaded' or info.get('size') != size:
        die('上传 %s 校验失败：%s' % (name, json.dumps(info, ensure_ascii=False)[:500]))
    if info.get('name') != name:
        # 名字被 GitHub 改写（如非 ASCII）时改回预期名称
        fixed = api('PATCH', '/repos/%s/releases/assets/%d' % (repo, info['id']), token, {'name': name})
        if fixed.get('name') == name:
            info = fixed
        else:
            print('  ! 附件名未能改为 %s（当前 %s），下载链接：%s' % (name, info.get('name'), info.get('browser_download_url')))
    print('  ✓ %s 已上传（%.1f MB，%.0fs）→ %s' % (name, size / 1048576, time.time() - t0, info.get('browser_download_url')))


def main():
    ap = argparse.ArgumentParser(description='打包并发布大杂烩音乐播放器到 GitHub Release')
    ap.add_argument('-m', '--message', default='', help='git 提交说明（有改动时必填）')
    ap.add_argument('--tag', default='', help='版本 tag，如 v0.4.1')
    ap.add_argument('--title', default='', help='Release 标题（默认用 tag）')
    ap.add_argument('--notes', default='', help='Release 更新说明（默认取 CHANGELOG.md 对应小节）')
    ap.add_argument('--repo', default='', help='GitHub 仓库 owner/name')
    ap.add_argument('--token', default='', help='GitHub Token（不推荐写命令行，建议放环境变量或 ~/.dhh_github_token）')
    ap.add_argument('--no-build', action='store_true', help='跳过重新打包（直接用 outputs 下现有文件）')
    ap.add_argument('--no-push', action='store_true', help='只提交不推送（调试用）')
    ap.add_argument('--create-repo', action='store_true', help='仓库不存在时自动新建')
    ap.add_argument('--public', action='store_true', help='配合 --create-repo：新建公开仓库（默认私有）')
    args = ap.parse_args()

    token = load_token(args)
    if not token:
        die('未找到 GitHub Token：请设置环境变量 GITHUB_TOKEN，或写入 %s（第一行为 token）。' % TOKEN_FILES[0])
    repo = resolve_repo(args, token)
    print('仓库：%s' % repo)

    # 1. 确认仓库存在（必要时新建）
    try:
        info = api('GET', '/repos/' + repo, token)
    except RuntimeError as e:
        if 'HTTP 404' in str(e) and args.create_repo:
            name = repo.split('/', 1)[1]
            info = api('POST', '/user/repos', token, {
                'name': name, 'private': not args.public,
                'description': '大杂烩音乐播放器：本地/在线音乐播放器，支持歌单合集在线试听、搜歌下载、歌词特效与 FxSound 音效',
            })
            repo = info['full_name']
            print('已新建仓库：%s（%s）' % (repo, '公开' if not info.get('private') else '私有'))
        else:
            die('仓库 %s 不存在或无权访问（%s）。确认仓库地址与 Token 权限（classic 需 repo，fine-grained 需 Contents 读写）。' % (repo, e))
    owner = repo.split('/', 1)[0]
    branch = info.get('default_branch') or 'main'
    print('默认分支：%s' % branch)

    # 2. 打包（便携版 zip + 单文件版 exe）
    if not args.no_build:
        print('打包便携版与单文件版…')
        run([sys.executable, os.path.join(BASE, 'build_dist.py')], capture=False)
        run([sys.executable, os.path.join(BASE, 'build_standalone.py')], capture=False)
    for f in ASSETS:
        p = os.path.join(OUT_ROOT, f)
        if not os.path.isfile(p):
            die('缺少待上传文件：' + p + '（可去掉 --no-build 重新打包）')
    zip_path = os.path.join(OUT_ROOT, ASSETS[0])

    # 3. 初始化 git 仓库与身份
    if not os.path.isdir(os.path.join(BASE, '.git')):
        git_out(['init'])
        print('已初始化 git 仓库')
    cur_branch = git_out(['rev-parse', '--abbrev-ref', 'HEAD'], check=False)
    if not cur_branch or cur_branch == 'HEAD':
        git_out(['checkout', '-B', branch])
    if not git_out(['config', 'user.name'], check=False):
        git_out(['config', 'user.name', owner])
    if not git_out(['config', 'user.email'], check=False):
        git_out(['config', 'user.email', '%s@users.noreply.github.com' % owner])
    remote_url = 'https://github.com/%s.git' % repo
    if git_out(['remote', 'get-url', 'origin'], check=False):
        git_out(['remote', 'set-url', 'origin', remote_url])
    else:
        git_out(['remote', 'add', 'origin', remote_url])

    # 4. 提交改动
    git_out(['add', '-A'])
    status = git_out(['status', '--porcelain'])
    has_commit = bool(git_out(['rev-parse', '--verify', 'HEAD'], check=False))
    if status:
        if not args.message:
            die('工作区有未提交改动，请用 -m "提交说明" 指定提交信息。\n' + status[:1000])
        git_out(['commit', '-m', args.message])
        print('已提交：%s' % args.message.splitlines()[0])
    elif not has_commit:
        die('仓库没有任何可提交的文件')
    else:
        print('工作区干净，无需新提交')

    # 5. 打 tag
    tag = args.tag.strip()
    if not tag:
        # 未指定 tag 时用日期时间生成
        tag = 'v' + time.strftime('%Y.%m.%d-%H%M')
    if not git_out(['tag', '-l', tag], check=False):
        git_out(['tag', '-a', tag, '-m', args.title or args.message or tag])
        print('已打 tag：%s' % tag)
    else:
        print('tag 已存在：%s（将复用/更新对应 Release 的附件）' % tag)

    # 6. 推送分支与 tag（token 只用于本次命令，不写入 .git/config）
    if not args.no_push:
        auth = base64.b64encode(('x-access-token:' + token).encode('utf-8')).decode('ascii')
        head = git_out(['rev-parse', '--abbrev-ref', 'HEAD'])
        push_base = ['-c', 'http.extraheader=AUTHORIZATION: basic ' + auth, 'push', 'origin']
        run(['git'] + push_base + [head + ':refs/heads/' + branch], capture=False)
        run(['git'] + push_base + ['refs/tags/' + tag], capture=False)
        print('已推送分支 %s 与 tag %s' % (head, tag))

    # 7. 创建 / 复用 Release
    title = args.title or tag
    notes = args.notes or extract_notes(tag, title, args.message)
    rel = None
    try:
        rel = api('GET', '/repos/%s/releases/tags/%s' % (repo, urllib.parse.quote(tag)), token)
    except RuntimeError as e:
        if 'HTTP 404' not in str(e):
            raise
    if rel is None:
        rel = api('POST', '/repos/%s/releases' % repo, token, {
            'tag_name': tag, 'name': title, 'body': notes, 'draft': False, 'prerelease': False,
        })
        print('已创建 Release：%s' % rel.get('html_url'))
    else:
        print('Release 已存在，更新说明并替换附件：%s' % rel.get('html_url'))
        rel = api('PATCH', '/repos/%s/releases/%d' % (repo, rel['id']), token, {'name': title, 'body': notes})

    # 8. 上传附件（同名先删旧；GitHub 附件名用 ASCII，中文会被替换成下划线）
    existing = {a['name']: a for a in rel.get('assets') or []}
    for f in ASSETS:
        aname = asset_name(f, tag)
        if aname in existing:
            api('DELETE', '/repos/%s/releases/assets/%d' % (repo, existing[aname]['id']), token)
            print('  已移除旧附件：%s' % aname)
        upload_asset(repo, rel['id'], token, os.path.join(OUT_ROOT, f), aname)

    # 9. 汇总
    rel2 = api('GET', '/repos/%s/releases/%d' % (repo, rel['id']), token)
    print('\n发布完成：%s' % rel2.get('html_url'))
    for a in rel2.get('assets') or []:
        print('  - %s  %.1f MB  %s' % (a['name'], a['size'] / 1048576, a['browser_download_url']))


if __name__ == '__main__':
    main()

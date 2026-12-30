# -*- coding: utf-8 -*-
"""根据当前歌单 catalog.json 生成合集种子文件 collections_seed.json。

合集种子随安装包（便携版 / 单文件版）一起分发：别人拿到程序后，即使没有歌曲文件，
也能在左侧栏看到合集并在线试听（流式读取，不保存到本地）。
用法：python gen_collections.py
"""
import json
import os
import time

BASE = os.path.dirname(os.path.abspath(__file__))
CATALOG = os.path.join(BASE, 'catalog.json')
SEED = os.path.join(BASE, 'collections_seed.json')


def main():
    with open(CATALOG, 'r', encoding='utf-8') as fp:
        cat = json.load(fp)
    tracks = cat.get('tracks') or []
    import server   # 复用服务端的合集生成逻辑
    cols = server.build_collections_from_tracks(tracks)
    data = {'version': 1, 'updated': time.time(), 'collections': cols}
    tmp = SEED + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as fp:
        json.dump(data, fp, ensure_ascii=False, indent=1)
    os.replace(tmp, SEED)
    total = sum(len(c['songs']) for c in cols)
    print('已生成 %s：%d 个合集，共 %d 首（去重前累计）' % (os.path.basename(SEED), len(cols), total))
    for c in cols:
        print('  - %s（%d 首）' % (c['name'], len(c['songs'])))


if __name__ == '__main__':
    main()

// sw.js — 离线缓存（应用外壳 + 静态资源），音频与封面数据存在 IndexedDB，不经过这里
const CACHE = 'dhh-pwa-v1.9.0';
const ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './t2s.js',
  './audio-meta.js',
  './db.js',
  './zip.js',
  './pinyin_map.json',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];
// 应用外壳关键文件：在线时优先取新版本（避免更新后 index.html 已是新版、app.js 还是旧缓存导致按钮失灵），
// 离线 / 超时再回退到缓存；其它资源仍走缓存优先 + 后台更新。
const SHELL = new Set(['', 'index.html', 'app.js', 'style.css', 'sw.js', 't2s.js', 'audio-meta.js', 'db.js', 'zip.js']);

self.addEventListener('install', (ev) => {
  ev.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

function putCache(req, res) {
  if (!res || !res.ok || res.type !== 'basic') return;
  const copy = res.clone();
  caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
}

self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 导航请求：网络优先，离线回退 index.html
  if (req.mode === 'navigate') {
    ev.respondWith(
      fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('./index.html', copy)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match('./index.html').then((r) => r || caches.match('./')))
    );
    return;
  }

  const file = url.pathname.split('/').pop() || '';
  // 应用外壳：网络优先（超时 2.5s 回退缓存），保证新版及时生效；离线仍可用缓存
  if (SHELL.has(file)) {
    ev.respondWith(
      new Promise((resolve) => {
        let settled = false;
        const done = (res) => { if (!settled && res) { settled = true; resolve(res); } };
        const timer = setTimeout(() => {
          caches.match(req).then((hit) => { if (hit) done(hit); });
        }, 2500);
        fetch(req).then((res) => {
          clearTimeout(timer);
          if (res && res.ok) putCache(req, res);
          done(res);
        }).catch(() => {
          clearTimeout(timer);
          caches.match(req).then((hit) => {
            if (hit) done(hit);
            else fetch(req).then(done).catch(() => resolve(Response.error()));
          });
        });
      })
    );
    return;
  }

  // 其它静态资源：缓存优先，后台更新（stale-while-revalidate）
  ev.respondWith(
    caches.match(req).then((hit) => {
      const net = fetch(req).then((res) => {
        putCache(req, res);
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});

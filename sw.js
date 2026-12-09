/* 오프라인 사용: 앱 파일을 저장해 두고, 연결되어 있으면 새 판을 먼저 받는다 */
const CACHE = 'sedline-eeg-v19';
const FILES = ['./', 'index.html', 'style.css', 'edf.js', 'dsp.js', 'demo.js', 'store.js', 'app.js',
  'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-180.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('sedline-eeg-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(
    // 브라우저가 10분쯤 들고 있는 예전 파일을 쓰지 않도록 서버에 매번 확인한다(바뀌지 않았으면 내려받지 않음)
    fetch(e.request.url, { cache: 'no-cache' }).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html')))
  );
});

// 앱처럼 빠르게 켜지도록 화면 껍데기를 캐시한다.
// 네트워크 우선 — 인터넷이 되면 항상 최신, 안 되면 캐시로 연다.
// /api/* 는 절대 캐시하지 않는다 (질문·동기화는 항상 서버로).

const CACHE = "cpa-shell-v1";
const SHELL = ["./", "./index.html", "./manifest.json", "./apple-touch-icon.png", "./icon-512.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;      // 질문·동기화·사진은 항상 네트워크

  e.respondWith(
    fetch(req)
      .then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then(hit => hit || caches.match("./index.html")))
  );
});

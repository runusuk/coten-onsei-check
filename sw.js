// オフライン用: アプリ本体とFirebaseのプログラムを端末に保存しておく
const V = "onsei-v42";
const SHELL = ["./", "index.html", "style.css", "app.js", "live.html", "live.js", "firebase-config.js", "manifest.json", "icon.svg", "apple-touch-icon.png",
  "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js",
  "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js",
  "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js"];
self.addEventListener("install", e => { e.waitUntil(caches.open(V).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  const mine = u.origin === location.origin;
  const fbLib = u.hostname === "www.gstatic.com" && u.pathname.startsWith("/firebasejs/");
  if (!mine && !fbLib) return; // ドライブ・Firestoreの通信は触らない
  // 自分のファイルは「ネット優先、だめなら保存分」。更新がすぐ届くように
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const c = r.clone(); caches.open(V).then(x => x.put(e.request, c)); } return r; }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match("index.html"))));
});

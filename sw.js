// Alu Cut Pro — fonctionne hors ligne, se met à jour tout seul quand il y a du réseau
const V = 'acp-v3';
const CORE = ['./', 'index.html', 'manifest.json', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png'];
// Seuls ces domaines externes sont mis en cache (bibliothèques et polices)
const EXT_OK = ['cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];
const LIBS = [
  'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(V)
      .then(c => Promise.all([...CORE.map(u => c.add(u).catch(() => {})), ...LIBS.map(u => c.add(u).catch(() => {}))]))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Réseau avec délai max : sur une mauvaise connexion on passe vite au cache
function reseau(r) {
  return new Promise((ok, ko) => {
    const t = setTimeout(ko, 3500);
    fetch(r).then(x => { clearTimeout(t); ok(x); }, err => { clearTimeout(t); ko(err); });
  });
}

self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;                 // paiement (POST) : jamais intercepté
  const u = new URL(r.url);
  if (u.pathname.startsWith('/api/')) return;
  if (u.hostname.indexOf('alu-cut-pro-pay') === 0) return;   // serveur de paiement : jamais en cache

  if (u.origin === location.origin) {
    // Nos fichiers : réseau d'abord (mises à jour immédiates), cache si hors ligne
    e.respondWith(
      reseau(r).then(res => {
        if (res && res.ok) { const cp = res.clone(); caches.open(V).then(c => c.put(r, cp)); }
        return res;
      }).catch(() => caches.match(r, { ignoreSearch: true }).then(m => m || (r.mode === 'navigate' ? caches.match('index.html') : Response.error())))
    );
  } else {
    if (u.protocol !== 'https:' || EXT_OK.indexOf(u.hostname) === -1) return;   // autres domaines : jamais interceptés
    // Bibliothèques et polices : cache d'abord, rafraîchies en arrière-plan
    e.respondWith(
      caches.match(r).then(m => {
        const net = fetch(r).then(res => {
          if (res && (res.ok || res.type === 'opaque')) { const cp = res.clone(); caches.open(V).then(c => c.put(r, cp)); }
          return res;
        }).catch(() => m);
        return m || net;
      })
    );
  }
});
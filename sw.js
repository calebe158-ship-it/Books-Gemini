const CACHE = 'leitor-v30', CDN = 'https://cdn.jsdelivr.net/gh/johnfactotum/foliate-js@78914ae/'
const FILES = ['./', ...['view.js', 'epubcfi.js', 'progress.js', 'overlayer.js', 'text-walker.js', 'epub.js', 'vendor/zip.js'].map(f => CDN + f)]
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(async c => {
  await Promise.allSettled(FILES.map(f => c.add(new Request(f, { cache: 'reload' }))))
  await c.add(new Request('icon.png?v=becf7d88', { cache: 'reload' })).catch(() => {})
  await self.skipWaiting()
})))
self.addEventListener('activate', e => e.waitUntil(caches.keys()
  .then(ks => Promise.all(ks.filter(k => k.startsWith('leitor-') && k !== CACHE).map(k => caches.delete(k))))
  .then(() => self.clients.claim())))
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url)
  const cdn = req.url.startsWith(CDN), own = url.origin === location.origin
  if (req.method !== 'GET' || !(cdn || own)) return
  if (own && url.searchParams.has('__aistudio_auth_token')) return
  const fetchWithTimeout = (url, opts = {}, ms = 3500) => {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), ms)
    return fetch(url, { ...opts, signal: ctrl.signal }).finally(() => clearTimeout(t))
  }
  const network = () => (own ? fetchWithTimeout(req.url, { cache: 'no-cache', redirect: req.mode === 'navigate' ? 'manual' : 'follow' }, 3500) : fetch(req)).then(async res => {
    if (res && !res.redirected && (res.ok || res.type === 'opaque')) {
      try { await (await caches.open(CACHE)).put(req, res.clone()) } catch {}
    }
    return res
  })
  const cached = () => caches.match(req, { ignoreSearch: true })
  // biblioteca fixa (foliate-js via jsDelivr): cache primeiro com fallback para rede e cache em tempo de execução
  // arquivos do site: internet primeiro, para atualizar
  e.respondWith(cdn ? cached().then(r => r || network().catch(() => Response.error()))
    : network().catch(async () => await cached() || (req.mode === 'navigate' && await caches.match('./')) || Response.error()))
})

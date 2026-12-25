const CACHE = 'leitor-v39', CDN_CACHE = 'foliate-78914ae', CDN = 'https://cdn.jsdelivr.net/gh/johnfactotum/foliate-js@78914ae/'
const CDN_ROOTS = ['view.js', 'epubcfi.js', 'progress.js', 'overlayer.js', 'text-walker.js', 'epub.js', 'vendor/zip.js'].map(f => CDN + f)
const IMPORT_RE = /(?:from\s+|import\s*\(\s*|import\s+)['"](\.\.?\/[^'"]+\.js)['"]/g

async function precacheCdn(c) {
  const seen = new Set()
  const queue = [...CDN_ROOTS]
  while (queue.length) {
    const url = queue.shift()
    if (!url || seen.has(url) || !url.startsWith(CDN)) continue
    seen.add(url)
    try {
      let res = await c.match(url, { ignoreSearch: true })
      if (!res) {
        res = await fetch(url, { mode: 'cors', credentials: 'omit' })
        if (res && res.ok) await c.put(url, res.clone())
      }
      if (res && res.ok && url.endsWith('.js')) {
        const txt = await res.clone().text()
        IMPORT_RE.lastIndex = 0
        let m
        while ((m = IMPORT_RE.exec(txt))) {
          try {
            const next = new URL(m[1], url).href
            if (next.startsWith(CDN) && !seen.has(next)) queue.push(next)
          } catch {}
        }
      }
    } catch {}
  }
}

self.addEventListener('install', e => e.waitUntil((async () => {
  const appCache = await caches.open(CACHE)
  await Promise.allSettled([
    appCache.add(new Request('./', { cache: 'reload' })),
    appCache.add(new Request('icon.png?v=9cf24465', { cache: 'reload' })),
  ])
  const cdnCache = await caches.open(CDN_CACHE)
  await precacheCdn(cdnCache)
  await self.skipWaiting()
})()))

self.addEventListener('activate', e => e.waitUntil(caches.keys()
  .then(ks => Promise.all(ks.filter(k => k.startsWith('leitor-') && k !== CACHE).map(k => caches.delete(k))))
  .then(() => self.clients.claim())))

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url)
  const cdn = req.url.startsWith(CDN), own = url.origin === location.origin
  if (req.method !== 'GET' || !(cdn || own)) return
  if (own && url.searchParams.has('__aistudio_auth_token')) return

  const fetchWithTimeout = (target, opts = {}, ms = 3500) => {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), ms)
    return fetch(target, { ...opts, signal: ctrl.signal }).finally(() => clearTimeout(t))
  }

  if (cdn) {
    e.respondWith((async () => {
      const c = await caches.open(CDN_CACHE)
      const hit = await c.match(req.url, { ignoreSearch: true })
      if (hit) return hit
      try {
        const res = await fetch(req)
        if (res && !res.redirected && res.ok) {
          try { await c.put(req.url, res.clone()) } catch {}
        }
        return res
      } catch {
        return Response.error()
      }
    })())
    return
  }

  // arquivos do site: internet primeiro com timeout de 3500ms, para atualizar
  const network = () => fetchWithTimeout(req.url, { cache: 'no-cache', redirect: req.mode === 'navigate' ? 'manual' : 'follow' }, 3500).then(async res => {
    if (res && !res.redirected && (res.ok || res.type === 'opaque')) {
      try { await (await caches.open(CACHE)).put(req.url, res.clone()) } catch {}
    }
    return res
  })
  const cached = () => caches.open(CACHE).then(c => c.match(req.url, { ignoreSearch: true }))
  e.respondWith(network().catch(async () => await cached() || (req.mode === 'navigate' && await caches.open(CACHE).then(c => c.match('./'))) || Response.error()))
})

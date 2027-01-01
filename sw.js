const CACHE = 'leitor-v85', CDN_CACHE = 'foliate-78914ae', CDN = 'https://cdn.jsdelivr.net/gh/johnfactotum/foliate-js@78914ae/'
const CDN_ROOTS = [
  'view.js',
  'paginator.js',
  'fixed-layout.js',
  'epub.js',
  'epubcfi.js',
  'progress.js',
  'overlayer.js',
  'text-walker.js',
  'search.js',
  'uri-template.js',
  'smil.js',
  'vendor/zip.js',
  'vendor/fflate.js',
].map(f => CDN + f)
const IMPORT_RE = /['"](\.\.?\/[^'"\s]+\.js)['"]/g

function fetchWithTimeout(target, opts = {}, ms = 3500) {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), ms)
  return fetch(target, { ...opts, signal: ctrl.signal }).finally(() => clearTimeout(t))
}

async function toCleanCdnResponse(res) {
  const buf = await res.clone().arrayBuffer()
  return new Response(buf, {
    status: 200,
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    },
  })
}

function makeSameOriginJsResponse(buf) {
  return new Response(buf, {
    status: 200,
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=31536000',
    },
  })
}

async function precacheCdn(c) {
  const seen = new Set()
  const queue = [...CDN_ROOTS]
  let failed = 0
  while (queue.length) {
    const url = queue.shift()
    if (!url || seen.has(url) || !url.startsWith(CDN)) continue
    seen.add(url)
    try {
      let res = await c.match(url, { ignoreSearch: true, ignoreVary: true })
      if (res && res.headers.has('vary')) {
        try {
          const clean = makeSameOriginJsResponse(await res.clone().arrayBuffer())
          await c.put(url, clean.clone())
          res = clean
        } catch {}
      }
      if (!res) {
        res = await fetchWithTimeout(url, { mode: 'cors', credentials: 'omit' }, 6000)
        if (res && !res.redirected && res.ok) {
          const clean = makeSameOriginJsResponse(await res.clone().arrayBuffer())
          await c.put(url, clean.clone())
          res = clean
        } else {
          if (!res || res.status !== 404) failed++
          res = null
        }
      }
      if (res && res.ok && url.endsWith('.js')) {
        const txt = await res.clone().text()
        IMPORT_RE.lastIndex = 0
        let m
        while ((m = IMPORT_RE.exec(txt))) {
          try {
            const next = new URL(m[1], url).href.split('?')[0].split('#')[0]
            if (next.startsWith(CDN) && !seen.has(next)) queue.push(next)
          } catch {}
        }
      }
    } catch {
      failed++
    }
  }
  let cached = 0
  try {
    const keys = await c.keys()
    cached = keys.filter(k => k.url.startsWith(CDN)).length
  } catch {}
  return { cached, total: seen.size, failed }
}

self.addEventListener('install', e => e.waitUntil((async () => {
  const appCache = await caches.open(CACHE)
  await appCache.addAll([
    new Request('./', { cache: 'reload' }),
    new Request('./index.html', { cache: 'reload' }),
    new Request('./sw.js', { cache: 'reload' }),
  ])
  await appCache.add(new Request('icon.png?v=28eb98fa', { cache: 'reload' })).catch(() => {})
  const cdnCache = await caches.open(CDN_CACHE)
  await precacheCdn(cdnCache)
  await self.skipWaiting()
})()))

self.addEventListener('activate', e => e.waitUntil((async () => {
  const appCache = await caches.open(CACHE)
  const [hasRoot, hasIndex] = await Promise.all([
    appCache.match('./', { ignoreSearch: true }),
    appCache.match('./index.html', { ignoreSearch: true }),
  ])
  if (hasRoot && hasIndex) {
    const ks = await caches.keys()
    await Promise.all(ks.filter(k => k.startsWith('leitor-') && k !== CACHE).map(k => caches.delete(k)))
  }
  await self.clients.claim()
})()))

self.addEventListener('message', e => {
  if (e.data?.type !== 'ENSURE_OFFLINE_CDN') return
  e.waitUntil((async () => {
    const cdnCache = await caches.open(CDN_CACHE)
    const status = await precacheCdn(cdnCache)
    const payload = { type: 'OFFLINE_CDN_STATUS', ...status }
    try {
      if (e.ports && e.ports[0]) e.ports[0].postMessage(payload)
      else if (e.source?.postMessage) e.source.postMessage(payload)
    } catch {}
  })())
})

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return
  const cdn = req.url.startsWith(CDN), own = url.origin === location.origin
  if (req.method !== 'GET' || !(cdn || own)) return
  if (own && url.searchParams.has('__aistudio_auth_token')) return

  if (cdn) {
    e.respondWith((async () => {
      const cleanUrl = url.origin + url.pathname
      const c = await caches.open(CDN_CACHE)
      const hit = await c.match(req.url, { ignoreSearch: true, ignoreVary: true })
      if (hit) {
        if (hit.headers.has('vary') || !hit.headers.has('access-control-allow-origin')) {
          try {
            const clean = await toCleanCdnResponse(hit)
            await c.put(cleanUrl, clean.clone())
            return clean
          } catch {}
        }
        return hit
      }
      try {
        const res = await fetchWithTimeout(req.url, { mode: 'cors', credentials: 'omit' }, 6000)
        if (res && !res.redirected && res.ok) {
          const clean = await toCleanCdnResponse(res)
          try { await c.put(cleanUrl, clean.clone()) } catch {}
          return clean
        }
        return res
      } catch {
        return Response.error()
      }
    })())
    return
  }

  const scopePath = new URL(self.registration.scope).pathname
  const foliatePrefix = scopePath + 'foliate/'
  if (own && url.pathname.startsWith(foliatePrefix)) {
    const rel = url.pathname.slice(foliatePrefix.length)
    if (!rel || rel.includes('..')) return
    const cdnUrl = CDN + rel
    e.respondWith((async () => {
      const c = await caches.open(CDN_CACHE)
      const hit = await c.match(cdnUrl, { ignoreSearch: true, ignoreVary: true })
      if (hit) {
        const buf = await hit.clone().arrayBuffer()
        return makeSameOriginJsResponse(buf)
      }
      try {
        const res = await fetchWithTimeout(cdnUrl, { mode: 'cors', credentials: 'omit' }, 6000)
        if (!res || !res.ok) return Response.error()
        const buf = await res.arrayBuffer()
        try { await c.put(cdnUrl, makeSameOriginJsResponse(buf.slice(0))) } catch {}
        return makeSameOriginJsResponse(buf)
      } catch {
        return Response.error()
      }
    })())
    return
  }

  const isShell = req.mode === 'navigate' || url.pathname === scopePath || url.pathname === scopePath + 'index.html'

  const updateOwn = async (saveShellAliases = false) => {
    const res = await fetchWithTimeout(req.url, { cache: 'no-cache', redirect: req.mode === 'navigate' ? 'manual' : 'follow' }, 3500)
    if (res && !res.redirected && (res.ok || res.type === 'opaque')) {
      try {
        const c = await caches.open(CACHE)
        await c.put(req.url, res.clone())
        if (saveShellAliases && res.ok) {
          await c.put('./', res.clone())
          await c.put('./index.html', res.clone())
        }
      } catch {}
    }
    return res
  }

  if (isShell) {
    e.respondWith((async () => {
      const c = await caches.open(CACHE)
      const hit = await c.match(req.url, { ignoreSearch: true, ignoreVary: true })
        || await c.match('./', { ignoreSearch: true, ignoreVary: true })
        || await c.match('./index.html', { ignoreSearch: true, ignoreVary: true })
      if ((!req.mode || req.mode !== 'navigate') && req.cache === 'no-cache') {
        try {
          return await updateOwn(true)
        } catch {
          return hit || Response.error()
        }
      }
      const bgUpdate = updateOwn(true)
      if (hit) {
        e.waitUntil(bgUpdate.catch(() => {}))
        return hit
      }
      try {
        return await bgUpdate
      } catch {
        return await c.match('./', { ignoreSearch: true, ignoreVary: true })
          || await c.match('./index.html', { ignoreSearch: true, ignoreVary: true })
          || Response.error()
      }
    })())
    return
  }

  const cached = () => caches.open(CACHE).then(c => c.match(req.url, { ignoreSearch: true, ignoreVary: true }))
  e.respondWith(updateOwn(false).catch(async () => await cached() || Response.error()))
})

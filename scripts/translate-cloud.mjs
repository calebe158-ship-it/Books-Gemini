#!/usr/bin/env node
import path from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import AdmZip from 'adm-zip'
import * as cheerio from 'cheerio'

// =========================================================
// Configuração (via variáveis de ambiente — nunca logar segredos)
// =========================================================
const SUPABASE_URL = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '')
const SUPABASE_SERVICE_ROLE_KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()
const TARGET_LANG = String(process.env.TARGET_LANG || 'pt-BR').trim() || 'pt-BR'
const IS_SCHEDULED = process.env.GITHUB_EVENT_NAME === 'schedule'
const GITHUB_TOKEN = String(process.env.GITHUB_TOKEN || '').trim()
const GITHUB_REPOSITORY = String(process.env.GITHUB_REPOSITORY || '').trim()
const GITHUB_REF_NAME = String(process.env.GITHUB_REF_NAME || 'main').trim() || 'main'
const GITHUB_RUN_ID = String(process.env.GITHUB_RUN_ID || '').trim()
const CHAIN_COUNT = Math.max(0, parseInt(process.env.CHAIN_COUNT || '0', 10) || 0)
const MAX_CHAIN_RUNS = 12
const MODEL_SNAPSHOT_STORAGE_PATH = '_system/gemini-models-snapshot.json'

const STORAGE_BUCKET = 'library'
const OFFLINE_TRAD_SCHEMA_VER = 3
const OFFLINE_CHUNK_SIZE = 4400
const OFFLINE_MAX_SENTENCES = 55
const OFFLINE_MAX_OUTPUT_TOKENS = 24576
const OFFLINE_FETCH_TIMEOUT_MS = 180_000
const SB_FETCH_TIMEOUT_MS = 60_000
const MAX_RUN_MS = 45 * 60 * 1000
const RUN_START_MS = Date.now()

const TRAD_LANG_LABELS = {
  'pt-BR': 'português do Brasil',
  'pt-PT': 'português de Portugal',
  en: 'inglês',
  'es-419': 'espanhol latino-americano',
  'es-ES': 'espanhol da Espanha',
  de: 'alemão',
  fr: 'francês',
  it: 'italiano',
  ja: 'japonês',
  ko: 'coreano',
  'zh-CN': 'chinês simplificado',
}

// =========================================================
// Pool offline exclusivo de alta precisão (futuro-prova, sem allowlist fixa)
// ZERO modelos legados (1.0/1.5/2.0/2.5), ZERO flash-lite. Prioridade genérica:
// Tier 0: Pro / Ultra / Gemini 4+ flagship -> Tier 1: Gemini 4+ não-flash (Helium/Hydrogen/futuros)
// -> Tier 2: Gemini 3+ Flash (maior versão primeiro) -> Tier 3: outros Gemini >= 3.0
// =========================================================
const GEM_OFFLINE_PRECISION_FALLBACK = ['gemini-helium', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash']
const GEM_LEGACY_VER_RE = /(?:^|[-/])(1\.0|1\.5|2\.0|2\.5)(?:[-.]|$)/i
const GEM_LEGACY_PRO_RE = /^gemini-(?:pro|flash|ultra|flash-lite)(?:-(?:vision|latest|exp))?$/i
const GEM_MODELS_EXCLUDE_RE = /(embedding|imagen|image|nano-banana|veo|lyria|tts|audio|live|native-audio|vision-only|thinking|aqa|robotics|computer-use|deep-research|learnlm|gemma|decision|transcribe|genie|omni|antigravity|moderation|guard|shield|rerank)/i
const GEM_PRO_MODEL_RE = /(?:^|[-/])(?:pro|ultra)(?:[-.]|$)/i
const GEM_LITE_MODEL_RE = /(?:^|[-/])lite(?:[-.]|$)|flash-lite/i
const GEM_HELIUM_RE = /(?:^|[-/])helium(?:[-.]|$)/i
const GEM_HYDROGEN_RE = /(?:^|[-/])hydrogen(?:[-.]|$)/i
const GEM_G4_PAID_RE = /(?:^|[-/])(?:neon|carbon|argon)(?:[-.]|$)/i

function createUserGemState() {
  return {
    modelPool: null,
    exhaustedReason: '', // 'quota' | 'zero_quota' | 'auth'
    resetTs: 0,
    cooldown: new Map(),
    failCount: new Map(),
    abortCount: new Map(),
    consecutive503: new Map(),
    healthPenalty: new Map(),
    rpdStrikes: new Map(),
    succeededModels: new Set(),
    invalidModels: new Set(),
    zeroQuotaModels: new Set(),
    dailyQuotaModels: new Set(),
    noThinkingModels: new Set(),
    thinkingModes: new Map(),
  }
}

function log(...args) {
  const elapsedSec = Math.floor((Date.now() - RUN_START_MS) / 1000)
  const mm = String(Math.floor(elapsedSec / 60)).padStart(2, '0')
  const ss = String(elapsedSec % 60).padStart(2, '0')
  console.log(`[${mm}:${ss}]`, ...args)
}

function timeLeftMs() {
  return MAX_RUN_MS - (Date.now() - RUN_START_MS)
}

function isTimeBudgetExceeded(reserveMs = 30_000) {
  return timeLeftMs() <= reserveMs
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
}

async function timedFetch(url, init = {}, timeoutMs = SB_FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => { try { ctrl.abort() } catch {} }, timeoutMs)
  try {
    return await fetch(url, { ...init, signal: ctrl.signal })
  } finally {
    clearTimeout(timer)
  }
}

// =========================================================
// Supabase REST + Storage (suporta sb_secret_... e JWT service_role)
// =========================================================
function sbHeaders(extra = {}) {
  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    ...extra,
  }
  if (!SUPABASE_SERVICE_ROLE_KEY.startsWith('sb_')) {
    headers.Authorization = `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
  }
  return headers
}

function encodeStoragePath(p) {
  return String(p || '')
    .replace(/^\/+/, '')
    .split('/')
    .map(seg => encodeURIComponent(seg))
    .join('/')
}

function tradCloudPath(uid, bookId, lang) {
  const safeLang = String(lang || 'pt-BR').replace(/[^a-zA-Z0-9_-]/g, '') || 'pt-BR'
  return `${uid}/trads/${bookId}_${safeLang}.json.gz`
}

const chapTradKey = (bookId, lang, ci) => `${bookId}|${lang}|${ci}`
const offlineMetaKey = (bookId, lang) => `${bookId}|${lang}|__meta`

async function sbParseError(res) {
  try {
    const j = await res.json()
    return j?.error_description || j?.msg || j?.message || j?.error || `HTTP ${res.status}`
  } catch {
    return `HTTP ${res.status}`
  }
}

async function fetchUserApiKeys() {
  const res = await timedFetch(`${SUPABASE_URL}/rest/v1/user_api_keys?select=user_id,gemini_api_key`, {
    method: 'GET',
    headers: sbHeaders({ Accept: 'application/json' }),
  }, 20_000)
  if (!res.ok) {
    throw new Error(`Falha ao consultar user_api_keys: ${await sbParseError(res)}`)
  }
  const rows = await res.json()
  const map = new Map()
  if (Array.isArray(rows)) {
    for (const r of rows) {
      const uid = String(r?.user_id || '').trim()
      const key = String(r?.gemini_api_key || '').trim()
      if (uid && key) map.set(uid, key)
    }
  }
  return map
}

async function fetchSyncedBooksMap() {
  const query = [
    'select=id,user_id,title,author,epub_path,epub_size,anchor,fraction,opened,updated_at,deleted_at',
    'deleted_at=is.null',
    'epub_path=not.is.null',
    'order=opened.desc.nullslast,updated_at.desc.nullslast',
  ].join('&')
  const res = await timedFetch(`${SUPABASE_URL}/rest/v1/library_books?${query}`, {
    method: 'GET',
    headers: sbHeaders({ Accept: 'application/json' }),
  }, 20_000)
  if (!res.ok) {
    throw new Error(`Falha ao consultar library_books: ${await sbParseError(res)}`)
  }
  const rows = await res.json()
  const map = new Map()
  if (Array.isArray(rows)) {
    for (const r of rows) {
      if (r?.id && r?.user_id && r?.epub_path && !r?.deleted_at) {
        map.set(`${r.user_id}|${r.id}`, r)
      }
    }
  }
  return map
}

async function fetchActiveTranslationJobs() {
  const query = [
    'select=user_id,book_id,lang,status,done_chapters,total_chapters,done_chunks,total_chunks,cur_chap_num,cur_chap_done,cur_chap_total,pause_note,resume_after,updated_at',
    'status=in.(queued,running,paused_quota)',
    'order=updated_at.desc',
  ].join('&')
  const res = await timedFetch(`${SUPABASE_URL}/rest/v1/translation_jobs?${query}`, {
    method: 'GET',
    headers: sbHeaders({ Accept: 'application/json' }),
  }, 20_000)
  if (!res.ok) {
    throw new Error(`Falha ao consultar translation_jobs: ${await sbParseError(res)}`)
  }
  const rows = await res.json()
  return Array.isArray(rows) ? rows : []
}

async function upsertTranslationJob(uid, bookId, lang, fields = {}) {
  try {
    const body = {
      user_id: uid,
      book_id: bookId,
      lang,
      ...fields,
      updated_at: new Date().toISOString(),
    }
    const res = await timedFetch(
      `${SUPABASE_URL}/rest/v1/translation_jobs?on_conflict=user_id,book_id,lang`,
      {
        method: 'POST',
        headers: sbHeaders({
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal',
        }),
        body: JSON.stringify(body),
      },
      15_000
    )
    if (!res.ok) {
      log(`  Aviso: falha ao atualizar translation_jobs (${await sbParseError(res)})`)
    }
  } catch (err) {
    log(`  Aviso: erro ao atualizar translation_jobs (${err?.message || err})`)
  }
}

async function fetchBookRowFromSupabase(uid, bookId) {
  try {
    const query = [
      'select=id,user_id,title,author,epub_path,epub_size,anchor,fraction,opened,updated_at,deleted_at',
      `user_id=eq.${encodeURIComponent(uid)}`,
      `id=eq.${encodeURIComponent(bookId)}`,
      'deleted_at=is.null',
      'limit=1',
    ].join('&')
    const res = await timedFetch(`${SUPABASE_URL}/rest/v1/library_books?${query}`, {
      method: 'GET',
      headers: sbHeaders({ Accept: 'application/json' }),
    }, 15_000)
    if (!res.ok) return null
    const rows = await res.json()
    return Array.isArray(rows) && rows.length ? rows[0] : null
  } catch {
    return null
  }
}

async function patchActiveTranslationJob(uid, bookId, lang, fields = {}, statuses = 'running,queued') {
  try {
    const q = `user_id=eq.${encodeURIComponent(uid)}&book_id=eq.${encodeURIComponent(bookId)}&lang=eq.${encodeURIComponent(lang)}&status=in.(${statuses})`
    const body = {
      ...fields,
      updated_at: new Date().toISOString(),
    }
    const res = await timedFetch(
      `${SUPABASE_URL}/rest/v1/translation_jobs?${q}`,
      {
        method: 'PATCH',
        headers: sbHeaders({
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        }),
        body: JSON.stringify(body),
      },
      12_000
    )
    if (!res.ok) {
      return { ok: false, updated: false }
    }
    const rows = await res.json().catch(() => [])
    return { ok: true, updated: Array.isArray(rows) && rows.length > 0 }
  } catch {
    return { ok: false, updated: false }
  }
}

async function patchRunningTranslationJob(uid, bookId, lang, fields = {}) {
  return patchActiveTranslationJob(uid, bookId, lang, fields, 'running,queued')
}

async function isJobPausedOrRemoved(uid, bookId, lang) {
  try {
    const q = `select=status&user_id=eq.${encodeURIComponent(uid)}&book_id=eq.${encodeURIComponent(bookId)}&lang=eq.${encodeURIComponent(lang)}&limit=1`
    const res = await timedFetch(`${SUPABASE_URL}/rest/v1/translation_jobs?${q}`, {
      method: 'GET',
      headers: sbHeaders({ Accept: 'application/json' }),
    }, 10_000)
    if (!res.ok) return ''
    const rows = await res.json()
    if (!Array.isArray(rows) || !rows.length) return 'removed'
    return rows[0]?.status === 'paused_user' ? 'paused_user' : ''
  } catch {
    return ''
  }
}

async function downloadStorageBuffer(objectPath, { allowNotFound = false } = {}) {
  const enc = encodeStoragePath(objectPath)
  const urls = [
    `${SUPABASE_URL}/storage/v1/object/authenticated/${STORAGE_BUCKET}/${enc}`,
    `${SUPABASE_URL}/storage/v1/object/${STORAGE_BUCKET}/${enc}`,
  ]
  let lastRes = null
  for (const url of urls) {
    const res = await timedFetch(url, { method: 'GET', headers: sbHeaders() }, SB_FETCH_TIMEOUT_MS)
    if (res.ok) {
      return Buffer.from(await res.arrayBuffer())
    }
    lastRes = res
    if (res.status === 404 || res.status === 400) {
      const txt = await res.clone().text().catch(() => '')
      if (/not[_\s-]?found|no such|404/i.test(txt) || res.status === 404) {
        if (allowNotFound) return null
      }
    }
  }
  const signRes = await timedFetch(`${SUPABASE_URL}/storage/v1/object/sign/${STORAGE_BUCKET}/${enc}`, {
    method: 'POST',
    headers: sbHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ expiresIn: 120 }),
  }, 20_000)
  if (signRes.ok) {
    const signData = await signRes.json().catch(() => null)
    const sUrl = signData?.signedURL || signData?.signedUrl || ''
    if (sUrl) {
      const fullSigned = `${SUPABASE_URL}/storage/v1${sUrl.startsWith('/') ? '' : '/'}${sUrl}`
      const dlRes = await timedFetch(fullSigned, { method: 'GET' }, SB_FETCH_TIMEOUT_MS)
      if (dlRes.ok) return Buffer.from(await dlRes.arrayBuffer())
      if (allowNotFound && dlRes.status === 404) return null
      throw new Error(`Falha ao baixar via URL assinada (${dlRes.status})`)
    }
  }
  if (allowNotFound && (!lastRes || lastRes.status === 404 || lastRes.status === 400)) return null
  throw new Error(`Falha ao baixar ${objectPath}: ${lastRes ? await sbParseError(lastRes) : 'sem resposta'}`)
}

async function downloadBookTradFromCloud(uid, bookId, lang) {
  const objPath = tradCloudPath(uid, bookId, lang)
  const buf = await downloadStorageBuffer(objPath, { allowNotFound: true })
  if (!buf || !buf.length) return null
  try {
    const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
    const jsonText = (isGzip ? gunzipSync(buf) : buf).toString('utf8')
    const parsed = JSON.parse(jsonText)
    if (!parsed?.meta || !Array.isArray(parsed.chapters)) return null
    return parsed
  } catch (err) {
    log(`Aviso: .json.gz corrompido ou ilegível para ${bookId} (${err?.message || err}); iniciando do zero.`)
    return null
  }
}

async function uploadBookTradToCloud(uid, bookId, lang, meta, chaptersMap) {
  const chapters = [...chaptersMap.values()].sort((a, b) => Number(a.ci || 0) - Number(b.ci || 0))
  const payload = {
    ver: 1,
    schemaVer: meta.schemaVer || OFFLINE_TRAD_SCHEMA_VER,
    bookId,
    lang,
    exportedAt: Date.now(),
    meta,
    chapters,
  }
  const gzBytes = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'))
  const objPath = tradCloudPath(uid, bookId, lang)
  const enc = encodeStoragePath(objPath)
  const res = await timedFetch(`${SUPABASE_URL}/storage/v1/object/${STORAGE_BUCKET}/${enc}`, {
    method: 'POST',
    headers: sbHeaders({
      'Content-Type': 'application/octet-stream',
      'x-upsert': 'true',
    }),
    body: gzBytes,
  }, SB_FETCH_TIMEOUT_MS)
  if (!res.ok) {
    throw new Error(`Falha upload ${objPath}: ${await sbParseError(res)}`)
  }
  return { bytes: gzBytes.length, path: objPath }
}

// =========================================================
// Idioma e normalização (idêntico ao index.html)
// =========================================================
function normalizeHyphenLangTag(raw) {
  const norm = String(raw || '').trim().replace(/_/g, '-')
  if (!norm) return ''
  const parts = norm.split('-').filter(Boolean)
  if (!parts.length) return ''
  const lang = parts[0].toLowerCase()
  if (lang === 'und' || lang === 'zxx' || !/^[a-z]{2,3}$/.test(lang)) return ''
  if (parts.length === 1) return lang
  const region = parts[1].length === 2 ? parts[1].toUpperCase() : parts[1]
  return `${lang}-${region}`
}

function baseLangCode(raw) {
  const norm = normalizeHyphenLangTag(raw)
  return norm ? norm.split('-')[0].toLowerCase() : ''
}

function guessTextHyphenLang(sample) {
  const s = String(sample || '').slice(0, 1200).toLowerCase()
  if (s.length < 40) return ''
  const score = re => (s.match(re) || []).length
  const en = score(/\b(the|and|that|with|from|they|have|this|were|would|there|their|about|which|when|what|your)\b/g)
  const pt = score(/\b(que|não|para|com|uma|por|mais|como|mas|foi|seu|sua|também|pelo|pela|entre|quando|muito)\b/g)
  const es = score(/\b(que|los|las|por|con|una|para|pero|como|más|sus|cuando|donde|entre|sobre|también)\b/g)
  const fr = score(/\b(les|des|que|dans|pour|avec|une|pas|mais|plus|comme|sur|elle|nous|vous|tout)\b/g)
  const de = score(/\b(der|die|das|und|nicht|mit|sich|auf|für|ist|ein|eine|dem|den|auch|aber)\b/g)
  const best = [['en', en], ['pt-BR', pt], ['es', es], ['fr', fr], ['de', de]].sort((a, b) => b[1] - a[1])[0]
  return best && best[1] >= 4 ? best[0] : ''
}

function normTradKey(s) {
  return String(s || '')
    .replace(/\u00AD/g, '')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .toLowerCase()
}

function extractUniqueWords(sentences) {
  const seen = new Set()
  const out = []
  const joined = Array.isArray(sentences) ? sentences.join(' ') : String(sentences || '')
  const matches = joined.match(/[\p{L}\p{N}]+(?:['\u2019\u2018-][\p{L}\p{N}]+)*/gu) || []
  for (const tok of matches) {
    const nk = normTradKey(tok)
    if (!nk || /^\d+$/.test(nk)) continue
    if (!seen.has(nk)) {
      seen.add(nk)
      out.push(nk)
    }
  }
  return out
}

function stripSceneBreakPrefix(str) {
  return String(str || '')
    .replace(/^\s*(?:[*∗⁎•·\-–—~_#✦✧❖⁂§※❦❧]\s*){2,}/u, '')
    .replace(/\s*(?:[*∗⁎•·\-–—~_#✦✧❖⁂§※❦❧]\s*){2,}$/u, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function isSceneBreakText(str) {
  const s = String(str || '').trim()
  if (!s) return true
  return /^[\s*∗⁎•·.\-–—~_#✦✧❖⁂§※❦❧]+$/u.test(s)
}

function countRealWords(s) {
  return (String(s || '').match(/[\p{L}\p{N}]+/gu) || []).length
}

function countFinalSents(s) {
  return (String(s || '').replace(/\.{2,}/g, '…').match(/[.!?]+(?=\s|$|["'”’»)\]])/g) || []).length
}

function sanitizeTradDelims(s) {
  return String(s || '')
    .replace(/<<<\s*(?:TARGET|END|ALVO|FIM)?\s*>>>?/gi, '')
    .replace(/<<<|>>>/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

function isSuspiciousTradLeak(origText, trText) {
  const orig = String(origText || '').trim()
  const outStr = sanitizeTradDelims(trText)
  if (!orig || !outStr) return false
  const inWords = Math.max(1, countRealWords(orig))
  const outWords = countRealWords(outStr)
  const inSents = countFinalSents(orig)
  const outSents = countFinalSents(outStr)
  const origEndsSent = /[.!?…]["'”’»)\]]*$/.test(orig)
  if (inWords <= 3) {
    return outWords > Math.max(8, inWords * 3 + 2)
      || outStr.length > Math.max(48, Math.ceil(orig.length * 3.2))
      || (inSents === 0 && outSents >= 2)
      || (outSents >= inSents + 1 && outWords >= inWords + 4)
      || (!origEndsSent && inWords >= 2 && outSents >= 1 && outWords >= inWords + 4)
  }
  const completedExtraSent = !origEndsSent && outSents >= inSents + 1 && outWords >= inWords + 3
  const wordAndLenLeak = outWords > Math.max(inWords + 6, Math.ceil(inWords * 1.85))
    && outStr.length > Math.max(orig.length + 30, Math.ceil(orig.length * 1.65))
  const hardLenLeak = outStr.length > Math.max(orig.length + 55, Math.ceil(orig.length * 2.15))
  const multiSentLeak = outSents >= inSents + 2 && outWords > inWords + 3
  return completedExtraSent || wordAndLenLeak || hardLenLeak || multiSentLeak
}

function isValidSingleWordTrad(v) {
  if (typeof v !== 'string') return false
  const t = sanitizeTradDelims(v)
  if (!t || t.length > 48) return false
  return t.split(/\s+/).filter(Boolean).length <= 5
}

function isValidPhraseTrad(v, origKey = '') {
  if (typeof v !== 'string') return false
  const t = sanitizeTradDelims(v)
  if (!t || t.length > 72) return false
  if (t.split(/\s+/).filter(Boolean).length > 8) return false
  if (origKey && isSuspiciousTradLeak(origKey, t)) return false
  return true
}

function normForChunkContains(s) {
  return String(s || '')
    .replace(/\u00AD/g, '')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\u00A0/g, ' ')
    .replace(/[^\p{L}\p{N}'-]+/gu, ' ')
    .replace(/(?:^|\s)['-]+|['-]+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function normalizeSentencesToArray(raw) {
  if (Array.isArray(raw)) {
    const out = []
    for (const it of raw) {
      if (!it || typeof it !== 'object') continue
      const origRaw = typeof it.orig === 'string' ? stripSceneBreakPrefix(it.orig) : ''
      const cleanOrig = stripSceneBreakPrefix(it.origNorm || origRaw || '')
      const origNorm = normTradKey(cleanOrig)
      const tr = stripSceneBreakPrefix(typeof it.tr === 'string' ? it.tr : (typeof it.t === 'string' ? it.t : ''))
      if (origNorm && tr && !isSceneBreakText(cleanOrig)) out.push({ origNorm, orig: origRaw, tr, ...(typeof it.al === 'string' ? { al: it.al } : {}) })
    }
    return out
  }
  if (raw && typeof raw === 'object') {
    const out = []
    for (const [k, v] of Object.entries(raw)) {
      const cleanOrig = stripSceneBreakPrefix(k)
      const origNorm = normTradKey(cleanOrig)
      const tr = stripSceneBreakPrefix(typeof v === 'string' ? v : (typeof v?.t === 'string' ? v.t : ''))
      if (origNorm && tr && !isSceneBreakText(cleanOrig)) out.push({ origNorm, orig: cleanOrig, tr })
    }
    return out
  }
  return []
}

const SENTENCE_SPLIT_RE = /([.!?…]+["'”’»)\]]*|[—–]["”’»])\s+/g

function splitTextChunks(text, maxChars = OFFLINE_CHUNK_SIZE, maxSentences = OFFLINE_MAX_SENTENCES) {
  const rawBlocks = Array.isArray(text) ? text : String(text || '').split(/\r?\n+/)
  const blocks = rawBlocks.map(b => String(b || '').replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (!blocks.length) return []
  const sentences = []
  for (const blk of blocks) {
    if (isSceneBreakText(blk)) continue
    const parts = blk
      .replace(SENTENCE_SPLIT_RE, '$1\n')
      .split('\n')
      .map(s => stripSceneBreakPrefix(s))
      .filter(Boolean)
    for (const p of parts) {
      if (!p || isSceneBreakText(p)) continue
      sentences.push(p)
    }
  }
  if (!sentences.length) return []
  const maxSents = (maxSentences === Infinity || maxSentences === 0 || maxSentences === null)
    ? Infinity
    : (Number(maxSentences) > 0 ? Number(maxSentences) : OFFLINE_MAX_SENTENCES)
  const chunks = []
  let cur = []
  let curLen = 0
  for (const sent of sentences) {
    const addLen = sent.length + (cur.length ? 1 : 0)
    if (cur.length && (curLen + addLen > maxChars || cur.length >= maxSents)) {
      chunks.push({ idx: chunks.length, sentences: cur })
      cur = [sent]
      curLen = sent.length
    } else {
      cur.push(sent)
      curLen += addLen
    }
  }
  if (cur.length) chunks.push({ idx: chunks.length, sentences: cur })
  return chunks
}

// =========================================================
// Extração EPUB compatível com foliate-js (book.sections / spine)
// =========================================================
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'BR', 'HR', 'SECTION', 'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER',
  'FIGCAPTION', 'DT', 'DD', 'PRE', 'TR', 'TD', 'TH',
])
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'IFRAME', 'SVG', 'NOSCRIPT', 'TEMPLATE', 'RT', 'RP'])

function extractCleanBlockLinesFromRoot(rootNode) {
  if (!rootNode) return []
  const lines = []
  let buf = ''
  const flush = () => {
    const cleaned = stripSceneBreakPrefix(buf.replace(/\s+/g, ' ').trim())
    buf = ''
    if (!cleaned || isSceneBreakText(cleaned)) return
    lines.push(cleaned)
  }
  const walk = node => {
    if (!node) return
    if (node.type === 'text') {
      buf += node.data || ''
      return
    }
    if (node.type !== 'tag' && node.type !== 'script' && node.type !== 'style') {
      if (Array.isArray(node.children)) {
        for (const ch of node.children) walk(ch)
      }
      return
    }
    const tag = String(node.name || '').toUpperCase()
    if (SKIP_TAGS.has(tag)) return
    const isBlock = BLOCK_TAGS.has(tag)
    if (isBlock) flush()
    if (tag === 'BR' || tag === 'HR') return
    if (Array.isArray(node.children)) {
      for (const ch of node.children) walk(ch)
    }
    if (isBlock) flush()
  }
  walk(rootNode)
  flush()
  return lines
}

function extractPlainTextFromXhtml(raw, href = '') {
  const looksXml = /\.(?:xhtml|xml)$/i.test(href) || /xmlns="http:\/\/www\.w3\.org\/1999\/xhtml"/i.test(raw)
  let $ = cheerio.load(raw, { xmlMode: looksXml })
  let body = $('body').get(0)
  if (!body && looksXml) {
    $ = cheerio.load(raw, { xmlMode: false })
    body = $('body').get(0) || $.root().get(0)
  } else if (!body) {
    body = $.root().get(0)
  }
  if (!body) return ''
  $('script, link, style, iframe, svg, noscript, template, rt, rp').remove()
  return extractCleanBlockLinesFromRoot(body).join('\n')
}

function buildZipEntryIndex(zip) {
  const exact = new Map()
  const lower = new Map()
  for (const entry of zip.getEntries()) {
    const clean = entry.entryName.replace(/^\/+/, '')
    exact.set(clean, entry)
    lower.set(clean.toLowerCase(), entry)
  }
  const find = targetPath => {
    const norm = path.posix.normalize(String(targetPath || '').replace(/\\/g, '/')).replace(/^\/+/, '')
    const candidates = [norm]
    try {
      const dec = decodeURIComponent(norm)
      if (dec !== norm) candidates.push(dec)
    } catch {}
    for (const c of candidates) {
      if (exact.has(c)) return exact.get(c)
      const lo = c.toLowerCase()
      if (lower.has(lo)) return lower.get(lo)
    }
    return null
  }
  return { find }
}

function parseEpubSections(epubBuffer, chunkConfigOrResolver = OFFLINE_CHUNK_SIZE) {
  const resolveChunkConfig = ci => {
    if (typeof chunkConfigOrResolver === 'function') {
      const res = chunkConfigOrResolver(ci)
      if (res && typeof res === 'object') {
        const cs = Number(res.chunkSize) > 0 ? Number(res.chunkSize) : OFFLINE_CHUNK_SIZE
        const ms = res.maxSentences === Infinity ? Infinity : (Number(res.maxSentences) > 0 ? Number(res.maxSentences) : OFFLINE_MAX_SENTENCES)
        return { chunkSize: cs, maxSentences: ms }
      }
      const cs = Number(res) > 0 ? Number(res) : OFFLINE_CHUNK_SIZE
      return { chunkSize: cs, maxSentences: OFFLINE_MAX_SENTENCES }
    }
    const cs = Number(chunkConfigOrResolver) > 0 ? Number(chunkConfigOrResolver) : OFFLINE_CHUNK_SIZE
    return { chunkSize: cs, maxSentences: OFFLINE_MAX_SENTENCES }
  }
  const zip = new AdmZip(epubBuffer)
  const zIdx = buildZipEntryIndex(zip)

  const containerEntry = zIdx.find('META-INF/container.xml')
  if (!containerEntry) throw new Error('META-INF/container.xml não encontrado no EPUB')
  const containerXml = containerEntry.getData().toString('utf8')
  const $cont = cheerio.load(containerXml, { xmlMode: true })
  const opfPathRaw = $cont('rootfile').first().attr('full-path') || ''
  if (!opfPathRaw) throw new Error('rootfile full-path não encontrado em container.xml')

  const opfEntry = zIdx.find(opfPathRaw)
  if (!opfEntry) throw new Error(`OPF não encontrado: ${opfPathRaw}`)
  const opfDir = path.posix.dirname(opfEntry.entryName.replace(/^\/+/, ''))
  const opfXml = opfEntry.getData().toString('utf8')
  const $opf = cheerio.load(opfXml, { xmlMode: true })

  const opfLangs = []
  $opf('metadata *').each((_, el) => {
    const local = String(el.name || '').split(':').pop().toLowerCase()
    if (local === 'language') {
      const txt = $opf(el).text().trim()
      if (txt) opfLangs.push(txt)
    }
  })
  const bookLangFromMeta = normalizeHyphenLangTag(opfLangs.find(v => normalizeHyphenLangTag(v)) || '')

  const manifest = new Map()
  $opf('manifest item').each((_, el) => {
    const id = $opf(el).attr('id')
    const href = $opf(el).attr('href')
    const mediaType = $opf(el).attr('media-type') || ''
    if (id && href) manifest.set(id, { href, mediaType })
  })

  const sections = []
  $opf('spine itemref').each((_, el) => {
    const idref = $opf(el).attr('idref')
    const item = idref ? manifest.get(idref) : null
    if (!item) return
    const linear = String($opf(el).attr('linear') || 'yes').toLowerCase()
    const cleanHref = item.href.split('#')[0]
    const resolved = opfDir && opfDir !== '.'
      ? path.posix.normalize(path.posix.join(opfDir, cleanHref))
      : path.posix.normalize(cleanHref)
    sections.push({
      ci: sections.length,
      href: resolved,
      linear,
      mediaType: item.mediaType,
    })
  })

  const chapters = []
  let totalChunks = 0
  let langSample = ''

  for (const sec of sections) {
    if (sec.linear === 'no') continue
    const entry = zIdx.find(sec.href)
    if (!entry) continue
    let raw = ''
    try {
      raw = entry.getData().toString('utf8')
    } catch {
      continue
    }
    const txt = extractPlainTextFromXhtml(raw, sec.href)
    if (!txt) continue
    if (langSample.length < 1500) langSample += (langSample ? '\n' : '') + txt.slice(0, 800)
    const { chunkSize: chChunkSize, maxSentences: chMaxSentences } = resolveChunkConfig(sec.ci)
    const chunks = splitTextChunks(txt, chChunkSize, chMaxSentences)
    if (!chunks.length) continue
    chapters.push({ ci: sec.ci, bookNum: chapters.length + 1, chunks, chunkSize: chChunkSize, maxSentences: chMaxSentences })
    totalChunks += chunks.length
  }

  const detectedLang = bookLangFromMeta || guessTextHyphenLang(langSample)
  return { bookLang: detectedLang, chapters, totalChunks, totalSections: sections.length }
}

// =========================================================
// Gemini: descoberta dinâmica futuro-prova + estado isolado por usuário
// =========================================================
function normalizeGemModelName(raw) {
  return String(raw || '').replace(/^models\//, '').trim()
}

function parseGemModelVer(name) {
  const low = String(name || '').toLowerCase()
  const m = low.match(/(?:gemini|helium)[-_](\d+)(?:\.(\d+))?/i)
  if (m) return parseFloat(`${m[1]}.${m[2] || 0}`)
  if (GEM_HELIUM_RE.test(low)) return 4.1
  if (GEM_HYDROGEN_RE.test(low)) return 4.0
  if (GEM_G4_PAID_RE.test(low)) return 4.0
  // Futuros codinomes Gemini sem número explícito (ex.: gemini-lithium, gemini-apex)
  if (
    /^gemini-[a-z][a-z0-9-]*/i.test(low)
    && !GEM_LEGACY_VER_RE.test(low)
    && !GEM_LEGACY_PRO_RE.test(low)
    && !GEM_MODELS_EXCLUDE_RE.test(low)
    && !/^gemini-(?:exp|experimental)(?:[-.]|$)/i.test(low)
  ) {
    return 4.0
  }
  return 0
}

function isRetiredGemModel(name) {
  const n = normalizeGemModelName(name)
  if (!n) return true
  if (GEM_LEGACY_VER_RE.test(n) || GEM_LEGACY_PRO_RE.test(n)) return true
  if (GEM_MODELS_EXCLUDE_RE.test(n)) return true
  return false
}

function isOfflinePrecisionGemModel(name, gemState) {
  const n = normalizeGemModelName(name)
  const low = n.toLowerCase()
  if (!n || isRetiredGemModel(n) || gemState.invalidModels.has(n) || gemState.zeroQuotaModels.has(n)) return false
  if (!low.includes('gemini')) return false
  if (GEM_LITE_MODEL_RE.test(low)) return false
  const ver = parseGemModelVer(low)
  if (ver < 3.0) return false
  return true
}

function offlinePrecisionGemTier(name) {
  const low = String(name || '').toLowerCase()
  if (GEM_PRO_MODEL_RE.test(low) || GEM_G4_PAID_RE.test(low)) return 0
  if (GEM_HELIUM_RE.test(low) || GEM_HYDROGEN_RE.test(low) || (parseGemModelVer(low) >= 4.0 && !low.includes('flash'))) return 1
  if (low.includes('flash')) return 2
  return 3
}

function sortOfflinePrecisionGemModels(list) {
  return [...list].sort((a, b) => {
    const al = a.toLowerCase(), bl = b.toLowerCase()
    const aTier = offlinePrecisionGemTier(al), bTier = offlinePrecisionGemTier(bl)
    if (aTier !== bTier) return aTier - bTier
    const aVer = parseGemModelVer(al), bVer = parseGemModelVer(bl)
    if (aVer !== bVer) return bVer - aVer
    const aPre = /(?:preview|exp|beta)/i.test(al) ? 1 : 0
    const bPre = /(?:preview|exp|beta)/i.test(bl) ? 1 : 0
    if (aPre !== bPre) return aPre - bPre
    const aLatest = al.includes('latest') ? 0 : 1
    const bLatest = bl.includes('latest') ? 0 : 1
    if (aLatest !== bLatest) return aLatest - bLatest
    return al.localeCompare(bl)
  })
}

function mergeOfflinePrecisionGemModels(list, gemState) {
  const out = []
  const seen = new Set()
  const validInput = Array.isArray(list)
    ? list.map(normalizeGemModelName).filter(m => m && isOfflinePrecisionGemModel(m, gemState))
    : []
  const base = validInput.length ? validInput : [...GEM_OFFLINE_PRECISION_FALLBACK]
  for (const m of sortOfflinePrecisionGemModels([...new Set(base)])) {
    const name = normalizeGemModelName(m)
    if (!name || seen.has(name) || !isOfflinePrecisionGemModel(name, gemState)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

async function discoverOfflinePrecisionModels(apiKey, gemState) {
  try {
    const rawModels = []
    let pageToken = ''
    for (let page = 0; page < 5; page++) {
      const qs = new URLSearchParams({ pageSize: '1000' })
      if (pageToken) qs.set('pageToken', pageToken)
      const res = await timedFetch(`https://generativelanguage.googleapis.com/v1beta/models?${qs.toString()}`, {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
      }, 15_000)
      if (res.status === 401 || res.status === 403 || res.status === 400) {
        return { authError: true, models: [], allGenModels: [] }
      }
      if (!res.ok) {
        log(`Aviso: /v1beta/models retornou HTTP ${res.status}; usando fallback de alta precisão.`)
        break
      }
      const data = await res.json()
      if (Array.isArray(data?.models)) rawModels.push(...data.models)
      pageToken = String(data?.nextPageToken || '').trim()
      if (!pageToken) break
    }
    if (rawModels.length) {
      const allGen = [...new Set(
        rawModels
          .filter(m => Array.isArray(m?.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
          .map(m => normalizeGemModelName(m?.name))
          .filter(Boolean)
      )]
      const precision = mergeOfflinePrecisionGemModels(allGen, gemState)
      if (precision.length) return { authError: false, models: precision, allGenCount: allGen.length, allGenModels: allGen }
      return { authError: false, models: mergeOfflinePrecisionGemModels([], gemState), allGenCount: allGen.length, allGenModels: allGen }
    }
  } catch (err) {
    log(`Aviso: falha ao listar modelos Gemini (${err?.message || err}); usando fallback de alta precisão.`)
  }
  return { authError: false, models: mergeOfflinePrecisionGemModels([], gemState), allGenCount: 0, allGenModels: [] }
}

// =========================================================
// Monitoramento de catálogo Gemini (snapshot no Supabase + GitHub Issue)
// =========================================================
async function downloadStorageJson(objectPath) {
  const buf = await downloadStorageBuffer(objectPath, { allowNotFound: true })
  if (!buf || !buf.length) return null
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch {
    return null
  }
}

async function uploadStorageJson(objectPath, obj) {
  const enc = encodeStoragePath(objectPath)
  const res = await timedFetch(`${SUPABASE_URL}/storage/v1/object/${STORAGE_BUCKET}/${enc}`, {
    method: 'POST',
    headers: sbHeaders({
      // Mesmo Content-Type já validado no bucket 'library' (evita bloqueio por allowed_mime_types)
      'Content-Type': 'application/octet-stream',
      'x-upsert': 'true',
    }),
    body: Buffer.from(JSON.stringify(obj, null, 2), 'utf8'),
  }, 30_000)
  if (!res.ok) {
    throw new Error(`Falha upload snapshot ${objectPath}: ${await sbParseError(res)}`)
  }
  return true
}

function ghHeaders(extra = {}) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'books-gemini-cloud-worker',
    ...extra,
  }
}

async function notifyModelCatalogChangeIssue({ addedAll, removedAll, addedOffline, removedOffline, curOffline, curGeminiText }) {
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY) {
    log('[Modelos] GITHUB_TOKEN ou GITHUB_REPOSITORY ausente; alerta via Issue ignorado.')
    return
  }
  const repoOwner = GITHUB_REPOSITORY.split('/')[0] || ''
  const nowIso = new Date().toISOString()
  const runUrl = GITHUB_RUN_ID ? `https://github.com/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : ''
  const titlePrefix = '[Gemini Modelos]'
  const summaryCounts = `+${addedAll.length} / -${removedAll.length}`
  const issueTitle = `${titlePrefix} Catálogo atualizado (${summaryCounts})`
  const fmtList = arr => (arr.length ? arr.map(m => `- \`${m}\``).join('\n') : '_Nenhum_')
  const offlineSet = new Set(curOffline)
  const addedLines = addedAll.length
    ? addedAll.map(m => `- \`${m}\`${offlineSet.has(m) ? ' *(elegível pool offline)*' : ' *(online/lite)*'}`).join('\n')
    : '_Nenhum_'
  const removedLines = removedAll.length
    ? removedAll.map(m => `- \`${m}\`${removedOffline.includes(m) ? ' *(estava no pool offline)*' : ''}`).join('\n')
    : '_Nenhum_'

  const body = [
    ...(repoOwner ? [`cc @${repoOwner}`, ''] : []),
    `### Mudança detectada na API \`/v1beta/models\``,
    `- **Data (UTC):** ${nowIso}`,
    ...(runUrl ? [`- **Execução:** ${runUrl}`] : []),
    '',
    `#### Modelos adicionados (${addedAll.length})`,
    addedLines,
    '',
    `#### Modelos removidos (${removedAll.length})`,
    removedLines,
    '',
    `#### Pool offline atual (${curOffline.length}, por prioridade)`,
    fmtList(curOffline),
    '',
    `#### Todos os modelos Gemini de texto elegíveis (${curGeminiText.length})`,
    fmtList(curGeminiText),
  ].join('\n')

  try {
    const listRes = await timedFetch(
      `https://api.github.com/repos/${GITHUB_REPOSITORY}/issues?state=open&per_page=30`,
      { method: 'GET', headers: ghHeaders() },
      15_000
    )
    let existing = null
    if (listRes.ok) {
      const issues = await listRes.json().catch(() => [])
      if (Array.isArray(issues)) {
        existing = issues.find(it => !it.pull_request && String(it.title || '').startsWith(titlePrefix)) || null
      }
    }
    if (existing?.number) {
      // Comenta mencionando @owner para disparar notificação por e-mail do GitHub + atualiza título/corpo
      const cRes = await timedFetch(
        `https://api.github.com/repos/${GITHUB_REPOSITORY}/issues/${existing.number}/comments`,
        {
          method: 'POST',
          headers: ghHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ body }),
        },
        15_000
      )
      await timedFetch(
        `https://api.github.com/repos/${GITHUB_REPOSITORY}/issues/${existing.number}`,
        {
          method: 'PATCH',
          headers: ghHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ title: issueTitle, body }),
        },
        15_000
      ).catch(() => {})
      if (cRes.ok) log(`[Modelos] GitHub Issue #${existing.number} atualizada com diff (${summaryCounts}).`)
      else log(`[Modelos] Aviso: falha ao comentar Issue #${existing.number} (HTTP ${cRes.status}).`)
    } else {
      const createPayload = {
        title: issueTitle,
        body,
        ...(repoOwner ? { assignees: [repoOwner] } : {}),
      }
      const createRes = await timedFetch(
        `https://api.github.com/repos/${GITHUB_REPOSITORY}/issues`,
        {
          method: 'POST',
          headers: ghHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(createPayload),
        },
        15_000
      )
      if (createRes.ok) {
        const created = await createRes.json().catch(() => null)
        log(`[Modelos] GitHub Issue #${created?.number || '?'} aberta com diff (${summaryCounts}).`)
      } else {
        log(`[Modelos] Aviso: falha ao criar GitHub Issue (HTTP ${createRes.status}).`)
      }
    }
  } catch (err) {
    log(`[Modelos] Aviso: erro ao notificar mudança de modelos via GitHub Issue (${err?.message || err}).`)
  }
}

async function checkAndReportModelCatalogChanges(apiKey, existingDisc = null) {
  if (!apiKey) return
  try {
    const tempState = createUserGemState()
    const disc = existingDisc?.allGenModels?.length
      ? existingDisc
      : await discoverOfflinePrecisionModels(apiKey, tempState)
    if (disc.authError || !Array.isArray(disc.allGenModels) || !disc.allGenModels.length) return

    const curGeminiText = [...new Set(
      disc.allGenModels
        .map(normalizeGemModelName)
        .filter(m => m && m.toLowerCase().includes('gemini') && !isRetiredGemModel(m))
    )].sort()
    const curOffline = mergeOfflinePrecisionGemModels(disc.allGenModels, tempState)

    const prevSnap = await downloadStorageJson(MODEL_SNAPSHOT_STORAGE_PATH)
    const nextSnap = {
      version: 1,
      updatedAt: new Date().toISOString(),
      eligibleOffline: curOffline,
      allGeminiText: curGeminiText,
    }

    if (!prevSnap || !Array.isArray(prevSnap.allGeminiText)) {
      await uploadStorageJson(MODEL_SNAPSHOT_STORAGE_PATH, nextSnap)
      log(`[Modelos] Snapshot inicial salvo (${curOffline.length} offline / ${curGeminiText.length} Gemini texto).`)
      return
    }

    const prevAllSet = new Set(prevSnap.allGeminiText.map(normalizeGemModelName).filter(Boolean))
    const curAllSet = new Set(curGeminiText)
    const prevOffSet = new Set((Array.isArray(prevSnap.eligibleOffline) ? prevSnap.eligibleOffline : []).map(normalizeGemModelName).filter(Boolean))
    const curOffSet = new Set(curOffline)

    const addedAll = curGeminiText.filter(m => !prevAllSet.has(m))
    const removedAll = [...prevAllSet].filter(m => !curAllSet.has(m)).sort()
    const addedOffline = curOffline.filter(m => !prevOffSet.has(m))
    const removedOffline = [...prevOffSet].filter(m => !curOffSet.has(m)).sort()

    if (!addedAll.length && !removedAll.length && !addedOffline.length && !removedOffline.length) {
      return
    }

    log(`[Modelos] Mudança detectada! Adicionados: [${addedAll.join(', ') || 'nenhum'}] | Removidos: [${removedAll.join(', ') || 'nenhum'}]`)
    await uploadStorageJson(MODEL_SNAPSHOT_STORAGE_PATH, nextSnap)
    await notifyModelCatalogChangeIssue({
      addedAll,
      removedAll,
      addedOffline,
      removedOffline,
      curOffline,
      curGeminiText,
    })
  } catch (err) {
    log(`[Modelos] Aviso: falha ao verificar mudanças no catálogo (${err?.message || err}).`)
  }
}

async function triggerWorkflowContinuation(targetLang, reason = 'time_limit') {
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY) {
    log(`  [Hand-off] GITHUB_TOKEN/GITHUB_REPOSITORY indisponível; próxima janela cron retomará (${reason}).`)
    return false
  }
  if (CHAIN_COUNT >= MAX_CHAIN_RUNS) {
    log(`  [Hand-off] Limite de ${MAX_CHAIN_RUNS} continuações encadeadas atingido; aguardando próximo cron.`)
    return false
  }
  if (reason !== 'time_limit') {
    await sleep(20_000)
  }
  const nextChain = CHAIN_COUNT + 1
  try {
    const res = await timedFetch(
      `https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/workflows/offline-translate.yml/dispatches`,
      {
        method: 'POST',
        headers: ghHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          ref: GITHUB_REF_NAME,
          inputs: {
            target_lang: String(targetLang || TARGET_LANG || 'pt-BR'),
            chain_count: String(nextChain),
          },
        }),
      },
      15_000
    )
    if (res.status === 204 || res.ok) {
      log(`  🔁 Continuação automática disparada (run encadeada ${nextChain}/${MAX_CHAIN_RUNS}, motivo=${reason}).`)
      return true
    }
    const errTxt = await res.text().catch(() => '')
    log(`  Aviso: falha ao disparar continuação automática (HTTP ${res.status}: ${errTxt.slice(0, 120)}).`)
    return false
  } catch (err) {
    log(`  Aviso: erro ao disparar continuação automática (${err?.message || err}).`)
    return false
  }
}

function defaultGemThinkingMode(model) {
  const n = normalizeGemModelName(model).toLowerCase()
  if (!n) return 'none'
  // Pro/Ultra começam em LOW; demais modelos modernos começam em MINIMAL (evita AbortError e reduz latência;
  // se algum modelo rejeitar MINIMAL com HTTP 400, nextFallbackThinkingMode cai automaticamente para LOW -> NONE)
  if (GEM_PRO_MODEL_RE.test(n) || GEM_G4_PAID_RE.test(n)) return 'low'
  const ver = parseGemModelVer(n)
  if (ver >= 3.0) return 'minimal'
  return 'none'
}

function getGemThinkingMode(model, gemState) {
  const n = normalizeGemModelName(model)
  if (!n || gemState.noThinkingModels.has(n)) return 'none'
  return gemState.thinkingModes.get(n) || defaultGemThinkingMode(n)
}

function saveGemThinkingMode(model, mode, gemState) {
  const n = normalizeGemModelName(model)
  if (!n || !['minimal', 'low', 'none'].includes(mode)) return
  if (mode === 'none') gemState.noThinkingModels.add(n)
  gemState.thinkingModes.set(n, mode)
}

function applyGemThinkingConfig(cfg, mode) {
  if (mode === 'minimal') cfg.thinkingConfig = { thinkingLevel: 'MINIMAL' }
  else if (mode === 'low') cfg.thinkingConfig = { thinkingLevel: 'LOW' }
}

function nextFallbackThinkingMode(curMode, errTxt = '') {
  const msg = String(errTxt || '')
  if (!/thinking|budget|level|minimal/i.test(msg)) return null
  if (curMode === 'minimal') return 'low'
  if (curMode === 'low') return 'none'
  return null
}

function extractGemTextParts(parts) {
  if (!Array.isArray(parts)) return ''
  return parts.filter(p => p && !p.thought && typeof p.text === 'string').map(p => p.text).join('')
}

function availableOfflinePrecisionModels(gemState) {
  const now = Date.now()
  const eligible = (gemState.modelPool || []).filter(m =>
    !gemState.invalidModels.has(m)
    && !gemState.zeroQuotaModels.has(m)
    && !gemState.dailyQuotaModels.has(m)
    && (gemState.cooldown.get(m) || 0) <= now
  )
  // Rebaixamento dinâmico por saúde na run (genérico, sem hardcode de nomes):
  // modelos saudáveis ficam na frente na ordem do pool; modelos com AbortError, 503 lento/consecutivo ou alinhamento ruim vão para o fim da fila.
  const pen = gemState.healthPenalty
  if (!pen || !pen.size) return eligible
  return eligible.sort((a, b) => (pen.get(a) || 0) - (pen.get(b) || 0))
}

function addGemHealthPenalty(model, gemState, delta = 1) {
  if (!model || !gemState?.healthPenalty) return 0
  const next = Math.min(20, (gemState.healthPenalty.get(model) || 0) + delta)
  gemState.healthPenalty.set(model, next)
  return next
}

function markGemModelCooldown(model, gemState, baseMs = 25_000) {
  const fails = (gemState.failCount.get(model) || 0) + 1
  gemState.failCount.set(model, fails)
  const steps = [baseMs, Math.round(baseMs * 1.8), Math.round(baseMs * 3), 120_000]
  const backoffMs = Math.min(150_000, steps[Math.min(steps.length - 1, Math.max(0, fails - 1))])
  gemState.cooldown.set(model, Date.now() + backoffMs)
  return backoffMs
}

function markGemModelAbortCooldown(model, gemState) {
  const aborts = (gemState.abortCount?.get(model) || 0) + 1
  gemState.abortCount?.set(model, aborts)
  // Backoff exponencial em AbortError: 2 min -> 5 min -> 10 min
  const steps = [120_000, 300_000, 600_000]
  const backoffMs = steps[Math.min(steps.length - 1, Math.max(0, aborts - 1))]
  gemState.cooldown.set(model, Date.now() + backoffMs)
  addGemHealthPenalty(model, gemState, 3)
  return { backoffMs, aborts }
}

function markGemModel503Health(model, gemState, elapsedMs = 0) {
  const consec = (gemState.consecutive503?.get(model) || 0) + 1
  gemState.consecutive503?.set(model, consec)
  let demoted = false
  if (elapsedMs >= 30_000) {
    addGemHealthPenalty(model, gemState, 2)
    demoted = true
  } else if (consec >= 2) {
    addGemHealthPenalty(model, gemState, 1)
    demoted = true
  }
  return { consec, demoted }
}

function markGemModelPoorAlign(model, gemState) {
  gemState.cooldown.set(model, Date.now() + 90_000)
  addGemHealthPenalty(model, gemState, 2)
}

function markGemModelHealthy(model, gemState) {
  if (!model) return
  gemState.failCount.delete(model)
  gemState.consecutive503?.delete(model)
  gemState.rpdStrikes?.delete(model)
  gemState.succeededModels?.add(model)
  const curPen = gemState.healthPenalty?.get(model) || 0
  if (curPen > 1) gemState.healthPenalty.set(model, curPen - 1)
  else if (curPen === 1) gemState.healthPenalty.delete(model)
}

function evaluateParsedAlignmentRate(origSentences, parsed) {
  if (!Array.isArray(origSentences) || !origSentences.length || !Array.isArray(parsed?.s)) {
    return { alOk: 0, alTotal: 0, rate: 1 }
  }
  let alOk = 0
  let alTotal = 0
  for (let i = 0; i < origSentences.length; i++) {
    const item = parsed.s[i]
    const tr = typeof item === 'string'
      ? item.trim()
      : (item && typeof item.t === 'string' ? item.t.trim() : '')
    const cleanOrig = stripSceneBreakPrefix(origSentences[i])
    const cleanTr = sanitizeTradDelims(stripSceneBreakPrefix(tr))
    const origNorm = normTradKey(cleanOrig)
    if (!origNorm || !cleanTr || isSceneBreakText(cleanOrig) || isSuspiciousTradLeak(cleanOrig, cleanTr)) continue
    alTotal++
    const rawAl = typeof parsed.a?.[i] === 'string' ? parsed.a[i] : ''
    const toks = alignSentence(cleanOrig, cleanTr, rawAl)
    if (isUsableAlign(toks)) alOk++
  }
  return { alOk, alTotal, rate: alTotal > 0 ? (alOk / alTotal) : 1 }
}

function parseRetryDelayMs(errJson, errMsg = '') {
  const details = Array.isArray(errJson?.error?.details) ? errJson.error.details : []
  for (const d of details) {
    const raw = typeof d?.retryDelay === 'string' ? d.retryDelay : ''
    const m = raw.match(/(\d+(?:\.\d+)?)s/i)
    if (m) return Math.ceil(parseFloat(m[1]) * 1000)
  }
  const m2 = String(errMsg || '').match(/retry in\s+(\d+(?:\.\d+)?)s/i)
  if (m2) return Math.ceil(parseFloat(m2[1]) * 1000)
  return 0
}

function summarizeGemError(errJson, fallbackMsg = '') {
  const rawMsg = String(errJson?.error?.message || errJson?.error?.status || fallbackMsg || '').replace(/\s+/g, ' ').trim()
  const details = Array.isArray(errJson?.error?.details) ? errJson.error.details : []
  const quotaTags = []
  for (const d of details) {
    if (Array.isArray(d?.violations)) {
      for (const v of d.violations) {
        const parts = [
          v?.quotaId ? String(v.quotaId) : '',
          v?.quotaMetric ? String(v.quotaMetric).replace(/^generativelanguage\.googleapis\.com\//, '') : '',
          v?.quotaValue != null ? `limit=${v.quotaValue}` : '',
        ].filter(Boolean)
        if (parts.length) quotaTags.push(parts.join(' '))
      }
    }
    if (typeof d?.retryDelay === 'string' && d.retryDelay) {
      quotaTags.push(`retry=${d.retryDelay}`)
    }
  }
  const cleanMsg = rawMsg
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted]')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const combined = quotaTags.length ? `${quotaTags.slice(0, 2).join('; ')} | ${cleanMsg}` : cleanMsg
  return combined.slice(0, 180) || 'sem detalhes'
}

// Classifica HTTP 429 em: 'zero_quota' (cota permanentemente 0), 'rpd' (cota diária), 'rpd_soft' (1º PerDay com retryDelay curto), ou 'rpm' (limite temporário RPM/TPM)
function classifyGemini429(errJson, errMsg = '', hasSucceededBefore = false, prevRpdStrikes = 0) {
  const details = Array.isArray(errJson?.error?.details) ? errJson.error.details : []
  const violations = []
  for (const d of details) {
    if (Array.isArray(d?.violations)) violations.push(...d.violations)
  }
  const violationText = violations
    .map(v => `${v?.quotaId || ''} ${v?.quotaMetric || ''} ${v?.description || ''}`)
    .join(' ')
  const fullText = `${errMsg || ''} ${violationText}`

  // 1) Verifica zero-quota estrito (somente se o modelo nunca funcionou nesta execução!)
  if (!hasSucceededBefore) {
    const hasExplicitZeroViolation = violations.length > 0 && violations.every(v => {
      if (v?.quotaValue === undefined || v?.quotaValue === null || v?.quotaValue === '') return false
      return Number(v.quotaValue) === 0
    })
    const hasStrictZeroText = /(?:\blimit:\s*0(?:\b|[^\d])|\bquota(?:[_ ]?value)?\s*[:=]\s*0(?:\b|[^\d])|\b0\s+requests?\s+per\s+(?:day|minute)\b)/i.test(fullText)
    if (hasExplicitZeroViolation || hasStrictZeroText) {
      return 'zero_quota'
    }
  }

  const isPerMinute = /(?:per[_ ]?minute|PerMinute|\brpm\b|\btpm\b|tokens[_ ]?per[_ ]?minute|input[_ ]?token[_ ]?count|output[_ ]?token[_ ]?count)/i.test(fullText)
  const isPerDay = /(?:requests[_ ]?per[_ ]?day|PerDay|per[_ ]?day|\bdaily\b|\brpd\b)/i.test(fullText)
    || (violations.length > 0 && violations.every(v => /(?:PerDay|per[_ ]?day|daily|\brpd\b)/i.test(`${v?.quotaId || ''} ${v?.quotaMetric || ''}`)))

  // 2) retryDelay curto (<= 180s): perdoa apenas a 1ª ocorrência de PerDay (rpd_soft);
  // se já houve strike anterior (prevRpdStrikes >= 1), confirma como 'rpd' para evitar loop de 45 min.
  const retryMs = parseRetryDelayMs(errJson, errMsg)
  if (retryMs > 0 && retryMs <= 180_000) {
    if (isPerDay && !isPerMinute) {
      return prevRpdStrikes >= 1 ? 'rpd' : 'rpd_soft'
    }
    return 'rpm'
  }

  // 3) Verifica cota diária real (RPD) vs limite por minuto (RPM/TPM)
  if (isPerDay && !isPerMinute) return 'rpd'
  return 'rpm'
}

function nextGeminiQuotaResetTs(nowMs = Date.now()) {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    })
    const partsOf = ms => {
      const out = {}
      for (const p of dtf.formatToParts(new Date(ms))) {
        if (p.type !== 'literal') out[p.type] = Number(p.value)
      }
      return out
    }
    const cur = partsOf(nowMs)
    const targetDayUtc = Date.UTC(cur.year, cur.month - 1, cur.day + 1, 0, 5, 0)
    let guess = targetDayUtc + 8 * 3600 * 1000
    for (let i = 0; i < 3; i++) {
      const p = partsOf(guess)
      const hr = p.hour === 24 ? 0 : p.hour
      const asUtc = Date.UTC(p.year, p.month - 1, p.day, hr, p.minute, p.second)
      const diff = targetDayUtc - asUtc
      if (!diff) break
      guess += diff
    }
    if (guess <= nowMs + 60_000) return nowMs + 24 * 3600 * 1000
    return guess
  } catch {
    return nowMs + 24 * 3600 * 1000
  }
}

function escapeJsonControlCharsInStrings(str) {
  const s = String(str || '')
  let out = ''
  let inStr = false
  let escaped = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (escaped) {
        out += ch
        escaped = false
      } else if (ch === '\\') {
        out += ch
        escaped = true
      } else if (ch === '"') {
        out += ch
        inStr = false
      } else {
        const code = s.charCodeAt(i)
        if (code < 0x20) {
          if (code === 0x0a) out += '\\n'
          else if (code === 0x0d) out += '\\r'
          else if (code === 0x09) out += '\\t'
          else if (code === 0x08) out += '\\b'
          else if (code === 0x0c) out += '\\f'
          else out += '\\u' + code.toString(16).padStart(4, '0')
        } else {
          out += ch
        }
      }
    } else {
      if (ch === '"') inStr = true
      out += ch
    }
  }
  return out
}

function mergeSplitChunkParsed(leftParsed, leftLen, rightParsed, rightLen) {
  const padArr = (arr, len) => {
    const src = Array.isArray(arr) ? arr : []
    const out = []
    for (let i = 0; i < len; i++) out.push(src[i] ?? '')
    return out
  }
  const merged = {
    s: [...padArr(leftParsed?.s, leftLen), ...padArr(rightParsed?.s, rightLen)],
    a: [...padArr(leftParsed?.a, leftLen), ...padArr(rightParsed?.a, rightLen)],
  }
  if ((leftParsed?.w && typeof leftParsed.w === 'object') || (rightParsed?.w && typeof rightParsed.w === 'object')) {
    merged.w = { ...(leftParsed?.w || {}), ...(rightParsed?.w || {}) }
  }
  if ((leftParsed?.p && typeof leftParsed.p === 'object') || (rightParsed?.p && typeof rightParsed.p === 'object')) {
    merged.p = { ...(leftParsed?.p || {}), ...(rightParsed?.p || {}) }
  }
  return merged
}

async function gemTranslateChunk(sentences, targetLangCode, apiKey, gemState, splitDepth = 0) {
  if (!Array.isArray(sentences) || !sentences.length) return null
  if (timeLeftMs() < OFFLINE_FETCH_TIMEOUT_MS + 60_000) return { timeLimit: true }
  const langLabel = TRAD_LANG_LABELS[targetLangCode] || 'português do Brasil'
  const numbered = sentences.map((s, i) => `${i}: ${s}`).join('\n')
  const prompt = `Traduza para ${langLabel} as frases abaixo. Retorne APENAS JSON estrito com exatamente 2 campos:
{"s":["Ela apagou a luz antes de dormir."],"a":["She=Ela|turned=apagou|the=a|light=luz|off=apagou|before=antes de|bed=dormir"]}
Regras obrigatórias:
1. Em "s": exatamente ${sentences.length} strings, na mesma ordem exata das frases numeradas. Traduza com naturalidade, levando em conta o contexto das frases vizinhas.
2. Em "a": exatamente ${sentences.length} strings, uma por frase, com TODAS as palavras da frase original, na ordem original, no formato palavra=trecho, separadas por "|". "palavra" é uma única palavra copiada da frase original. "trecho" é copiado letra por letra da tradução dessa frase em "s" e é o que corresponde àquela palavra ali (pode ter várias palavras).
3. Quando várias palavras formam uma unidade (phrasal verb, mesmo separado, ou expressão idiomática), repita o MESMO trecho em cada uma delas.
4. Palavra sem correspondente na tradução: deixe o trecho vazio (ex.: do=).

Frases:
${numbered}`
  const models = availableOfflinePrecisionModels(gemState)
  if (!models.length) return { quotaExhausted: true }

  let sawQuota = false
  let sawDailyQuota = false
  let sawNetworkErr = false
  let sawParseOrTrunc = false
  let hitTimeLimit = false
  let bestPoorAlignFallback = null
  let poorAlignRetries = 0
  const parseFailedModels = new Set()

  for (let mi = 0; mi < models.length; mi++) {
    const model = models[mi]
    if (timeLeftMs() < OFFLINE_FETCH_TIMEOUT_MS + 60_000) {
      hitTimeLimit = true
      break
    }
    const t0 = Date.now()
    const runChunkReq = async tMode => {
      const cfg = { responseMimeType: 'application/json', maxOutputTokens: OFFLINE_MAX_OUTPUT_TOKENS }
      applyGemThinkingConfig(cfg, tMode)
      return timedFetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: cfg }),
      }, OFFLINE_FETCH_TIMEOUT_MS)
    }

    try {
      let tMode = getGemThinkingMode(model, gemState)
      let res = await runChunkReq(tMode)
      for (let tries = 0; tries < 2 && res.status === 400; tries++) {
        let errTxt = ''
        try {
          const ej = await res.clone().json()
          errTxt = String(ej?.error?.message || ej?.error?.status || '')
        } catch {}
        const nextMode = nextFallbackThinkingMode(tMode, errTxt)
        if (!nextMode) break
        tMode = nextMode
        saveGemThinkingMode(model, tMode, gemState)
        res = await runChunkReq(tMode)
      }
      if (res.ok) saveGemThinkingMode(model, tMode, gemState)

      if (res.status === 429 || res.status === 503) {
        const dt = Date.now() - t0
        sawQuota = true
        let ej = null
        let errMsg = ''
        try {
          ej = await res.json()
          errMsg = String(ej?.error?.message || ej?.error?.status || '')
        } catch {}
        const summary = summarizeGemError(ej, errMsg)
        if (res.status === 429) {
          const prevStrikes = gemState.rpdStrikes.get(model) || 0
          const kind = classifyGemini429(ej, errMsg, Boolean(gemState.succeededModels?.has(model)), prevStrikes)
          if (kind === 'zero_quota') {
            gemState.zeroQuotaModels.add(model)
            log(`  [Gemini] ${model} · zero-quota (HTTP 429, ${dt}ms) — descartado | ${summary}`)
            continue
          }
          if (kind === 'rpd_soft') {
            const strikes = prevStrikes + 1
            gemState.rpdStrikes.set(model, strikes)
            const retryMs = parseRetryDelayMs(ej, errMsg)
            const waitMs = Math.min(150_000, Math.max(retryMs + 1000, 15_000))
            gemState.cooldown.set(model, Date.now() + waitMs)
            log(`  [Gemini] ${model} · possível RPD com retryDelay curto (1/2, HTTP 429, ${dt}ms) — cooldown ${Math.ceil(waitMs / 1000)}s | ${summary}`)
            continue
          }
          if (kind === 'rpd') {
            const strikes = prevStrikes + 1
            gemState.rpdStrikes.set(model, strikes)
            if (strikes < 2) {
              const confirmWaitMs = Math.max(100, Number(process.env.GEM_RPD_CONFIRM_MS || 65_000))
              gemState.cooldown.set(model, Date.now() + confirmWaitMs)
              log(`  [Gemini] ${model} · possível RPD (1/2, HTTP 429, ${dt}ms) — cooldown ${Math.ceil(confirmWaitMs / 1000)}s para confirmação | ${summary}`)
              continue
            }
            sawDailyQuota = true
            gemState.dailyQuotaModels.add(model)
            log(`  [Gemini] ${model} · cota diária RPD confirmada (2/2, HTTP 429, ${dt}ms) | ${summary}`)
            continue
          }
          const retryMs = parseRetryDelayMs(ej, errMsg)
          const waitMs = retryMs > 0
            ? Math.min(150_000, retryMs + 1000)
            : markGemModelCooldown(model, gemState, 25_000)
          if (retryMs > 0) gemState.cooldown.set(model, Date.now() + waitMs)
          log(`  [Gemini] ${model} · cooldown RPM/TPM ${Math.ceil(waitMs / 1000)}s (HTTP 429, ${dt}ms) | ${summary}`)
          continue
        }
        const retryMs503 = parseRetryDelayMs(ej, errMsg)
        const waitMs = retryMs503 > 0
          ? Math.min(150_000, retryMs503 + 1000)
          : markGemModelCooldown(model, gemState, 25_000)
        if (retryMs503 > 0) gemState.cooldown.set(model, Date.now() + waitMs)
        const h503 = markGemModel503Health(model, gemState, dt)
        const demoteTag = h503.demoted ? ' · rebaixado na fila' : ''
        log(`  [Gemini] ${model} · indisponível HTTP 503 (${dt}ms) — cooldown ${Math.ceil(waitMs / 1000)}s${demoteTag} | ${summary}`)
        continue
      }

      if (res.status === 401 || res.status === 403) {
        const dt = Date.now() - t0
        if (res.status === 403) {
          let errMsg = ''
          try {
            const ej = await res.json()
            errMsg = String(ej?.error?.message || ej?.error?.status || '')
          } catch {}
          if (!/api[_ ]?key|invalid.*key|key.*invalid/i.test(errMsg)) {
            gemState.zeroQuotaModels.add(model)
            log(`  [Gemini] ${model} · sem permissão/cota (HTTP 403, ${dt}ms) — descartado`)
            continue
          }
        }
        log(`  [Gemini] ${model} · erro de autenticação na chave do usuário (HTTP ${res.status}, ${dt}ms)`)
        return { authError: true, status: res.status }
      }

      if (res.status === 404 || res.status === 410) {
        gemState.invalidModels.add(model)
        gemState.zeroQuotaModels.add(model)
        log(`  [Gemini] ${model} · HTTP ${res.status} — descartado`)
        continue
      }

      if (res.status === 400) {
        let msg400 = ''
        try {
          const ej = await res.json()
          msg400 = String(ej?.error?.message || ej?.error?.status || '')
        } catch {}
        if (/api[_ ]?key/i.test(msg400)) return { authError: true, status: 400 }
        if (/deprecated|no longer available|not found|unsupported model|is not supported/i.test(msg400)) {
          gemState.invalidModels.add(model)
          gemState.zeroQuotaModels.add(model)
          log(`  [Gemini] ${model} · descontinuado/inválido (HTTP 400: ${msg400.slice(0, 80)}) — descartado`)
          continue
        }
        log(`  [Gemini] ${model} · HTTP 400 (${msg400.slice(0, 80)})`)
        continue
      }

      if (!res.ok) {
        sawNetworkErr = true
        log(`  [Gemini] ${model} · HTTP ${res.status}`)
        continue
      }

      const data = await res.json()
      const cand0 = data?.candidates?.[0]
      const raw = extractGemTextParts(cand0?.content?.parts).trim()
      if (!raw) {
        const fin = cand0?.finishReason || data?.promptFeedback?.blockReason || 'empty'
        sawParseOrTrunc = true
        parseFailedModels.add(model)
        addGemHealthPenalty(model, gemState, 2)
        const waitMs = markGemModelCooldown(model, gemState, 60_000)
        log(`  [Gemini] ${model} · resposta vazia (HTTP 200, finishReason=${fin}) — cooldown ${Math.ceil(waitMs / 1000)}s e penalizado`)
        continue
      }
      const jsonStr = escapeJsonControlCharsInStrings(
        raw.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim().replace(/,\s*([}\]])/g, '$1')
      )
      const parsed = JSON.parse(jsonStr)
      if (!Array.isArray(parsed?.s) || !parsed.s.length) {
        const fin = cand0?.finishReason || 'unknown'
        sawParseOrTrunc = true
        parseFailedModels.add(model)
        addGemHealthPenalty(model, gemState, 2)
        const waitMs = markGemModelCooldown(model, gemState, 60_000)
        log(`  [Gemini] ${model} · JSON vazio (HTTP 200, finishReason=${fin}) — cooldown ${Math.ceil(waitMs / 1000)}s e penalizado`)
        continue
      }
      if (parsed.s.length !== sentences.length || (Array.isArray(parsed.a) && parsed.a.length !== sentences.length)) {
        const fin = cand0?.finishReason || 'unknown'
        sawParseOrTrunc = true
        parseFailedModels.add(model)
        addGemHealthPenalty(model, gemState, 2)
        const waitMs = markGemModelCooldown(model, gemState, 60_000)
        log(`  [Gemini] ${model} · divergência de contagem (s=${parsed.s.length}, a=${Array.isArray(parsed.a) ? parsed.a.length : 'n/a'}, esperado=${sentences.length}, finishReason=${fin}) — cooldown ${Math.ceil(waitMs / 1000)}s`)
        continue
      }
      const elapsedMs = Date.now() - t0
      const alEval = evaluateParsedAlignmentRate(sentences, parsed)
      if (alEval.alTotal >= 10 && alEval.rate < 0.30) {
        markGemModelPoorAlign(model, gemState)
        if (!bestPoorAlignFallback || alEval.rate > bestPoorAlignFallback.rate) {
          bestPoorAlignFallback = { parsed, model, ms: elapsedMs, alOk: alEval.alOk, alTotal: alEval.alTotal, rate: alEval.rate }
        }
        poorAlignRetries++
        const hasNextModel = mi + 1 < models.length
        if (poorAlignRetries <= 2 && hasNextModel && timeLeftMs() >= OFFLINE_FETCH_TIMEOUT_MS + 60_000) {
          log(`  [Gemini] ${model} · alinhamento colapsado (al=${alEval.alOk}/${alEval.alTotal} = ${Math.round(alEval.rate * 100)}%, ${elapsedMs}ms) — rebaixado e tentando próximo modelo (${poorAlignRetries}/2)...`)
          continue
        }
        log(`  [Gemini] ${model} · alinhamento colapsado (al=${alEval.alOk}/${alEval.alTotal} = ${Math.round(alEval.rate * 100)}%, ${elapsedMs}ms) — sem mais tentativas; usando melhor fallback.`)
        break
      }
      markGemModelHealthy(model, gemState)
      return { parsed, model, ms: elapsedMs }
    } catch (err) {
      sawNetworkErr = true
      if (err instanceof SyntaxError) {
        sawParseOrTrunc = true
        parseFailedModels.add(model)
        addGemHealthPenalty(model, gemState, 2)
        const waitMs = markGemModelCooldown(model, gemState, 60_000)
        log(`  [Gemini] ${model} · erro de parse (SyntaxError: ${String(err?.message || '').slice(0, 80)}) — cooldown ${Math.ceil(waitMs / 1000)}s e penalizado`)
      } else if (err?.name === 'AbortError') {
        const { backoffMs, aborts } = markGemModelAbortCooldown(model, gemState)
        log(`  [Gemini] ${model} · AbortError (#${aborts}) — backoff ${Math.round(backoffMs / 1000)}s e rebaixado na fila`)
      } else {
        gemState.cooldown.set(model, Date.now() + 15_000)
        log(`  [Gemini] ${model} · erro de rede/parse (${err?.name || 'Error'}: ${String(err?.message || '').slice(0, 80)})`)
      }
    }
  }

  if (bestPoorAlignFallback) {
    log(`  [Gemini] Mantendo melhor fallback em memória (${bestPoorAlignFallback.model} · al=${bestPoorAlignFallback.alOk}/${bestPoorAlignFallback.alTotal}).`)
    return {
      parsed: bestPoorAlignFallback.parsed,
      model: bestPoorAlignFallback.model,
      ms: bestPoorAlignFallback.ms,
    }
  }

  if (hitTimeLimit) return { timeLimit: true }

  // Fallback de divisão ao meio em caso de JSON truncado/erro de parse (útil com OFFLINE_CHUNK_SIZE = 4400)
  if (sawParseOrTrunc && sentences.length >= 2 && splitDepth < 2 && timeLeftMs() >= OFFLINE_FETCH_TIMEOUT_MS + 90_000) {
    if (!availableOfflinePrecisionModels(gemState).length && parseFailedModels.size) {
      for (const m of parseFailedModels) gemState.cooldown.delete(m)
    }
    const mid = Math.ceil(sentences.length / 2)
    const leftSents = sentences.slice(0, mid)
    const rightSents = sentences.slice(mid)
    log(`  ✂ Dividindo lote (${sentences.length} frases -> ${leftSents.length}+${rightSents.length}) após truncamento/erro de parse (nível ${splitDepth + 1}/2)...`)
    const r1 = await gemTranslateChunk(leftSents, targetLangCode, apiKey, gemState, splitDepth + 1)
    if (!r1?.parsed) return r1
    if (timeLeftMs() < OFFLINE_FETCH_TIMEOUT_MS + 60_000) return { timeLimit: true }
    const r2 = await gemTranslateChunk(rightSents, targetLangCode, apiKey, gemState, splitDepth + 1)
    if (!r2?.parsed) return r2
    return {
      parsed: mergeSplitChunkParsed(r1.parsed, leftSents.length, r2.parsed, rightSents.length),
      model: r1.model === r2.model ? r1.model : `${r1.model}+${r2.model}`,
      ms: (r1.ms || 0) + (r2.ms || 0),
    }
  }

  const remain = availableOfflinePrecisionModels(gemState)
  if (sawQuota && !remain.length) return { quotaExhausted: true, dailyQuota: sawDailyQuota }
  if (!remain.length) return { quotaExhausted: true, dailyQuota: sawDailyQuota }
  if (sawNetworkErr) return { networkError: true }
  return null
}

// ---- Alinhamento palavra → trecho da tradução ----
const AL_TOKEN_RE = /[\p{L}\p{N}\u00AD]+(?:['\u2019\u2018-][\p{L}\p{N}\u00AD]+)*/gu

function alTokens(text) {
  return [...String(text || '').matchAll(AL_TOKEN_RE)]
    .map(m => ({ s: m.index, e: m.index + m[0].length, norm: normTradKey(m[0]), r: null, ok: false }))
}

// (mesmas funções do index.html)
// al = "palavra=trecho|palavra=trecho|..."; devolve cada palavra com o intervalo [a,b] dela na tradução
function alignSentence(src, tr, al) {
  const toks = alTokens(src)
  const low = x => String(x).replace(/[\u2018\u2019]/g, "'").toLowerCase()
  const trLow = low(tr)
  const isWordChar = c => Boolean(c) && /[\p{L}\p{N}]/u.test(c)
  const isCjkChar = c => Boolean(c) && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(c)
  const used = []
  let i = 0
  for (const pair of String(al || '').split('|')) {
    const eq = pair.indexOf('=')
    if (eq < 1) continue
    const words = alTokens(pair.slice(0, eq)).map(t => t.norm)
    if (!words.length) continue
    let j = i
    while (j <= i + 4 && !words.every((w, k) => toks[j + k]?.norm === w)) j++
    if (j > i + 4) continue
    const tgt = low(pair.slice(eq + 1).trim())
    let range = null
    if (tgt) {
      const expected = toks[j].s / Math.max(1, src.length) * tr.length
      let best = null
      for (let at = trLow.indexOf(tgt); at !== -1; at = trLow.indexOf(tgt, at + 1)) {
        const end = at + tgt.length
        const prevCh = trLow[at - 1]
        const nextCh = trLow[end]
        const firstCh = tgt[0]
        const lastCh = tgt[tgt.length - 1]
        const leftBlocked = isWordChar(prevCh) && !isCjkChar(prevCh) && !isCjkChar(firstCh) && firstCh !== "'"
        const rightBlocked = isWordChar(nextCh) && !isCjkChar(nextCh) && !isCjkChar(lastCh) && lastCh !== "'"
        if (leftBlocked || rightBlocked) continue
        // prefere uma ocorrência ainda livre; repetir só quando duas palavras formam uma unidade
        const taken = used.some(u => at < u[1] && end > u[0])
        const score = Math.abs(at - expected) + (taken ? 100000 : 0)
        if (!best || score < best.score) best = { at, end, score }
      }
      if (best) {
        range = [best.at, best.end]
        used.push(range)
      }
    }
    for (let k = 0; k < words.length; k++) {
      toks[j + k].r = range
      toks[j + k].ok = Boolean(range) || !tgt
    }
    i = j + words.length
  }
  return toks
}

function isUsableAlign(toks) {
  return toks.length > 0 && toks.filter(t => t.ok).length >= toks.length * 0.8
}

const sameRange = (a, b) => Boolean(a && b && a[0] === b[0] && a[1] === b[1])

// Alimenta os dicionários "words" e "phrases" (usados fora da frase original) a partir do alinhamento
function harvestAlignment(rec, src, toks, tr, wordsOnly = false) {
  for (let k = 0; k < toks.length;) {
    let n = k + 1
    while (n < toks.length && sameRange(toks[n].r, toks[k].r)) n++
    const linkedElsewhere = toks.some((t, x) => (x < k || x >= n) && sameRange(t.r, toks[k].r))
    if (toks[k].ok && toks[k].r && !linkedElsewhere) {
      const val = tr.slice(toks[k].r[0], toks[k].r[1]).trim()
      const key = normTradKey(src.slice(toks[k].s, toks[n - 1].e))
      if (n - k === 1) {
        if (key && !rec.words[key] && isValidSingleWordTrad(val)) rec.words[key] = val
      } else if (!wordsOnly && n - k <= 4 && key && !rec.phrases[key] && isValidPhraseTrad(val, key)) {
        rec.phrases[key] = val
      }
    }
    k = n
  }
}

// =========================================================
// Merge de chunk no registro de capítulo
// =========================================================
function hasValidAlEntry(s) {
  return Boolean(s && !s.prov && typeof s.al === 'string' && s.al.includes('=') && s.al.trim().length >= 3)
}

function chapterHasValidAlignment(chap) {
  const sents = Array.isArray(chap?.sentences) ? chap.sentences.filter(s => s && !s.prov) : []
  if (!sents.length) return false
  let aligned = 0
  for (const s of sents) {
    if (hasValidAlEntry(s)) aligned++
  }
  return aligned > 0 && (sents.length < 10 || (aligned / sents.length) >= 0.15)
}

function chaptersHaveValidAlignment(chapters) {
  if (!Array.isArray(chapters) || !chapters.length) return false
  let total = 0
  let aligned = 0
  for (const ch of chapters) {
    const sents = Array.isArray(ch?.sentences) ? ch.sentences.filter(s => s && !s.prov) : []
    for (const s of sents) {
      total++
      if (hasValidAlEntry(s)) aligned++
    }
  }
  return aligned > 0 && (total < 10 || (aligned / total) >= 0.15)
}

// Promove registros schemaVer === 2 da v78-v83 que JÁ possuem alinhamento "a"/"al" para schemaVer === 3 sem retraduzir.
// Livros/capítulos pré-v78 sem "al" permanecem em schemaVer < 3 para receber o upgrade legítimo.
function inspectAndPromoteLegacyV2Alignment(meta, chaptersList) {
  const list = Array.isArray(chaptersList) ? chaptersList : []
  const bookHasAlign = chaptersHaveValidAlignment(list)
  let promotedChapters = 0
  let hasUnalignedSubstantialChapter = false
  for (const ch of list) {
    if (!ch || typeof ch !== 'object') continue
    const chVer = Number(ch.schemaVer || 1)
    const sents = Array.isArray(ch.sentences) ? ch.sentences.filter(s => s && !s.prov) : []
    const chAligned = chapterHasValidAlignment(ch)
    if (chVer === 2 && (chAligned || (bookHasAlign && sents.length < 5))) {
      ch.schemaVer = OFFLINE_TRAD_SCHEMA_VER
      promotedChapters++
    } else if (chVer < OFFLINE_TRAD_SCHEMA_VER && sents.length >= 5 && !chAligned) {
      hasUnalignedSubstantialChapter = true
    }
  }
  let promotedMeta = false
  if (meta && typeof meta === 'object' && Number(meta.schemaVer || 1) === 2) {
    if (bookHasAlign && !hasUnalignedSubstantialChapter) {
      meta.schemaVer = OFFLINE_TRAD_SCHEMA_VER
      promotedMeta = true
    }
  }
  return { bookHasAlign, promotedMeta, promotedChapters, hasUnalignedSubstantialChapter }
}

function mergeChunkIntoChapter(existing, bookId, lang, ci, chunkIdx, origSentences, parsed, { totalChunksInChapter, chunkSize, maxSentences, stats }) {
  const key = chapTradKey(bookId, lang, ci)
  const rec = existing || {
    key,
    bookId,
    lang,
    ci,
    schemaVer: OFFLINE_TRAD_SCHEMA_VER,
    complete: false,
    doneChunks: [],
    sentences: [],
    words: {},
    phrases: {},
    updatedAt: Date.now(),
  }

  let prevVer = Number(rec.schemaVer || 1)
  if (prevVer === 2 && chapterHasValidAlignment(rec)) {
    rec.schemaVer = OFFLINE_TRAD_SCHEMA_VER
    prevVer = OFFLINE_TRAD_SCHEMA_VER
  }
  const chunkSizeChanged = chunkSize > 0 && Number(rec.chunkSize || 0) > 0 && Number(rec.chunkSize) !== chunkSize
  const recMaxSents = Number(rec.maxSentences) > 0 ? Number(rec.maxSentences) : Infinity
  const effMaxSents = maxSentences === Infinity ? Infinity : (Number(maxSentences) > 0 ? Number(maxSentences) : Infinity)
  const hasSavedChunks = Array.isArray(rec.doneChunks) && rec.doneChunks.length > 0
  const maxSentsChanged = hasSavedChunks && maxSentences !== undefined && recMaxSents !== effMaxSents
  if (prevVer < OFFLINE_TRAD_SCHEMA_VER || chunkSizeChanged || maxSentsChanged) {
    const migratedWords = {}
    if (rec.words && typeof rec.words === 'object') {
      for (const [k, v] of Object.entries(rec.words)) {
        const nk = normTradKey(k)
        if (nk && isValidSingleWordTrad(v)) migratedWords[nk] = v.trim()
      }
    }
    rec.words = migratedWords
    const migratedPhrases = {}
    if (rec.phrases && typeof rec.phrases === 'object' && !Array.isArray(rec.phrases)) {
      for (const [k, v] of Object.entries(rec.phrases)) {
        const nk = normTradKey(k)
        const wc = nk ? nk.split(/\s+/).filter(Boolean).length : 0
        if (nk && wc >= 2 && wc <= 4 && isValidPhraseTrad(v, nk)) migratedPhrases[nk] = sanitizeTradDelims(v)
      }
    }
    rec.phrases = migratedPhrases
    rec.sentences = normalizeSentencesToArray(rec.sentences)
    rec.doneChunks = []
    rec.complete = false
    rec.schemaVer = OFFLINE_TRAD_SCHEMA_VER
    if (chunkSize > 0) rec.chunkSize = chunkSize
    if (Number.isFinite(effMaxSents) && effMaxSents > 0) rec.maxSentences = effMaxSents
    else delete rec.maxSentences
  } else {
    if (!Array.isArray(rec.doneChunks)) rec.doneChunks = []
    if (!rec.words || typeof rec.words !== 'object') rec.words = {}
    if (!rec.phrases || typeof rec.phrases !== 'object' || Array.isArray(rec.phrases)) rec.phrases = {}
    if (!Array.isArray(rec.sentences)) rec.sentences = normalizeSentencesToArray(rec.sentences)
  }

  const sentIdxByNorm = new Map()
  for (let j = 0; j < rec.sentences.length; j++) {
    const it = rec.sentences[j]
    if (it?.origNorm) sentIdxByNorm.set(it.origNorm, j)
  }

  if (parsed.w && typeof parsed.w === 'object' && !Array.isArray(parsed.w)) {
    for (const [k, v] of Object.entries(parsed.w)) {
      const nk = normTradKey(k)
      const nv = typeof v === 'string' ? v.trim() : ''
      if (!nk || !isValidSingleWordTrad(nv)) continue
      rec.words[nk] = nv
    }
  }

  const rawPhrases = (parsed.p && typeof parsed.p === 'object' && !Array.isArray(parsed.p))
    ? parsed.p
    : ((parsed.phrases && typeof parsed.phrases === 'object' && !Array.isArray(parsed.phrases)) ? parsed.phrases : null)
  if (rawPhrases) {
    const chunkSearch = ` ${normForChunkContains(origSentences.join(' '))} `
    let addedP = 0
    for (const [k, v] of Object.entries(rawPhrases)) {
      if (addedP >= 30) break
      const nk = normTradKey(k)
      const wc = nk ? nk.split(/\s+/).filter(Boolean).length : 0
      const nv = typeof v === 'string' ? sanitizeTradDelims(v) : ''
      if (!nk || wc < 2 || wc > 4 || !isValidPhraseTrad(nv, nk)) continue
      const kSearch = normForChunkContains(nk)
      if (!kSearch || !chunkSearch.includes(` ${kSearch} `)) continue
      rec.phrases[nk] = nv
      addedP++
    }
  }

  let alOk = 0
  let alTotal = 0
  for (let i = 0; i < origSentences.length; i++) {
    const item = parsed.s[i]
    const tr = typeof item === 'string'
      ? item.trim()
      : (item && typeof item.t === 'string' ? item.t.trim() : '')
    if (item && typeof item === 'object' && item.w && typeof item.w === 'object') {
      for (const [k, v] of Object.entries(item.w)) {
        const nk = normTradKey(k)
        const nv = typeof v === 'string' ? v.trim() : ''
        if (!nk || !isValidSingleWordTrad(nv)) continue
        if (!rec.words[nk]) rec.words[nk] = nv
      }
    }
    const cleanOrig = stripSceneBreakPrefix(origSentences[i])
    const cleanTr = sanitizeTradDelims(stripSceneBreakPrefix(tr))
    const origNorm = normTradKey(cleanOrig)
    if (origNorm && cleanTr && !isSceneBreakText(cleanOrig) && !isSuspiciousTradLeak(cleanOrig, cleanTr)) {
      if (sentIdxByNorm.has(origNorm)) {
        const prevSent = rec.sentences[sentIdxByNorm.get(origNorm)]
        prevSent.tr = cleanTr
        if (!prevSent.orig) prevSent.orig = cleanOrig
      } else {
        sentIdxByNorm.set(origNorm, rec.sentences.length)
        rec.sentences.push({ origNorm, orig: cleanOrig, tr: cleanTr })
      }
      alTotal++
      const rawAl = typeof parsed.a?.[i] === 'string' ? parsed.a[i] : ''
      const toks = alignSentence(cleanOrig, cleanTr, rawAl)
      const usable = isUsableAlign(toks)
      if (usable) alOk++
      rec.sentences[sentIdxByNorm.get(origNorm)].al = usable ? rawAl : ''
      harvestAlignment(rec, cleanOrig, toks, cleanTr, !usable)
    }
  }

  if (stats && typeof stats === 'object') {
    stats.alOk = alOk
    stats.alTotal = alTotal
  }

  if (!rec.doneChunks.includes(chunkIdx)) rec.doneChunks.push(chunkIdx)
  if (chunkSize > 0) rec.chunkSize = chunkSize
  if (Number.isFinite(effMaxSents) && effMaxSents > 0) rec.maxSentences = effMaxSents
  if (totalChunksInChapter > 0) {
    rec.totalChunks = totalChunksInChapter
    rec.complete = rec.schemaVer >= OFFLINE_TRAD_SCHEMA_VER && rec.doneChunks.length >= totalChunksInChapter
  }
  rec.updatedAt = Date.now()
  return rec
}

// =========================================================
// Processamento de cada livro na fila (translation_jobs)
// =========================================================
function computeRealProgress(orderedChapters, doneSets) {
  let realChunks = 0
  let realChaps = 0
  let curChapDoneChunks = 0
  let curChapTotalChunks = 0
  let curChapNum = 0
  for (let i = 0; i < orderedChapters.length; i++) {
    const ch = orderedChapters[i]
    const ds = doneSets.get(ch.ci)
    let chDone = 0
    for (const c of ch.chunks) if (ds?.has(c.idx)) chDone++
    realChunks += chDone
    if (chDone >= ch.chunks.length) realChaps++
    else if (!curChapTotalChunks) {
      curChapDoneChunks = chDone
      curChapTotalChunks = ch.chunks.length
      curChapNum = Number(ch.bookNum) || (i + 1)
    }
  }
  const totalChapters = orderedChapters.length
  if (!curChapTotalChunks) curChapNum = totalChapters
  return { realChunks, realChaps, curChapNum, curChapDoneChunks, curChapTotalChunks }
}

function resolveStartPosFromRow(row, chapters, totalSections = 0) {
  if (!Array.isArray(chapters) || !chapters.length) return 0
  let anchorObj = row?.anchor
  if (typeof anchorObj === 'string') {
    try { anchorObj = JSON.parse(anchorObj) } catch { anchorObj = null }
  }
  if (anchorObj && typeof anchorObj === 'object') {
    const rawCi = anchorObj.chapterIndex ?? anchorObj.ci
    if (rawCi !== undefined && rawCi !== null && rawCi !== '' && Number.isFinite(Number(rawCi))) {
      const targetCi = Number(rawCi)
      const idx = chapters.findIndex(ch => ch.ci >= targetCi)
      if (idx >= 0) return idx
    }
  }
  const frac = Number(row?.fraction || 0)
  if (Number.isFinite(frac) && frac > 0) {
    if (totalSections > 0) {
      const targetCi = Math.min(totalSections - 1, Math.floor(frac * totalSections))
      const idx = chapters.findIndex(ch => ch.ci >= targetCi)
      if (idx >= 0) return idx
    }
    return Math.min(chapters.length - 1, Math.max(0, Math.floor(frac * chapters.length)))
  }
  return 0
}

function jobPayloadFromProgress(status, prog, totalChapters, totalChunks, extra = {}) {
  return {
    status,
    done_chapters: prog.realChaps,
    total_chapters: totalChapters,
    done_chunks: prog.realChunks,
    total_chunks: totalChunks,
    cur_chap_num: prog.curChapNum,
    cur_chap_done: prog.curChapDoneChunks,
    cur_chap_total: prog.curChapTotalChunks,
    pause_note: '',
    resume_after: 0,
    ...extra,
  }
}

async function processBookJob(row, job, apiKey, gemState) {
  const uid = row.user_id
  const bookId = row.id
  const title = row.title || bookId
  const lang = String(job.lang || TARGET_LANG).trim() || 'pt-BR'
  const targetBase = baseLangCode(lang)
  const modelPool = gemState.modelPool || []

  log(`\n=== Livro: "${title}" (${bookId}) [${lang}] ===`)

  if (job.status === 'paused_quota' && Number(job.resume_after || 0) > Date.now()) {
    const until = new Date(Number(job.resume_after)).toISOString()
    log(`  Pulando: aguardando reset diário da cota até ${until}.`)
    return { outcome: 'skipped_quota_wait' }
  }

  const cloudTrad = await downloadBookTradFromCloud(uid, bookId, lang)
  const prevMeta = cloudTrad?.meta || null
  const legacyV2Promo = inspectAndPromoteLegacyV2Alignment(prevMeta, cloudTrad?.chapters)
  if (legacyV2Promo.promotedMeta || legacyV2Promo.promotedChapters > 0) {
    log(`  ✓ Alinhamento "a" detectado em schemaVer 2 — promovido para schemaVer ${OFFLINE_TRAD_SCHEMA_VER} sem retradução (${legacyV2Promo.promotedChapters} caps).`)
  }
  if (prevMeta?.status === 'done' && Number(prevMeta?.schemaVer || 1) >= OFFLINE_TRAD_SCHEMA_VER) {
    if (legacyV2Promo.promotedMeta || legacyV2Promo.promotedChapters > 0) {
      const promoMap = new Map()
      const prefixPromo = `${bookId}|${lang}|`
      if (Array.isArray(cloudTrad?.chapters)) {
        for (const ch of cloudTrad.chapters) {
          if (!ch || typeof ch !== 'object' || !String(ch.key || '').startsWith(prefixPromo)) continue
          if (Number.isFinite(Number(ch.ci))) promoMap.set(Number(ch.ci), ch)
        }
      }
      prevMeta.updatedAt = Date.now()
      await uploadBookTradToCloud(uid, bookId, lang, prevMeta, promoMap).catch(() => {})
    }
    await upsertTranslationJob(uid, bookId, lang, {
      status: 'done',
      done_chapters: Number(prevMeta.doneChapters || 0),
      total_chapters: Number(prevMeta.totalChapters || 0),
      done_chunks: Number(prevMeta.doneChunksCount || prevMeta.totalChunks || 0),
      total_chunks: Number(prevMeta.totalChunks || 0),
      cur_chap_num: Number(prevMeta.totalChapters || 0),
      cur_chap_done: 0,
      cur_chap_total: 0,
      pause_note: '',
      resume_after: 0,
    })
    log(`  Pulando: tradução ${lang} já está concluída na nuvem (${prevMeta.doneChapters}/${prevMeta.totalChapters} caps).`)
    return { outcome: 'skipped_done' }
  }

  log(`  Baixando EPUB: ${row.epub_path}`)
  const epubBuf = await downloadStorageBuffer(row.epub_path)
  if (!epubBuf?.length) {
    await upsertTranslationJob(uid, bookId, lang, { status: 'paused_user', pause_note: 'EPUB vazio' })
    log('  Aviso: arquivo EPUB vazio; pulando.')
    return { outcome: 'skipped_empty' }
  }

  const chaptersMap = new Map()
  const prefix = `${bookId}|${lang}|`
  if (Array.isArray(cloudTrad?.chapters)) {
    for (const ch of cloudTrad.chapters) {
      if (!ch || typeof ch !== 'object' || !String(ch.key || '').startsWith(prefix)) continue
      if (Number.isFinite(Number(ch.ci))) chaptersMap.set(Number(ch.ci), ch)
    }
  }

  const prevNeedsUpgrade = !prevMeta || Number(prevMeta.schemaVer || 1) < OFFLINE_TRAD_SCHEMA_VER
  const legacyBookChunkSize = !prevNeedsUpgrade && Number(prevMeta?.chunkSize) > 0
    ? Number(prevMeta.chunkSize)
    : OFFLINE_CHUNK_SIZE
  // Preserva chunkSize e maxSentences de capítulos já concluídos ou em andamento; capítulos novos usam 4400 + 55 frases
  const resolveChapterChunkConfig = ci => {
    const chapRec = chaptersMap.get(ci)
    const chapVer = Number(chapRec?.schemaVer || 1)
    const hasChapProgress = Boolean(
      chapRec
      && chapVer >= OFFLINE_TRAD_SCHEMA_VER
      && (chapRec.complete || (Array.isArray(chapRec.doneChunks) && chapRec.doneChunks.length > 0))
    )
    if (hasChapProgress) {
      const savedSize = Number(chapRec.chunkSize || legacyBookChunkSize || OFFLINE_CHUNK_SIZE)
      const savedMaxSents = Number(chapRec.maxSentences) > 0 ? Number(chapRec.maxSentences) : Infinity
      return {
        chunkSize: savedSize > 0 ? savedSize : OFFLINE_CHUNK_SIZE,
        maxSentences: savedMaxSents,
      }
    }
    return { chunkSize: OFFLINE_CHUNK_SIZE, maxSentences: OFFLINE_MAX_SENTENCES }
  }

  const { bookLang, chapters, totalChunks, totalSections } = parseEpubSections(epubBuf, resolveChapterChunkConfig)
  const srcBase = baseLangCode(bookLang)
  if (srcBase && targetBase && srcBase === targetBase) {
    await upsertTranslationJob(uid, bookId, lang, {
      status: 'paused_user',
      pause_note: `Livro já está em ${bookLang}`,
    })
    log(`  Pulando: idioma do livro (${bookLang}) coincide com o alvo (${lang}).`)
    return { outcome: 'skipped_same_lang' }
  }
  if (!chapters.length || !totalChunks) {
    await upsertTranslationJob(uid, bookId, lang, { status: 'paused_user', pause_note: 'Sem texto extraível' })
    log('  Pulando: nenhum conteúdo textual extraível no EPUB.')
    return { outcome: 'skipped_empty' }
  }

  const startPos = resolveStartPosFromRow(row, chapters, totalSections)
  const orderedChapters = startPos > 0
    ? [...chapters.slice(startPos), ...chapters.slice(0, startPos)]
    : chapters
  const startLabel = startPos > 0 ? ` | iniciando do Cap. ${orderedChapters[0].bookNum}/${chapters.length} (ci=${orderedChapters[0].ci})` : ''
  const distinctSizes = [...new Set(chapters.map(c => c.chunkSize))].join('/')
  log(`  Idioma detectado: ${bookLang || 'desconhecido'} -> ${lang} | ${chapters.length} capítulos, ${totalChunks} lotes (chunkSize=${distinctSizes})${startLabel}`)

  const doneSets = new Map()
  let initialDoneChunks = 0
  let initialDoneChapters = 0
  for (const ch of orderedChapters) {
    const chapRec = chaptersMap.get(ch.ci)
    const recMaxSents = Number(chapRec?.maxSentences) > 0 ? Number(chapRec.maxSentences) : Infinity
    const chapUpToDate = Number(chapRec?.schemaVer || 1) >= OFFLINE_TRAD_SCHEMA_VER
      && Number(chapRec?.chunkSize || ch.chunkSize) === ch.chunkSize
      && recMaxSents === ch.maxSentences
    const doneSet = chapUpToDate && Array.isArray(chapRec?.doneChunks)
      ? new Set(chapRec.doneChunks)
      : new Set()
    doneSets.set(ch.ci, doneSet)
    let chDone = 0
    for (const ck of ch.chunks) {
      if (doneSet.has(ck.idx)) chDone++
    }
    initialDoneChunks += chDone
    if (chapUpToDate && chDone >= ch.chunks.length) initialDoneChapters++
  }

  const initProg = computeRealProgress(orderedChapters, doneSets)
  const meta = {
    key: offlineMetaKey(bookId, lang),
    bookId,
    lang,
    schemaVer: OFFLINE_TRAD_SCHEMA_VER,
    chunkSize: OFFLINE_CHUNK_SIZE,
    totalChunks,
    doneChunksCount: initialDoneChunks,
    doneChapters: initialDoneChapters,
    totalChapters: chapters.length,
    curChapNum: initProg.curChapNum,
    curChapDoneChunks: initProg.curChapDoneChunks,
    curChapTotalChunks: initProg.curChapTotalChunks,
    liveNote: '',
    pauseNote: '',
    status: 'running',
    autoResume: false,
    resumeAfter: 0,
    lastActivityAt: Date.now(),
    updatedAt: Date.now(),
  }

  const syncMetaFromProgress = (status, extra = {}) => {
    const prog = computeRealProgress(orderedChapters, doneSets)
    meta.doneChunksCount = prog.realChunks
    meta.doneChapters = prog.realChaps
    meta.curChapNum = prog.curChapNum
    meta.curChapDoneChunks = prog.curChapDoneChunks
    meta.curChapTotalChunks = prog.curChapTotalChunks
    meta.status = status
    meta.liveNote = ''
    meta.lastActivityAt = Date.now()
    meta.updatedAt = Date.now()
    Object.assign(meta, extra)
    return prog
  }

  if (initProg.realChunks >= totalChunks) {
    const prog = syncMetaFromProgress('done', { autoResume: false, resumeAfter: 0, pauseNote: '' })
    const up = await uploadBookTradToCloud(uid, bookId, lang, meta, chaptersMap)
    await upsertTranslationJob(uid, bookId, lang, jobPayloadFromProgress('done', prog, chapters.length, totalChunks))
    log(`  Livro já completo — meta atualizado para done (${(up.bytes / 1024).toFixed(1)} KB).`)
    return { outcome: 'done' }
  }

  const initStop = await isJobPausedOrRemoved(uid, bookId, lang)
  if (initStop) {
    log(initStop === 'removed' ? '  🗑 Removido pelo usuário antes de iniciar.' : '  ⏸ Pausado pelo usuário antes de iniciar.')
    return { outcome: initStop }
  }

  await patchActiveTranslationJob(uid, bookId, lang, jobPayloadFromProgress('running', initProg, chapters.length, totalChunks), 'running,queued,paused_quota')

  if (initialDoneChunks > 0) {
    log(`  Retomando progresso: ${initialDoneChapters}/${chapters.length} capítulos (${initialDoneChunks}/${totalChunks} lotes).`)
  }

  let savedFirstCheckpoint = Boolean(prevMeta || initialDoneChunks > 0)
  let dirtySinceUpload = false
  let dirtyChunksCount = 0
  let failStreak = 0
  let stopReason = ''

  for (let chPos = 0; chPos < orderedChapters.length && !stopReason; chPos++) {
    const ch = orderedChapters[chPos]
    const doneSet = doneSets.get(ch.ci)
    const pendingChunks = ch.chunks.filter(c => !doneSet.has(c.idx))
    if (!pendingChunks.length) continue

    let chapterProgressed = false
    let chapterTempWaits = 0
    for (let pi = 0; pi < pendingChunks.length && !stopReason; pi++) {
      if (isTimeBudgetExceeded() || timeLeftMs() < OFFLINE_FETCH_TIMEOUT_MS + 60_000) {
        stopReason = 'time_limit'
        break
      }

      const preStop = await isJobPausedOrRemoved(uid, bookId, lang)
      if (preStop) {
        stopReason = preStop
        break
      }

      const chunk = pendingChunks[pi]
      let rpmWaits = 0
      let netRetries = 0
      let chunkDone = false

      while (!chunkDone && !stopReason) {
        if (isTimeBudgetExceeded() || timeLeftMs() < OFFLINE_FETCH_TIMEOUT_MS + 60_000) {
          stopReason = 'time_limit'
          break
        }

        const res = await gemTranslateChunk(chunk.sentences, lang, apiKey, gemState)

        if (res?.timeLimit) {
          stopReason = 'time_limit'
          break
        }

        if (res?.authError) {
          stopReason = 'auth'
          break
        }

        if (res?.quotaExhausted) {
          const leftAlive = availableOfflinePrecisionModels(gemState)
          if (leftAlive.length) {
            await sleep(400)
            continue
          }
          const nonPerm = modelPool.filter(m =>
            !gemState.invalidModels.has(m)
            && !gemState.zeroQuotaModels.has(m)
            && !gemState.dailyQuotaModels.has(m)
          )
          // Enquanto houver qualquer modelo elegível apenas em cooldown temporário (RPM/TPM/503),
          // NUNCA converter em "Cota diária atingida" (paused_quota)
          if (nonPerm.length) {
            const minWait = Math.min(...nonPerm.map(m => Math.max(0, (gemState.cooldown.get(m) || 0) - Date.now())))
            rpmWaits++
            chapterTempWaits++
            if (minWait <= 155_000 && rpmWaits <= 16 && chapterTempWaits <= 40 && timeLeftMs() > minWait + OFFLINE_FETCH_TIMEOUT_MS + 60_000) {
              const waitingRpdConfirm = nonPerm.every(m => (gemState.rpdStrikes.get(m) || 0) > 0)
              const padMs = Number(process.env.GEM_RPD_CONFIRM_MS) > 0 && Number(process.env.GEM_RPD_CONFIRM_MS) < 1000 ? 50 : 500
              const sleepMs = Math.max(padMs, minWait + padMs)
              // Verifica pausa/remoção e atualiza heartbeat via PATCH condicional (nunca recria linha removida nem sobrescreve paused_user)
              if (sleepMs >= 15_000) {
                const preWaitStop = await isJobPausedOrRemoved(uid, bookId, lang)
                if (preWaitStop) {
                  stopReason = preWaitStop
                  break
                }
                const hb = await patchActiveTranslationJob(uid, bookId, lang, {}, 'running,queued')
                if (hb.ok && !hb.updated) {
                  const recheckStop = await isJobPausedOrRemoved(uid, bookId, lang)
                  if (recheckStop) {
                    stopReason = recheckStop
                    break
                  }
                }
              }
              log(`  Aguardando ${waitingRpdConfirm ? 'confirmação de cota RPD' : 'cooldown temporário RPM/503'} (${Math.ceil(sleepMs / 1000)}s · tentativa ${rpmWaits}/16) — Cap. ${ch.bookNum}/${chapters.length} (ci=${ch.ci}), lote ${chunk.idx + 1}/${ch.chunks.length}...`)
              await sleep(sleepMs)
              const postWaitStop = await isJobPausedOrRemoved(uid, bookId, lang)
              if (postWaitStop) {
                stopReason = postWaitStop
                break
              }
              continue
            }
            stopReason = timeLeftMs() <= minWait + OFFLINE_FETCH_TIMEOUT_MS + 60_000 ? 'time_limit' : 'temp_backoff'
            break
          }
          const allZeroPerm = !modelPool.length || modelPool.every(m => gemState.zeroQuotaModels.has(m) || gemState.invalidModels.has(m))
          stopReason = allZeroPerm ? 'zero_quota' : 'quota'
          break
        }

        if (res?.parsed && Array.isArray(res.parsed.s)) {
          failStreak = 0
          const chunkStats = { alOk: 0, alTotal: 0 }
          const updatedChap = mergeChunkIntoChapter(
            chaptersMap.get(ch.ci),
            bookId,
            lang,
            ch.ci,
            chunk.idx,
            chunk.sentences,
            res.parsed,
            { totalChunksInChapter: ch.chunks.length, chunkSize: ch.chunkSize, maxSentences: ch.maxSentences, stats: chunkStats }
          )
          chaptersMap.set(ch.ci, updatedChap)
          doneSet.add(chunk.idx)
          dirtySinceUpload = true
          dirtyChunksCount++
          chapterProgressed = true
          chunkDone = true
          const liveProg = computeRealProgress(orderedChapters, doneSets)
          const liveFields = jobPayloadFromProgress('running', liveProg, chapters.length, totalChunks)
          const livePatch = await patchActiveTranslationJob(uid, bookId, lang, liveFields, 'running,queued')
          if (livePatch.ok && !livePatch.updated) {
            const afterChunkStop = await isJobPausedOrRemoved(uid, bookId, lang)
            if (afterChunkStop) {
              stopReason = afterChunkStop
              break
            }
          }
          log(`  ✓ Cap. ${ch.bookNum}/${chapters.length} (ci=${ch.ci}) · lote ${chunk.idx + 1}/${ch.chunks.length} · ${res.model} · ${res.ms}ms (${res.parsed.s.length}s · al=${chunkStats.alOk}/${chunkStats.alTotal})`)
          // 1º checkpoint imediato (quando ainda não existe .json.gz na nuvem) + checkpoint periódico a cada 5 lotes
          const needFirstCheckpoint = !savedFirstCheckpoint && doneSet.size < ch.chunks.length
          if ((needFirstCheckpoint || dirtyChunksCount >= 5) && doneSet.size < ch.chunks.length) {
            const chkStop = await isJobPausedOrRemoved(uid, bookId, lang)
            if (chkStop) {
              stopReason = chkStop
              break
            }
            const cpProg = syncMetaFromProgress('running', { autoResume: false, resumeAfter: 0, pauseNote: '' })
            const up = await uploadBookTradToCloud(uid, bookId, lang, meta, chaptersMap)
            savedFirstCheckpoint = true
            dirtySinceUpload = false
            dirtyChunksCount = 0
            log(`  ↑ Checkpoint ${needFirstCheckpoint ? 'inicial' : 'intermediário'} salvo: ${cpProg.realChaps}/${chapters.length} caps, ${cpProg.realChunks}/${totalChunks} lotes (${(up.bytes / 1024).toFixed(1)} KB)`)
          }
        } else {
          netRetries++
          if (netRetries <= 2) {
            await sleep(1500 * netRetries)
            continue
          }
          failStreak++
          log(`  ✗ Falha no lote ${chunk.idx + 1}/${ch.chunks.length} (ci=${ch.ci}) — sequência de falhas: ${failStreak}`)
          if (failStreak >= 4) {
            stopReason = 'fail'
            break
          }
          break
        }
      }
    }

    if (!stopReason && chapterProgressed && doneSet.size >= ch.chunks.length) {
      const endChapStop = await isJobPausedOrRemoved(uid, bookId, lang)
      if (endChapStop) {
        stopReason = endChapStop
        break
      }
      const doneAll = computeRealProgress(orderedChapters, doneSets).realChunks >= totalChunks
      const prog = syncMetaFromProgress(doneAll ? 'done' : 'running', { autoResume: false, resumeAfter: 0, pauseNote: '' })
      const up = await uploadBookTradToCloud(uid, bookId, lang, meta, chaptersMap)
      savedFirstCheckpoint = true
      dirtySinceUpload = false
      dirtyChunksCount = 0
      const endFields = jobPayloadFromProgress(doneAll ? 'done' : 'running', prog, chapters.length, totalChunks)
      const endPatch = await patchActiveTranslationJob(uid, bookId, lang, endFields, 'running,queued')
      if (endPatch.ok && !endPatch.updated) {
        const postChapStop = await isJobPausedOrRemoved(uid, bookId, lang)
        if (postChapStop) {
          stopReason = postChapStop
          break
        }
      }
      log(`  ↑ Checkpoint salvo (${meta.status}): ${prog.realChaps}/${chapters.length} caps, ${prog.realChunks}/${totalChunks} lotes (${(up.bytes / 1024).toFixed(1)} KB)`)
    }
  }

  const finalProg = computeRealProgress(orderedChapters, doneSets)

  if (stopReason === 'removed') {
    log('  🗑 Tradução offline removida pelo usuário — encerrando sem upload nem recriação do job.')
    return { outcome: 'removed' }
  }

  if (stopReason === 'paused_user') {
    if (dirtySinceUpload) {
      syncMetaFromProgress('paused_user', { autoResume: false, resumeAfter: 0, pauseNote: '' })
      const up = await uploadBookTradToCloud(uid, bookId, lang, meta, chaptersMap)
      log(`  ⏸ Pausado pelo usuário — checkpoint salvo (${(up.bytes / 1024).toFixed(1)} KB).`)
    } else {
      log('  ⏸ Pausado pelo usuário.')
    }
    await patchActiveTranslationJob(uid, bookId, lang, jobPayloadFromProgress('paused_user', finalProg, chapters.length, totalChunks), 'running,queued,paused_user')
    return { outcome: 'paused_user' }
  }

  if (stopReason === 'auth') {
    if (dirtySinceUpload) {
      syncMetaFromProgress('paused_user', { autoResume: false, resumeAfter: 0, pauseNote: 'Chave Gemini inválida' })
      await uploadBookTradToCloud(uid, bookId, lang, meta, chaptersMap).catch(() => {})
    }
    await patchActiveTranslationJob(uid, bookId, lang, jobPayloadFromProgress('auth_error', finalProg, chapters.length, totalChunks, {
      pause_note: 'Chave Gemini inválida',
    }), 'running,queued')
    log('  ✗ Chave Gemini do usuário inválida ou rejeitada.')
    return { outcome: 'auth' }
  }

  if (stopReason === 'quota' || stopReason === 'zero_quota') {
    const resetTs = nextGeminiQuotaResetTs()
    const note = stopReason === 'zero_quota' ? 'Cota diária esgotada hoje' : 'Cota diária atingida'
    syncMetaFromProgress('paused_quota', {
      autoResume: true,
      resumeAfter: resetTs,
      pauseNote: note,
    })
    if (dirtySinceUpload || prevMeta || finalProg.realChunks > 0) {
      const up = await uploadBookTradToCloud(uid, bookId, lang, meta, chaptersMap)
      log(`  ⏸ ${note} em ${finalProg.realChaps}/${chapters.length} caps (${finalProg.realChunks}/${totalChunks} lotes). Salvo (${(up.bytes / 1024).toFixed(1)} KB). Reset: ${new Date(resetTs).toISOString()}`)
    } else {
      log(`  ⏸ ${note} — nenhum lote novo traduzido. Reset: ${new Date(resetTs).toISOString()}`)
    }
    await patchActiveTranslationJob(uid, bookId, lang, jobPayloadFromProgress('paused_quota', finalProg, chapters.length, totalChunks, {
      pause_note: note,
      resume_after: resetTs,
    }), 'running,queued')
    return { outcome: stopReason, resetTs }
  }

  if (finalProg.realChunks >= totalChunks) {
    if (dirtySinceUpload || meta.status !== 'done') {
      syncMetaFromProgress('done', { autoResume: false, resumeAfter: 0, pauseNote: '' })
      const up = await uploadBookTradToCloud(uid, bookId, lang, meta, chaptersMap)
      log(`  ✅ Livro concluído e enviado: ${finalProg.realChaps}/${chapters.length} caps (${(up.bytes / 1024).toFixed(1)} KB).`)
    }
    await patchActiveTranslationJob(uid, bookId, lang, jobPayloadFromProgress('done', finalProg, chapters.length, totalChunks), 'running,queued')
    return { outcome: 'done' }
  }

  // Regra de ouro: NUNCA pausar automaticamente (paused_user) em hand-off, tempo limite, RPM/503 ou falha transitória.
  // Em 'time_limit'/'temp_backoff' dispara continuação imediata; em 'fail'/'partial' agenda retomada automática (1h) sem loop de reencadeamento.
  const continueReason = stopReason || 'partial'
  const isImmediateHandoff = continueReason === 'time_limit' || continueReason === 'temp_backoff'
  const resumeAfterTs = isImmediateHandoff ? 0 : (Date.now() + 3600_000)
  const note = isImmediateHandoff ? 'Continuando automaticamente' : 'Nova tentativa automática em breve'
  if (dirtySinceUpload) {
    syncMetaFromProgress('running', { autoResume: true, resumeAfter: resumeAfterTs, pauseNote: note })
    const up = await uploadBookTradToCloud(uid, bookId, lang, meta, chaptersMap)
    const reasonLabel = continueReason === 'time_limit'
      ? 'Limite seguro de tempo atingido'
      : (continueReason === 'temp_backoff' ? 'Limite temporário RPM/503 persistente' : `Falha transitória (${continueReason}) — retomada agendada`)
    log(`  ⏱ ${reasonLabel} — checkpoint salvo em ${finalProg.realChaps}/${chapters.length} caps (${(up.bytes / 1024).toFixed(1)} KB).`)
  } else {
    log(`  ⏱ Encerrando turno (${continueReason}) — mantendo job ativo na fila${isImmediateHandoff ? ' para continuação imediata' : ' (retomada automática em 1h)'}.`)
  }
  await patchActiveTranslationJob(uid, bookId, lang, jobPayloadFromProgress('queued', finalProg, chapters.length, totalChunks, {
    pause_note: note,
    resume_after: resumeAfterTs,
  }), 'running,queued')
  return { outcome: continueReason, shouldContinue: isImmediateHandoff, lang }
}

// =========================================================
// Ponto de entrada
// =========================================================
function pickNextJob(jobs, processedKeys) {
  const now = Date.now()
  const pending = jobs.filter(j => {
    const key = `${j.user_id}|${j.book_id}|${j.lang}`
    if (processedKeys.has(key)) return false
    if (j.status === 'paused_quota' && Number(j.resume_after || 0) > now) {
      return false
    }
    if (j.status === 'queued' && Number(j.resume_after || 0) > now) {
      return !IS_SCHEDULED
    }
    return true
  })
  if (!pending.length) return null
  pending.sort((a, b) => {
    const prio = s => (s === 'queued' ? 0 : (s === 'running' ? 1 : 2))
    const pa = prio(a.status), pb = prio(b.status)
    if (pa !== pb) return pa - pb
    return new Date(b.updated_at || 0).getTime() - new Date(a.updated_at || 0).getTime()
  })
  return pending[0]
}

async function main() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error('Erro: defina SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY.')
    process.exit(1)
  }

  log(`Iniciando tradução offline na nuvem (v85) | modo=${IS_SCHEDULED ? 'agendado' : 'manual/app'} | chain=${CHAIN_COUNT}/${MAX_CHAIN_RUNS} | schemaVer=${OFFLINE_TRAD_SCHEMA_VER} | chunkSize=${OFFLINE_CHUNK_SIZE} | maxSentences=${OFFLINE_MAX_SENTENCES} | timeout=${Math.round(OFFLINE_FETCH_TIMEOUT_MS / 1000)}s | limite=45min`)

  const userKeysMap = await fetchUserApiKeys()
  log(`Usuários com chave Gemini individual configurada: ${userKeysMap.size}`)
  let catalogChecked = false
  const envGeminiKey = String(process.env.GEMINI_API_KEY || '').trim()
  const firstUserKey = userKeysMap.size ? userKeysMap.values().next().value : ''
  const monitorKey = envGeminiKey || firstUserKey

  if (!userKeysMap.size) {
    if (monitorKey) await checkAndReportModelCatalogChanges(monitorKey)
    log('Nenhuma chave individual cadastrada em user_api_keys. Encerrando com código 0.')
    return
  }

  const booksMap = await fetchSyncedBooksMap()
  const userStates = new Map()
  const processedKeys = new Set()
  let shouldContinue = false
  let continueLang = TARGET_LANG
  let continueReason = ''

  while (!isTimeBudgetExceeded()) {
    const activeJobs = await fetchActiveTranslationJobs()
    const job = pickNextJob(activeJobs, processedKeys)
    if (!job) {
      if (!processedKeys.size) {
        const waitingQuota = activeJobs.filter(j => j.status === 'paused_quota' && Number(j.resume_after || 0) > Date.now())
        if (waitingQuota.length) {
          const earliest = Math.min(...waitingQuota.map(j => Number(j.resume_after)))
          log(`${waitingQuota.length} livro(s) aguardando reset diário da cota até ${new Date(earliest).toISOString()}. Encerrando com código 0.`)
        } else {
          log('Nenhum livro pendente na fila (translation_jobs). Encerrando com código 0.')
        }
      }
      break
    }

    const jobKey = `${job.user_id}|${job.book_id}|${job.lang}`
    processedKeys.add(jobKey)

    const uid = job.user_id
    let row = booksMap.get(`${uid}|${job.book_id}`)
    if (!row || !row.epub_path) {
      const freshRow = await fetchBookRowFromSupabase(uid, job.book_id)
      if (freshRow && !freshRow.deleted_at) {
        row = freshRow
        if (row.epub_path) booksMap.set(`${uid}|${job.book_id}`, row)
      }
    }
    if (!row || !row.epub_path) {
      log(`Adiando job ${job.book_id} [${job.lang}]: EPUB ainda não sincronizado em library_books (nova tentativa em 3 min).`)
      await patchActiveTranslationJob(uid, job.book_id, job.lang, {
        status: 'queued',
        pause_note: 'Aguardando sincronização do EPUB',
        resume_after: Date.now() + 180_000,
      }, 'running,queued')
      continue
    }

    const apiKey = userKeysMap.get(uid)
    if (!apiKey) {
      log(`Pulando "${row.title || row.id}" [${job.lang}]: usuário sem chave em user_api_keys.`)
      await upsertTranslationJob(uid, job.book_id, job.lang, {
        status: 'auth_error',
        pause_note: 'Configure sua chave Gemini no app',
      })
      continue
    }

    let gemState = userStates.get(uid)
    if (!gemState) {
      gemState = createUserGemState()
      userStates.set(uid, gemState)
    }

    if (gemState.exhaustedReason) {
      const nextStatus = gemState.exhaustedReason === 'auth' ? 'auth_error' : 'paused_quota'
      const note = gemState.exhaustedReason === 'auth' ? 'Chave Gemini inválida' : 'Cota diária atingida'
      await upsertTranslationJob(uid, job.book_id, job.lang, {
        status: nextStatus,
        pause_note: note,
        resume_after: nextStatus === 'paused_quota' ? (gemState.resetTs || nextGeminiQuotaResetTs()) : 0,
      })
      log(`Pulando "${row.title || row.id}" [${job.lang}]: usuário já pausado nesta execução (${gemState.exhaustedReason}).`)
      continue
    }

    if (!gemState.modelPool) {
      const disc = await discoverOfflinePrecisionModels(apiKey, gemState)
      if (disc.authError) {
        gemState.exhaustedReason = 'auth'
        await upsertTranslationJob(uid, job.book_id, job.lang, {
          status: 'auth_error',
          pause_note: 'Chave Gemini inválida',
        })
        log(`Usuário ${uid.slice(0, 8)}…: chave Gemini inválida ao listar modelos.`)
        continue
      }
      if (!catalogChecked) {
        catalogChecked = true
        await checkAndReportModelCatalogChanges(apiKey, disc)
      }
      gemState.modelPool = disc.models
      log(`Pool Gemini offline (usuário ${uid.slice(0, 8)}…, ${gemState.modelPool.length}/${disc.allGenCount || gemState.modelPool.length} modelos): ${gemState.modelPool.join(', ')}`)
      if (!gemState.modelPool.length) {
        gemState.exhaustedReason = 'zero_quota'
        gemState.resetTs = nextGeminiQuotaResetTs()
        await upsertTranslationJob(uid, job.book_id, job.lang, {
          status: 'paused_quota',
          pause_note: 'Sem cota Pro/Flash hoje',
          resume_after: gemState.resetTs,
        })
        continue
      }
    }

    try {
      const res = await processBookJob(row, job, apiKey, gemState)
      if (res.shouldContinue) {
        shouldContinue = true
        continueLang = res.lang || job.lang || TARGET_LANG
        continueReason = res.outcome || 'time_limit'
      }
      if (res.outcome === 'time_limit') {
        log('Execução encerrada graciosamente (time_limit).')
        break
      }
      if (res.outcome === 'quota' || res.outcome === 'zero_quota' || res.outcome === 'auth') {
        gemState.exhaustedReason = res.outcome
        gemState.resetTs = res.resetTs || nextGeminiQuotaResetTs()
        log(`Usuário ${uid.slice(0, 8)}… aguardando cota/auth nesta execução (${res.outcome}).`)
      }
    } catch (err) {
      log(`Erro transitório ao processar livro "${row.title || row.id}" [${job.lang}]: ${err?.message || err}`)
      if (!(await isJobPausedOrRemoved(uid, job.book_id, job.lang))) {
        await patchActiveTranslationJob(uid, job.book_id, job.lang, {
          status: 'queued',
          pause_note: 'Continuando automaticamente',
          resume_after: 0,
        }, 'running,queued')
        shouldContinue = true
        continueLang = job.lang || TARGET_LANG
        continueReason = 'transient_error'
      }
    }
  }

  // Garante monitoramento do catálogo de modelos mesmo quando não houve livro pendente nesta run
  if (!catalogChecked && monitorKey) {
    catalogChecked = true
    await checkAndReportModelCatalogChanges(monitorKey)
  }

  // Se o orçamento de tempo encerrou com outros livros ainda na fila, também dispara continuação automática
  if (!shouldContinue && isTimeBudgetExceeded()) {
    try {
      const remaining = await fetchActiveTranslationJobs()
      const stillQueued = remaining.find(j => j.status === 'queued' || j.status === 'running')
      if (stillQueued) {
        shouldContinue = true
        continueLang = stillQueued.lang || TARGET_LANG
        continueReason = 'time_limit'
      }
    } catch {}
  }

  if (shouldContinue) {
    await triggerWorkflowContinuation(continueLang, continueReason)
  }

  log('Finalizado.')
}

main().catch(err => {
  console.error('Erro fatal:', err?.message || err)
  process.exit(1)
})
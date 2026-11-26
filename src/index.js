import ADMIN_HTML from './admin.html'
import { SERVICES, deleteService, isServiceId, listServices, normalizeService, putService } from './services.js'
import LANDING_HTML from './landing.html'
import LOGO from './logo.png'
import { CATEGORIES, FAMILIES, guessTrack, isAudioFile } from './catalog.js'
import { extractSongJson } from './zipMetadata.js'
import { claimsCurrent, consentState, legalApi, legalPage, legalSummary, neonRpc } from './legal/legal.js'
import { PRIVACY_JS } from './legal/privacyScript.js'
import { INTERNAL, CHURCH_PREFIX, brandingPrefix, can, churchOf, churchOfSongKey, demoSongOf, keyOwner, planMessage, servicesPrefix, songPrefix, trackSongKey } from './tenancy.js'
import { overLimit } from './limiter.js'
import { churchApi, publicPlans, superadminApi } from './churches.js'
import { billingApi, billingPublic, reconcileBilling } from './billing.js'
import { signupApi } from './autoservicio.js'
import CONTRATAR_HTML from './contratar.html'
import SUPERADMIN_HTML from './superadmin.html'
import JOIN_HTML from './unirse.html'
import { downloadRedirect, latestRelease } from './appRelease.js'
import {
  INDEX,
  METADATA,
  TRACK_FILES,
  deleteOrphanTrackFiles,
  normalizeTracks,
  configuredTracks,
  readSheet,
  songFields,
  songManifest,
  trackPrefix,
  writeSheet,
  zipTrackIndex
} from './songs.js'

/**
 * Gosen Tracks en la nube: página del admin (/), la app para iPhone (/iphone/, archivos estáticos)
 * y la API. La sesión es el mismo JWT de Neon Auth que usa la app; Neon dice si el correo está
 * autorizado y si es admin (rpc gosen_my_access).
 *
 * La ficha de cada canción (metadata/<clave>) es la FUENTE ÚNICA de sus datos: nombre, artista,
 * tonalidad, compás y sus pistas (nombre, categoría y orden). La app solo detecta BPM y duración.
 *
 * POST /api/login {email,password}     → {jwt, cookies}
 * POST /api/refresh {cookies}          → {jwt} (el JWT dura minutos; las subidas largas lo renuevan)
 * POST /api/proxy {url,method,…}       → petición a Neon (solo sus dominios) para la app de iPhone
 * GET  /api/categories                 → catálogo de categorías instrumentales
 * GET  /api/plans                      → planes, precios y funciones (públicos; src/churches.js)
 * GET  /api/app/latest                 → última versión de la app publicada (GitHub Releases; src/appRelease.js)
 * GET  /descargar/<windows|mac|android|iphone> → instalador de la última versión (iPhone: /iphone/)
 * GET  /api/guess?file=                → nombre y categoría sugeridos para un archivo de audio
 * GET  /api/me                         → acceso, y los límites si es admin
 * GET  /api/live?token=                 → WebSocket: control en vivo entre los dispositivos del admin
 * GET  /api/tracks                     → lista de canciones (con `rev`, que cambia si cambia algo)
 * GET  /api/song/<key>                 → ficha completa: datos y pistas con su versión
 * GET  /api/file/<key>                 → ZIP o pista suelta; admite Range (bytes=a-b) y ETag
 * GET  /api/cover/<key>                → portada de la canción (si tiene)
 * POST /api/detected/<key> {bpm,duration,sections?} → lo que detectó o marcó la app (el admin): tempo,
 *                                       duración y secciones (las ven todos), sin tocar lo demás
 * Solo admin: subida multiparte (ZIP o, con ?song=, una pista suelta), portadas, fichas y borrado.
 * PUT/POST /api/metadata/<key>          → datos de la canción (se conservan sus pistas)
 * PUT    /api/song/<key>/tracks {tracks} → pistas: nombre, categoría, orden y archivo
 * POST /api/migrate-metadata/<key>      → importar song.json del ZIP si aún no hay ficha
 * PUT    /api/cover/<key> (cuerpo: imagen JPEG/PNG/WebP, máx. 2 MB)
 * DELETE /api/cover/<key>
 * POST   /api/upload/start?name=&size=[&song=][&optimized=1] → {key, uploadId} (optimized: versión M4A)
 * POST   /api/optimized/<key> {track, file, size, sha256, aac, source} → registra la versión AAC de una pista
 * PUT    /api/upload/part?key=&uploadId=&n= (cuerpo: trozo de 50 MB) → {partNumber, etag}
 * POST   /api/upload/done?key=&uploadId= {parts}
 * POST   /api/upload/abort?key=&uploadId=
 * DELETE /api/file/<key>
 * POST   /api/download/<key>              → (admin, con los términos y la privacidad aceptados) enlaces de
 *                                       descarga de 5 minutos: el ZIP original y las pistas reemplazadas
 * GET    /api/dl/<token>                  → la descarga (el enlace firmado hace de permiso)
 * Documentos legales y aceptaciones: ver src/legal/legal.js (/legal, /api/legal…).
 *
 * Varias iglesias (v37): cada sesión pertenece a una iglesia (Neon: gosen_my_access → church). Toda clave
 * de R2 se comprueba con keyOwner (src/tenancy.js) y cada función con can(me, función) según el plan.
 * Panel de cada iglesia y Superadmin: src/churches.js (/api/church/…, /api/sa/…, /api/2fa/…).
 */
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, range, if-none-match',
  'access-control-expose-headers': 'content-range, content-length, etag, accept-ranges'
}
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...CORS } })

/**
 * Acceso ya comprobado por JWT (en la memoria de este Worker, como mucho 60 s y nunca más allá de
 * que caduque el JWT). Una descarga pide muchos trozos seguidos: así Neon se consulta una vez y no
 * en cada trozo (las descargas van más rápido). Quitar el acceso a alguien tarda como mucho 60 s.
 */
const ACCESS_TTL_MS = 60_000
const accessCache = new Map()
/** Vida de un enlace de descarga. */
const DOWNLOAD_LINK_MS = 5 * 60 * 1000

function jwtExpiry(jwt) {
  try {
    const payload = JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0
  } catch {
    return 0
  }
}

// --- Sesión del panel de 2 horas ----------------------------------------------------------------
// El JWT de Neon dura minutos; una subida larga podía quedarse sin sesión a mitad. Tras comprobar con
// Neon que es admin, el Worker entrega su propia sesión firmada (HMAC-SHA256) que dura 2 horas. La
// clave se crea sola la primera vez y vive en el bucket (system/, nunca se lista ni se descarga).
const SYSTEM = 'system/'
const SESSION_KEY = SYSTEM + 'panel-session-key'
const PANEL_SESSION_MS = 2 * 60 * 60 * 1000
let sessionKeyPromise = null

function b64url(bytes) {
  let bin = ''
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function panelKey(env) {
  sessionKeyPromise ??= (async () => {
    let obj = await env.TRACKS.get(SESSION_KEY)
    if (!obj) {
      await env.TRACKS.put(SESSION_KEY, crypto.getRandomValues(new Uint8Array(32)))
      obj = await env.TRACKS.get(SESSION_KEY)
    }
    const raw = new Uint8Array(await obj.arrayBuffer())
    return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
  })().catch((err) => {
    sessionKeyPromise = null
    throw err
  })
  return sessionKeyPromise
}

/** Firma `data` con la clave del Worker: "<prefijo>.<datos>.<firma>". */
async function signToken(env, prefix, data) {
  const payload = b64url(new TextEncoder().encode(JSON.stringify(data)))
  const sig = b64url(await crypto.subtle.sign('HMAC', await panelKey(env), new TextEncoder().encode(payload)))
  return `${prefix}.${payload}.${sig}`
}

/** Los datos de un token firmado por este Worker (o null si la firma no es válida o ya caducó). */
async function verifyToken(env, token, prefix) {
  const [pre, payload, sig] = String(token).split('.')
  if (pre !== prefix || !payload || !sig) return null
  try {
    const bytes = Uint8Array.from(atob(sig.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
    const ok = await crypto.subtle.verify('HMAC', await panelKey(env), bytes, new TextEncoder().encode(payload))
    if (!ok) return null
    const data = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))))
    return typeof data.exp === 'number' && data.exp > Date.now() ? data : null
  } catch {
    return null
  }
}

/**
 * Sesión del panel (2 h) para un admin ya comprobado con Neon. `legal`: las versiones de términos y
 * privacidad que tenía aceptadas al abrirla (las descargas lo exigen).
 */
async function issuePanelSession(env, who, legal = null) {
  const now = Date.now()
  const exp = now + PANEL_SESSION_MS
  // La iglesia, el plan y los límites viajan en la sesión (si cambian, bumpEpoch la invalida).
  const church = who.church ? { id: who.church.id, name: who.church.name, internal: !!who.church.internal } : undefined
  const extra = church
    ? { church, plan: who.plan ? { id: who.plan.id, name: who.plan.name } : undefined, features: Array.isArray(who.features) ? who.features : undefined, limits: who.limits, subscription: who.subscription ? { state: who.subscription.state } : undefined }
    : {}
  return { token: await signToken(env, 'gps', { email: who.email || null, exp, iat: now, ...(legal ? { legal } : {}), ...extra }), exp }
}

/** Acceso de una sesión del panel (o null si no es válida o caducó). */
async function panelAccess(env, token) {
  const data = await verifyToken(env, token, 'gps')
  // Un enlace de descarga (t: 'dl') nunca sirve como sesión.
  if (!data || data.t) return null
  // Si Superadmin cambió el plan o el estado de la iglesia después de abrirla, hay que abrir otra.
  if (data.church?.id && (await churchEpoch(env, data.church.id)) > (data.iat || 0)) return null
  return {
    allowed: true,
    admin: true,
    email: data.email,
    iat: data.iat || 0,
    legal: data.legal || null,
    ...(data.church ? { church: data.church, plan: data.plan, features: data.features, limits: data.limits, subscription: data.subscription } : {})
  }
}

const NEON_DOWN = 'No se pudo contactar la base de datos. Intenta de nuevo en unos segundos.'

async function access(req, env) {
  const jwt = (req.headers.get('authorization') || '').replace(/^Bearer /, '')
  if (!jwt) return null
  if (jwt.startsWith('gps.')) return panelAccess(env, jwt).catch(() => null)
  const now = Date.now()
  const hit = accessCache.get(jwt)
  if (hit && hit.until > now) return hit.access
  // Neon puede fallar un momento (al despertar o por un error pasajero): se reintenta, y si sigue fallando
  // se distingue «la cuenta no tiene acceso» (401/403) de «la base no respondió» ({down}), que no cierra la sesión.
  let r = null
  let text = ''
  for (let i = 0; i < 3; i++) {
    try {
      r = await fetch(`${env.DATA_API_URL}/rpc/gosen_my_access`, {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
        body: '{}'
      })
      text = await r.text()
    } catch (err) {
      r = null
      text = String(err?.message || err)
    }
    if (r?.ok) break
    // Para diagnosticar (sin el token): qué respondió Neon.
    console.log(`neon gosen_my_access ${r ? r.status : 'sin conexión'} (intento ${i + 1}): ${text.slice(0, 300)}`)
    if (i < 2) await new Promise((res) => setTimeout(res, 350 * (i + 1)))
  }
  if (!r?.ok) return r && (r.status === 401 || r.status === 403) ? null : { down: true }
  let a = null
  try {
    a = JSON.parse(text)
  } catch {
    return { down: true }
  }
  const ok = a && a.allowed ? a : null
  const exp = jwtExpiry(jwt)
  if (ok && exp > now) {
    if (accessCache.size > 500) for (const [k, v] of accessCache) if (v.until <= now || accessCache.size > 400) accessCache.delete(k)
    accessCache.set(jwt, { access: ok, until: Math.min(now + ACCESS_TTL_MS, exp) })
  }
  return ok
}

/** Secciones que marca el admin (Intro, Verso, Coro…): validadas antes de guardarlas en la ficha. */
function normalizeSections(raw) {
  if (raw === null) return null
  if (!Array.isArray(raw) || raw.length > 64) throw new Error('Las secciones no son válidas.')
  const out = []
  for (const s of raw) {
    const ok =
      s &&
      typeof s.id === 'string' &&
      s.id.length <= 64 &&
      typeof s.label === 'string' &&
      s.label.trim() &&
      s.label.length <= 40 &&
      typeof s.time === 'number' &&
      Number.isFinite(s.time) &&
      s.time >= 0 &&
      s.time < 36000 &&
      (s.end === undefined || (typeof s.end === 'number' && Number.isFinite(s.end) && s.end > s.time && s.end < 36000))
    if (!ok) throw new Error('Las secciones no son válidas.')
    out.push({ id: s.id, label: s.label.trim(), time: Math.round(s.time * 100) / 100, ...(s.end !== undefined ? { end: Math.round(s.end * 100) / 100 } : {}) })
  }
  return out.sort((a, b) => a.time - b.time)
}

async function jwtFromCookies(env, cookies) {
  const t = await fetch(`${env.AUTH_URL}/token`, { headers: { cookie: cookies, origin: new URL(env.AUTH_URL).origin } })
  return t.ok ? (await t.json()).token || null : null
}

async function login(req, env) {
  const { email, password } = await req.json()
  const r = await fetch(`${env.AUTH_URL}/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: new URL(env.AUTH_URL).origin },
    body: JSON.stringify({ email: String(email).trim().toLowerCase(), password })
  })
  if (r.status === 401) return json({ error: 'Correo o contraseña incorrectos.' }, 401)
  if (!r.ok) return json({ error: `No se pudo iniciar sesión (${r.status}).` }, 502)
  const cookies = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
  const jwt = r.headers.get('set-auth-jwt') || (await jwtFromCookies(env, cookies))
  return jwt ? json({ jwt, cookies }) : json({ error: 'No se pudo iniciar sesión.' }, 502)
}

/**
 * La app de iPhone (Safari) no puede hablar directamente con Neon por CORS: el Worker hace de puente,
 * solo hacia los dominios de Neon configurados y solo con las cabeceras que usa la app. Responde con
 * la misma forma que el puente de red de escritorio (status, setCookies, headers, body).
 */
const PROXY_HEADERS = new Set(['content-type', 'cookie', 'authorization', 'origin', 'accept', 'prefer'])
async function proxy(req, env) {
  const fail = (status, message) => json({ status, setCookies: [], headers: {}, body: JSON.stringify({ message }) })
  let input
  try {
    const text = await req.text()
    if (text.length > 64 * 1024) return fail(413, 'Petición demasiado grande')
    input = JSON.parse(text)
  } catch {
    return fail(400, 'Petición no válida')
  }
  let url
  try {
    url = new URL(String(input?.url))
  } catch {
    return fail(400, 'URL inválida')
  }
  const allowed = [new URL(env.AUTH_URL).origin, new URL(env.DATA_API_URL).origin]
  if (url.protocol !== 'https:' || !allowed.includes(url.origin)) return fail(403, 'Servidor no permitido')
  const method = ['GET', 'POST', 'DELETE', 'PATCH'].includes(input.method) ? input.method : 'GET'
  const headers = {}
  for (const [k, v] of Object.entries(input.headers ?? {})) if (PROXY_HEADERS.has(k.toLowerCase()) && typeof v === 'string') headers[k] = v
  try {
    const r = await fetch(url, { method, headers, body: method === 'GET' ? undefined : input.body })
    const out = {}
    for (const k of ['content-type', 'set-auth-jwt', 'set-auth-token']) {
      const v = r.headers.get(k)
      if (v) out[k] = v
    }
    return json({ status: r.status, setCookies: r.headers.getSetCookie(), headers: out, body: await r.text() })
  } catch {
    return json({ status: 0, setCookies: [], headers: {}, body: '' })
  }
}

const COVERS = 'covers/'
const MAX_COVER_BYTES = 2 * 1024 * 1024
/** Objetos del bucket que no son canciones. */
const BRANDING = 'branding/'
const isAuxiliary = (key) => [COVERS, METADATA, INDEX, TRACK_FILES, SYSTEM, SERVICES, BRANDING].some((prefix) => key.startsWith(prefix)) || /^c\/[^/]+\/services\//.test(key)

/**
 * Canciones de UNA iglesia; `size` incluye ZIP, pistas sueltas, portada y ficha. La interna recorre el
 * bucket (sus claves están en la raíz) y deja fuera las de las demás (`c/…`); las otras, solo sus prefijos.
 */
async function listAll(env, church = INTERNAL) {
  const items = []
  const covers = new Map()
  const metadata = new Map()
  const extraBytes = new Map()
  const internal = church === INTERNAL
  const own = songPrefix(church)
  const prefixes = internal ? [undefined] : [own, COVERS + own, METADATA + own, TRACK_FILES + own]
  for (const prefix of prefixes) {
    let cursor
    do {
      const page = await env.TRACKS.list({ prefix, cursor, include: ['customMetadata'] })
      for (const o of page.objects) {
        if (o.key.startsWith(COVERS)) covers.set(o.key.slice(COVERS.length), o)
        else if (o.key.startsWith(METADATA)) {
          const data = o.customMetadata?.data
          metadata.set(o.key.slice(METADATA.length), { data: data ? JSON.parse(data) : {}, size: o.size, etag: o.etag })
        } else if (o.key.startsWith(TRACK_FILES)) {
          const song = trackSongKey(o.key)
          extraBytes.set(song, (extraBytes.get(song) || 0) + o.size)
        } else if (!isAuxiliary(o.key) && (internal ? !o.key.startsWith(CHURCH_PREFIX) : o.key.startsWith(own))) {
          items.push({ key: o.key, name: o.customMetadata?.name || o.key, size: o.size, uploaded: o.uploaded, etag: o.etag })
        }
      }
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
  }
  for (const it of items) {
    const cover = covers.get(it.key)
    const sidecar = metadata.get(it.key)
    const data = sidecar?.data
    it.cover = !!cover
    it.coverUpdated = cover?.uploaded?.toISOString() || null
    it.size += (cover?.size || 0) + (sidecar?.size || 0) + (extraBytes.get(it.key) || 0)
    it.hasMetadata = !!sidecar
    it.title = data?.title ?? null
    it.artist = data?.artist ?? null
    it.duration = data?.duration ?? null
    it.bpm = data?.bpm ?? null
    it.keySignature = data?.key ?? null
    it.timeSignature = data?.timeSignature ?? null
    it.chartRev = data?.chartRev ?? null
    // Cambia si cambia el ZIP o la ficha (datos o pistas): la app solo vuelve a mirar entonces.
    it.rev = `${it.etag}:${sidecar?.etag ?? '-'}`
    delete it.etag
  }
  return items
}

/**
 * Canciones demo de una prueba gratuita (claves de la iglesia interna), con la misma forma que el catálogo y
 * marcadas `demo`: la app las muestra y las toca, pero son de solo lectura. No cuentan en el espacio de la
 * iglesia en prueba.
 */
async function demoItems(env, keys) {
  const items = []
  for (const key of keys) {
    if (!churchOfSongKey(key) || isAuxiliary(key)) continue
    const head = await env.TRACKS.head(key)
    if (!head) continue
    const [sidecar, cover] = await Promise.all([env.TRACKS.head(METADATA + key), env.TRACKS.head(COVERS + key)])
    let data = {}
    try {
      data = sidecar?.customMetadata?.data ? JSON.parse(sidecar.customMetadata.data) : {}
    } catch {
      data = {}
    }
    items.push({
      key,
      name: head.customMetadata?.name || key,
      size: head.size + (cover?.size || 0) + (sidecar?.size || 0),
      uploaded: head.uploaded,
      cover: !!cover,
      coverUpdated: cover?.uploaded?.toISOString?.() || null,
      hasMetadata: !!sidecar,
      title: data.title ?? null,
      artist: data.artist ?? null,
      duration: data.duration ?? null,
      bpm: data.bpm ?? null,
      keySignature: data.key ?? null,
      timeSignature: data.timeSignature ?? null,
      chartRev: data.chartRev ?? null,
      rev: `${head.etag}:${sidecar?.etag ?? '-'}`,
      demo: true
    })
  }
  return items
}

// --- Espacio usado por iglesia (cuotas) -------------------------------------------------------------------
const usageCache = new Map()

/** Bytes de todos los objetos con un prefijo. */
async function prefixBytes(env, prefix) {
  let bytes = 0
  let cursor
  do {
    const page = await env.TRACKS.list({ prefix, cursor })
    for (const o of page.objects) bytes += o.size
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return bytes
}

/** Lo que ocupa una iglesia: canciones (con pistas, portadas y fichas), servicios y logo. 60 s en memoria. */
export async function churchUsage(env, church, fresh = false) {
  const hit = usageCache.get(church)
  if (!fresh && hit && hit.until > Date.now()) return hit.value
  const items = await listAll(env, church)
  const extra = (await prefixBytes(env, servicesPrefix(church))) + (await prefixBytes(env, brandingPrefix(church)))
  const value = { bytes: items.reduce((s, o) => s + o.size, 0) + extra, songs: items.length, items }
  usageCache.set(church, { value, until: Date.now() + 60_000 })
  return value
}
export const forgetUsage = (church) => usageCache.delete(church)

// --- Registro de acciones sobre el contenido (R2, de solo agregar por la API) --------------------------------
// Las acciones de cuentas, planes y pagos quedan en Neon (gosen_audit_log). Las del contenido (subir, borrar,
// descargar…) las registra el Worker aquí, porque las hace también con la sesión del panel.
export const CONTENT_LOG = SYSTEM + 'audit/'

export async function contentLog(env, me, church, action, target, details = null) {
  try {
    const at = new Date().toISOString()
    const data = JSON.stringify({ at, actor: me?.email ?? null, role: me?.admin ? 'admin' : 'integrante', church, action, target: String(target ?? '').slice(0, 300), details })
    await env.TRACKS.put(`${CONTENT_LOG}${church}/${at.slice(0, 7)}/${at}-${crypto.randomUUID()}.json`, data, {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { data: data.slice(0, 1800) }
    })
  } catch {
    // el registro no debe frenar la acción
  }
}

/** Las últimas acciones de contenido (de una iglesia o de todas), más nuevas primero. */
export async function readContentLog(env, church = null, limit = 300) {
  const out = []
  let cursor
  do {
    const page = await env.TRACKS.list({ prefix: CONTENT_LOG + (church ? `${church}/` : ''), cursor, include: ['customMetadata'] })
    for (const o of page.objects) {
      try {
        out.push(JSON.parse(o.customMetadata?.data || '{}'))
      } catch {
        // registro dañado: se ignora
      }
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor && out.length < 5000)
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, limit)
}

// --- Cambios de plan o estado: invalidan las sesiones del panel abiertas antes ---------------------------------
const EPOCH = SYSTEM + 'church-epoch/'
const epochCache = new Map()
async function churchEpoch(env, church) {
  const hit = epochCache.get(church)
  if (hit && hit.until > Date.now()) return hit.at
  const [one, all] = await Promise.all([env.TRACKS.head(EPOCH + church), env.TRACKS.head(EPOCH + '_all')])
  const at = Math.max(Number(one?.customMetadata?.at || 0), Number(all?.customMetadata?.at || 0))
  epochCache.set(church, { at, until: Date.now() + 30_000 })
  return at
}
export async function bumpEpoch(env, church = '_all') {
  await env.TRACKS.put(EPOCH + church, '', { customMetadata: { at: String(Date.now()) } })
  epochCache.clear()
}

function normalizeMetadata(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('La ficha no es válida.')
  const text = (value, label, max) => {
    if (value == null || value === '') return null
    if (typeof value !== 'string' || value.trim().length > max) throw new Error(`${label} no es válido.`)
    return value.trim() || null
  }
  const number = (value, label, min, max) => {
    if (value == null || value === '') return null
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      throw new Error(`${label} debe estar entre ${min} y ${max}.`)
    }
    return value
  }
  const timeSignature = raw.timeSignature
  let signature = null
  if (timeSignature != null) {
    const denominators = [1, 2, 4, 8, 16]
    if (
      typeof timeSignature !== 'object' ||
      !Number.isInteger(timeSignature.num) ||
      timeSignature.num < 1 ||
      timeSignature.num > 12 ||
      !denominators.includes(timeSignature.den)
    ) {
      throw new Error('El compás debe tener un numerador de 1 a 12 y denominador 1, 2, 4, 8 o 16.')
    }
    signature = { num: timeSignature.num, den: timeSignature.den }
  }
  return {
    title: text(raw.title, 'El nombre', 160),
    artist: text(raw.artist, 'El artista', 160),
    duration: number(raw.duration, 'La duración', 0, 86400),
    bpm: number(raw.bpm, 'El tempo', 20, 400),
    key: text(raw.key, 'La tonalidad', 32),
    timeSignature: signature
  }
}

/** Descarga de un ZIP o pista suelta, completa o por rango ("bytes=a-b"), con su ETag. */
async function serveFile(req, env, key) {
  // La clave de las sesiones del panel no se descarga nunca.
  if (key.startsWith(SYSTEM)) return json({ error: 'No existe' }, 404)
  const head = await env.TRACKS.head(key)
  if (!head) return json({ error: 'No existe' }, 404)
  const base = { ...CORS, 'accept-ranges': 'bytes', etag: head.httpEtag }
  if (req.headers.get('if-none-match') === head.httpEtag) return new Response(null, { status: 304, headers: base })
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range') || '')
  if (range) {
    const start = Number(range[1])
    const end = range[2] ? Math.min(Number(range[2]), head.size - 1) : head.size - 1
    if (start > end || start >= head.size) {
      return new Response(null, { status: 416, headers: { ...base, 'content-range': `bytes */${head.size}` } })
    }
    const obj = await env.TRACKS.get(key, { range: { offset: start, length: end - start + 1 } })
    return new Response(obj.body, {
      status: 206,
      headers: {
        ...base,
        'content-type': 'application/octet-stream',
        'content-length': String(end - start + 1),
        'content-range': `bytes ${start}-${end}/${head.size}`
      }
    })
  }
  const obj = await env.TRACKS.get(key)
  return new Response(obj.body, {
    headers: { ...base, 'content-type': isAudioFile(key) ? 'application/octet-stream' : 'application/zip', 'content-length': String(head.size) }
  })
}

// --- Descargas desde la web (solo administradores) -------------------------------------------------
// Los multitracks se compran con licencia para la iglesia: solo un admin, con los términos y la
// privacidad vigentes aceptados, pide enlaces; cada enlace es firmado, de un archivo y dura 5 minutos.

const safeName = (s) =>
  String(s || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'multitrack'

async function downloadLinks(env, key, me, bearer) {
  // Solo canciones (ZIP) de la iglesia de la sesión, nunca fichas, portadas, servicios ni claves del sistema.
  const church = churchOf(me)
  const own = songPrefix(church)
  if (!key || keyOwner(key) !== church || !key.startsWith(own) || key.slice(own.length).includes('/') || isAuxiliary(key) || !/\.zip$/i.test(key)) {
    return json({ error: 'No existe' }, 404)
  }
  if (!can(me, 'biblioteca')) return json({ error: planMessage(me, 'biblioteca'), code: 'plan' }, 403)
  const head = await env.TRACKS.head(key)
  if (!head) return json({ error: 'No existe' }, 404)
  let consentOk
  if (bearer.startsWith('gps.')) consentOk = await claimsCurrent(env, me.legal, me.email, me.iat)
  else {
    const st = await consentState(env, bearer)
    // Si Neon no respondió, es un error de conexión (no una aceptación que falte).
    if (st.code === 'neon') return json({ error: st.error, code: 'neon' }, st.status === 401 ? 401 : 503)
    consentOk = st.ok
  }
  if (!consentOk) {
    return json({ error: 'Para descargar, acepta los términos y la política de privacidad vigentes (vuelve a entrar al panel).', code: 'consent-required' }, 428)
  }
  const sheet = await readSheet(env.TRACKS, key)
  const doc = sheet?.doc ?? {}
  const base = safeName(doc.title ? `${doc.title}${doc.artist ? ` - ${doc.artist}` : ''}` : (head.customMetadata?.name || key).replace(/\.zip$/i, ''))
  const exp = Date.now() + DOWNLOAD_LINK_MS
  const files = [{ label: 'Multitrack (ZIP original)', key, name: `${base}.zip`, size: head.size }]
  // Pistas que el admin reemplazó después de subir el ZIP: el ZIP original no las tiene.
  for (const t of Array.isArray(doc.tracks) ? doc.tracks : []) {
    const obj = t?.source && typeof t.source === 'object' ? t.source.object : null
    if (typeof obj !== 'string' || !obj.startsWith(TRACK_FILES)) continue
    const ext = (/\.[a-z0-9]{2,5}$/i.exec(obj) || [''])[0]
    files.push({ label: `Pista reemplazada: ${t.name || 'pista'}`, key: obj, name: `${base} - ${safeName(t.name)}${ext}`, size: t.source.size ?? null })
  }
  const out = []
  for (const f of files) {
    const token = await signToken(env, 'gdl', { t: 'dl', k: f.key, n: f.name, e: me.email || null, exp })
    out.push({ label: f.label, name: f.name, size: f.size, url: `/api/dl/${token}` })
  }
  await contentLog(env, me, church, 'cancion.descargada', key, { archivos: files.length })
  return json({ files: out, expires: exp })
}

/** Entrega un archivo con un enlace firmado vigente. */
async function downloadFile(env, token) {
  const data = await verifyToken(env, token, 'gdl')
  if (!data || data.t !== 'dl' || typeof data.k !== 'string') return json({ error: 'El enlace de descarga no es válido o ya venció. Pide otro desde el panel.' }, 403)
  if (data.k.startsWith(SYSTEM)) return json({ error: 'No existe' }, 404)
  const obj = await env.TRACKS.get(data.k)
  if (!obj) return json({ error: 'No existe' }, 404)
  const name = safeName(data.n)
  const ascii = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'")
  return new Response(obj.body, {
    headers: {
      'content-type': /\.zip$/i.test(name) ? 'application/zip' : 'application/octet-stream',
      'content-length': String(obj.size),
      'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff'
    }
  })
}

/** Ficha para guardar: los datos de la canción nuevos, conservando sus pistas. */
async function saveSongFields(env, key, fields) {
  const sheet = await readSheet(env.TRACKS, key)
  const doc = { ...(sheet?.doc ?? {}), ...fields }
  if (Object.values(songFields(doc)).every((value) => value === null) && !doc.tracks) {
    await env.TRACKS.delete(METADATA + key)
  } else {
    await writeSheet(env.TRACKS, key, doc)
  }
}

export { LiveRoom } from './live.js'
export { RehearsalRoom } from './rehearsal.js'
export { Limiter } from './limiter.js'

const MAX_CHART_TEXT = 60000

/** Letra con acordes validada ({ text, notes }) o null si quedó vacía. */
function cleanChart(body, who) {
  const text = typeof body?.text === 'string' ? body.text.replace(/\r\n?/g, '\n') : ''
  const notes = typeof body?.notes === 'string' ? body.notes.trim() : ''
  if (text.length > MAX_CHART_TEXT) throw new Error('La letra es demasiado larga.')
  if (notes.length > 4000) throw new Error('Las notas son demasiado largas.')
  if (!text.trim() && !notes) return null
  return { text, ...(notes ? { notes } : {}), updatedAt: new Date().toISOString(), by: who?.email ?? null }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    const p = url.pathname
    const q = (k) => url.searchParams.get(k)
    if (req.method === 'OPTIONS') return new Response(null, { headers: { ...CORS, 'access-control-allow-methods': 'GET,POST,PUT,DELETE' } })
    // Página pública (presentación con demostraciones) y, en /admin, el panel de canciones.
    if (p === '/') return new Response(LANDING_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' } })
    if (p === '/admin' || p === '/admin/') return new Response(ADMIN_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (p === '/superadmin' || p === '/superadmin/') return new Response(SUPERADMIN_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY' } })
    // Enlace de invitación: el código va después de «#» (no llega al servidor ni a sus registros).
    if (p === '/unirse' || p === '/unirse/') return new Response(JOIN_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer' } })
    if (p === '/logo.png') return new Response(LOGO, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' } })
    // Contratar un plan o activar la prueba gratuita (el código de prueba va después de «#»).
    if (p === '/contratar' || p === '/contratar/') {
      return new Response(CONTRATAR_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' } })
    }
    // Documentos legales (públicos), preferencias de privacidad de la web y su estado.
    const legal = await legalPage(p, env)
    if (legal) return legal
    if (p === '/web/privacidad.js') return new Response(PRIVACY_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600' } })
    if (p === '/api/legal' && req.method === 'GET') return json(await legalSummary(env))
    if (p.startsWith('/api/dl/') && req.method === 'GET') return downloadFile(env, decodeURIComponent(p.slice('/api/dl/'.length)))
    if (p === '/api/login' && req.method === 'POST') return (await overLimit(env, req, 'login')) || login(req, env)
    if (p === '/api/proxy' && req.method === 'POST') return (await overLimit(env, req, 'auth')) || proxy(req, env)
    if (p === '/api/categories') return json({ categories: CATEGORIES, families: FAMILIES })
    // Versiones de la app (públicas): la última publicada y su descarga por plataforma.
    if (p === '/api/app/latest' && req.method === 'GET') {
      const latest = await latestRelease(env)
      if (!latest) return json({ error: 'Todavía no hay una versión publicada.' }, 404)
      const r = json(latest)
      r.headers.set('cache-control', 'public, max-age=300')
      return r
    }
    const dl = /^\/descargar\/(windows|mac|android|iphone)\/?$/.exec(p)
    if (dl && req.method === 'GET') return downloadRedirect(dl[1], env)
    // Planes y precios para la página principal (públicos: sin datos de ninguna iglesia).
    if (p === '/api/plans' && req.method === 'GET') {
      const r = json(await publicPlans(env))
      r.headers.set('cache-control', 'public, max-age=300')
      return r
    }
    // Nombre y categoría sugeridos para un archivo (mismas reglas que al migrar un ZIP).
    if (p === '/api/guess') return json(guessTrack(q('file') || ''))
    if (p === '/api/refresh' && req.method === 'POST') {
      const limited = await overLimit(env, req, 'refresh')
      if (limited) return limited
      const { cookies } = await req.json().catch(() => ({}))
      const jwt = cookies ? await jwtFromCookies(env, String(cookies)) : null
      return jwt ? json({ jwt }) : json({ error: 'Sesión caducada' }, 401)
    }

    // Control en vivo PC ↔ celular (WebSocket; el navegador no puede mandar cabeceras al abrirlo, así que
    // el JWT va en la dirección). Una sala por IGLESIA para sus administradores y su equipo de consola
    // (función «Consola»): el operador maneja desde su celular el PC de consola aunque ese PC tenga
    // abierta otra cuenta (p. ej. la del administrador). Los músicos no entran.
    if (p === '/api/live') {
      const token = q('token') || ''
      if (!token) return json({ error: 'Inicia sesión' }, 401)
      const who = await access(new Request(req.url, { headers: { authorization: `Bearer ${token}` } }), env)
      if (!who) return json({ error: 'Inicia sesión' }, 401)
      if (who.down) return json({ error: NEON_DOWN, code: 'neon' }, 503)
      if (!who.admin && who.tag !== 'consola') return json({ error: 'Solo el administrador y el equipo de consola' }, 403)
      if (!env.LIVE) return json({ error: 'El control en vivo no está activado en la nube' }, 503)
      const room = env.LIVE.get(env.LIVE.idFromName(who.church?.id ? `iglesia:${who.church.id}` : String(who.email || token.split('.')[1] || 'admin')))
      return room.fetch(req)
    }

    // Modo ensayo múltiple: una sala para todo el equipo. Publica solo el admin; los demás siguen.
    if (p === '/api/ensayo') {
      const token = q('token') || ''
      if (!token) return json({ error: 'Inicia sesión' }, 401)
      const who = await access(new Request(req.url, { headers: { authorization: `Bearer ${token}` } }), env)
      if (!who) return json({ error: 'Inicia sesión' }, 401)
      if (who.down) return json({ error: NEON_DOWN, code: 'neon' }, 503)
      if (!env.REHEARSAL) return json({ error: 'El modo ensayo no está activado en la nube' }, 503)
      if (!can(who, 'ensayo_multiple')) return json({ error: planMessage(who, 'ensayo_multiple'), code: 'plan' }, 403)
      // Una sala por iglesia: los ensayos de una no se ven en otra.
      const church = churchOf(who)
      const room = env.REHEARSAL.get(env.REHEARSAL.idFromName(church === INTERNAL ? 'ensayo' : `ensayo:${church}`))
      const headers = new Headers(req.headers)
      // El rol lo decide el Worker (comprobado con Neon), nunca el cliente.
      headers.set('x-gosen-role', who.admin ? 'admin' : 'member')
      return room.fetch(new Request(req, { headers }))
    }

    // Cobro (configuración para el navegador y avisos de Openpay) y registro por la web: sin sesión.
    const billingPub = await billingPublic(req, env, p, json)
    if (billingPub) return billingPub
    const signup = await signupApi(req, env, p, json, overLimit)
    if (signup) return signup

    // Superadmin (sus propias comprobaciones: cuenta de Neon + sesión de 2FA en la base).
    if (p.startsWith('/api/sa/')) {
      return superadminApi(req, env, p, { json, overLimit, churchUsage, contentLog, readContentLog, bumpEpoch, forgetUsage, listSongs: (church) => listAll(env, church) })
    }

    const me = await access(req, env)
    if (!me) return json({ error: 'Sin acceso' }, 401)
    if (me.down) return json({ error: NEON_DOWN, code: 'neon' }, 503)
    const bearer = (req.headers.get('authorization') || '').replace(/^Bearer /, '')
    const church = churchOf(me)
    /** ¿Esta clave es de la iglesia de la sesión? (si no, se responde como si no existiera) */
    const owns = (key) => keyOwner(key) === church
    /** Para leer (no para cambiar): lo propio o una canción demo de la prueba gratuita. */
    const canRead = (key) => owns(key) || !!demoSongOf(me, key)
    const planError = (feature) => json({ error: planMessage(me, feature), code: 'plan', feature }, 403)

    // Cobro con la sesión de la cuenta: contratar, «Mi suscripción» y cancelar la renovación.
    if (p.startsWith('/api/billing/')) {
      if (p === '/api/billing/checkout') {
        const limited = await overLimit(env, req, 'checkout')
        if (limited) return limited
      }
      const res = await billingApi(req, env, p, me, bearer, json)
      if (res) return res
    }

    // Panel de la iglesia: perfil, logo, integrantes, invitaciones, suscripción, almacenamiento y 2FA.
    if (p.startsWith('/api/church') || p.startsWith('/api/2fa') || p === '/api/sessions/others') {
      const res = await churchApi(req, env, p, me, bearer, { json, overLimit, churchUsage, contentLog, readContentLog, forgetUsage })
      if (res) return res
    }

    // Aceptaciones de términos y privacidad (con la sesión de Neon de la cuenta).
    const legalRes = await legalApi(req, env, p, bearer, me, json)
    if (legalRes) return legalRes

    // Servicios: los lee todo el equipo; los crea, cambia y borra el admin.
    if (p === '/api/services' && req.method === 'GET') {
      if (!can(me, 'repertorios')) return planError('repertorios')
      return json(await listServices(env.TRACKS, servicesPrefix(church)))
    }
    if (p.startsWith('/api/services/')) {
      if (!can(me, 'repertorios')) return planError('repertorios')
      const id = decodeURIComponent(p.slice('/api/services/'.length))
      if (!isServiceId(id)) return json({ error: 'Servicio no válido' }, 400)
      // POST = PUT (la app de escritorio solo manda GET, POST, DELETE y PATCH).
      if (req.method !== 'PUT' && req.method !== 'POST' && req.method !== 'DELETE') return json({ error: 'Método no permitido' }, 405)
      if (!me.admin) return json({ error: 'Solo el administrador gestiona los servicios' }, 403)
      if (req.method === 'DELETE') {
        await deleteService(env.TRACKS, id, servicesPrefix(church))
        return json({ ok: true })
      }
      let doc
      try {
        doc = normalizeService(await req.json(), id, me)
      } catch (err) {
        return json({ error: err.message || 'Servicio no válido' }, 400)
      }
      // Asignar músicos y cantantes es del plan Equipo en adelante (lo comprueba el servidor).
      if (doc.members?.length && !can(me, 'asignacion_integrantes')) return planError('asignacion_integrantes')
      const r = await putService(env.TRACKS, doc, servicesPrefix(church))
      return r.conflict ? json({ error: 'Hay una versión más nueva de este servicio', current: r.conflict }, 409) : json(r.service)
    }

    // Letra y acordes: la lee todo el equipo; la escribe el admin. Vive en la ficha de la canción.
    if (p.startsWith('/api/chart/')) {
      const key = decodeURIComponent(p.slice('/api/chart/'.length))
      if (!key || isAuxiliary(key)) return json({ error: 'Canción no válida' }, 400)
      if (!owns(key) && !(req.method === 'GET' && demoSongOf(me, key))) return json({ error: 'Sin letra' }, 404)
      if (!can(me, 'letras_acordes')) return planError('letras_acordes')
      if (req.method === 'GET') {
        const sheet = await readSheet(env.TRACKS, key)
        return sheet?.doc.chart ? json(sheet.doc.chart) : json({ error: 'Sin letra' }, 404)
      }
      if (req.method !== 'PUT' && req.method !== 'POST') return json({ error: 'Método no permitido' }, 405)
      if (!me.admin) return json({ error: 'Solo el administrador edita la letra y los acordes' }, 403)
      if (!(await env.TRACKS.head(key))) return json({ error: 'Ese multitrack no existe' }, 404)
      let chart
      try {
        chart = cleanChart(await req.json(), me)
      } catch (err) {
        return json({ error: err.message || 'Letra no válida' }, 400)
      }
      const sheet = await readSheet(env.TRACKS, key)
      const doc = { ...(sheet?.doc ?? {}) }
      if (chart) doc.chart = chart
      else delete doc.chart
      await writeSheet(env.TRACKS, key, doc)
      return json(chart ?? { text: '', updatedAt: null })
    }

    // Sesión del panel de 2 horas (solo admin; se pide con la sesión de Neon o con otra del panel).
    if (p === '/api/panel-session' && req.method === 'POST') {
      if (!me.admin) return json({ error: 'Solo el administrador' }, 403)
      // Solo con la sesión de Neon: una sesión del panel no se renueva sola (como mucho dura 2 horas).
      if ((req.headers.get('authorization') || '').startsWith('Bearer gps.')) return json({ error: 'Inicia sesión otra vez' }, 401)
      const limited = await overLimit(env, req, 'panel')
      if (limited) return limited
      // Verificación en dos pasos: si la cuenta la activó (recomendada para administradores), se pide aquí.
      const twofa = await neonRpc(env, bearer, 'gosen_2fa_status')
      // Si no se pudo saber (y no es que falte la actualización v37), no se abre el panel sin comprobarlo.
      if (twofa.error) return json({ error: 'No se pudo comprobar la verificación en dos pasos. Intenta de nuevo.', code: '2fa-unknown' }, 503)
      if (twofa.data?.enabled) {
        const code = (req.headers.get('x-gosen-totp') || '').trim()
        if (!code) return json({ error: 'Escribe el código de tu app de autenticación.', code: '2fa-required' }, 401)
        const v = await neonRpc(env, bearer, 'gosen_2fa_verify', { p_code: code })
        if (!v.data?.ok) {
          return json({ error: v.data?.result === 'bloqueado' ? 'Demasiados intentos. Espera unos minutos.' : 'El código no es correcto.', code: '2fa-bad' }, 401)
        }
      }
      // Con los documentos en vigor, el panel se usa tras aceptar términos y privacidad (se valida aquí).
      const consent = await consentState(env, bearer)
      // Si Neon no respondió (p. ej. al despertar), no se piden de nuevo las aceptaciones: es un error de conexión.
      if (consent.code === 'neon') return json({ error: consent.error, code: 'neon' }, consent.status === 401 ? 401 : 503)
      if (!consent.ok) {
        return json({ error: consent.error || 'Para usar el panel, acepta los términos y la política de privacidad vigentes.', code: consent.code || 'consent-required', documents: consent.documents }, 428)
      }
      return json(await issuePanelSession(env, me, consent.active ? consent.claims : null))
    }
    if (p === '/api/me')
      return json(me.admin ? { ...me, maxTotalBytes: Number(env.MAX_TOTAL_BYTES), maxFileBytes: Number(env.MAX_FILE_BYTES) } : me)
    if (p === '/api/tracks') {
      // Prueba terminada: el catálogo queda vacío, así la app quita de los equipos las canciones demo (y las
      // copias locales de lo subido en la prueba; en la nube se conserva y vuelve al contratar).
      if (me.subscription?.state === 'prueba_vencida') return json([])
      if (!can(me, 'biblioteca')) return planError('biblioteca')
      const own = await listAll(env, church)
      const demos = Array.isArray(me.demos) && me.demos.length ? await demoItems(env, me.demos.filter((k) => demoSongOf(me, k))) : []
      return json([...own, ...demos])
    }

    if (p.startsWith('/api/song/') && req.method === 'GET') {
      if (!canRead(decodeURIComponent(p.slice(10)))) return json({ error: 'No existe' }, 404)
      if (!can(me, 'biblioteca')) return planError('biblioteca')
      try {
        const manifest = await songManifest(env.TRACKS, decodeURIComponent(p.slice(10)))
        return manifest ? json(manifest) : json({ error: 'No existe' }, 404)
      } catch (err) {
        return json({ error: err.message || 'No se pudo leer la canción.' }, 422)
      }
    }

    if (p.startsWith('/api/file/') && req.method === 'GET') {
      if (!canRead(decodeURIComponent(p.slice(10)))) return json({ error: 'No existe' }, 404)
      if (!can(me, 'biblioteca')) return planError('biblioteca')
      return serveFile(req, env, decodeURIComponent(p.slice(10)))
    }

    if (p.startsWith('/api/cover/') && req.method === 'GET') {
      if (!canRead(decodeURIComponent(p.slice(11)))) return json({ error: 'Sin portada' }, 404)
      const obj = await env.TRACKS.get(COVERS + decodeURIComponent(p.slice(11)))
      if (!obj) return json({ error: 'Sin portada' }, 404)
      return new Response(obj.body, {
        headers: { ...CORS, 'content-type': obj.httpMetadata?.contentType || 'image/jpeg', 'cache-control': 'private, max-age=300' }
      })
    }

    if (!me.admin) return json({ error: 'Solo el administrador' }, 403)
    if (!can(me, 'biblioteca')) return planError('biblioteca')
    // Toda canción que se toque desde aquí debe ser de la iglesia del admin.
    for (const prefix of ['/api/detected/', '/api/optimized/', '/api/migrate-metadata/', '/api/metadata/', '/api/file/', '/api/cover/', '/api/song/']) {
      if (p.startsWith(prefix)) {
        const key = decodeURIComponent(p.slice(prefix.length)).replace(/\/tracks$/, '')
        if (!owns(key)) return json({ error: 'Ese multitrack no existe' }, 404)
      }
    }
    for (const k of ['song', 'key']) {
      if (q(k) !== null && !owns(q(k))) return json({ error: 'Ese multitrack no existe' }, 404)
    }

    if (p.startsWith('/api/download/') && req.method === 'POST') return downloadLinks(env, decodeURIComponent(p.slice('/api/download/'.length)), me, bearer)

    // Lo que la app detecta al analizar el audio (tempo y duración) y las secciones que marca el admin.
    if (p.startsWith('/api/detected/') && req.method === 'POST') {
      const key = decodeURIComponent(p.slice(14))
      if (!(await env.TRACKS.head(key))) return json({ error: 'Ese multitrack no existe' }, 404)
      const body = await req.json().catch(() => ({}))
      let detected
      try {
        const n = normalizeMetadata({ bpm: body.bpm ?? null, duration: body.duration ?? null })
        detected = { bpm: n.bpm, duration: n.duration }
        if (body.sections !== undefined) detected.sections = normalizeSections(body.sections)
      } catch (err) {
        return json({ error: err.message }, 400)
      }
      const sheet = await readSheet(env.TRACKS, key)
      const doc = sheet?.doc ?? {}
      if (doc.bpm === detected.bpm && doc.duration === detected.duration && (!('sections' in detected) || JSON.stringify(doc.sections ?? null) === JSON.stringify(detected.sections))) {
        return json({ ok: true })
      }
      await writeSheet(env.TRACKS, key, { ...doc, ...detected })
      return json({ ok: true })
    }

    // Versión AAC (M4A) de una pista, hecha por la app del admin a partir del WAV maestro.
    if (p.startsWith('/api/optimized/') && req.method === 'POST') {
      const key = decodeURIComponent(p.slice(15))
      if (isAuxiliary(key) || !(await env.TRACKS.head(key))) return json({ error: 'Ese multitrack no existe' }, 404)
      const b = await req.json().catch(() => ({}))
      const a = b.aac ?? {}
      const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max
      const valid =
        typeof b.track === 'string' &&
        typeof b.file === 'string' &&
        b.file.startsWith(trackPrefix(key)) &&
        /\.m4a$/i.test(b.file) &&
        int(b.size, 1, Number(env.MAX_FILE_BYTES)) &&
        typeof b.sha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(b.sha256) &&
        typeof b.source === 'string' &&
        int(a.frames, 1, 2 ** 40) &&
        int(a.rate, 8000, 192000) &&
        int(a.channels, 1, 2) &&
        int(a.delay, 0, 1 << 16) &&
        int(a.packets, 1, 2 ** 32) &&
        int(a.bitrate, 32000, 512000)
      if (!valid) return json({ error: 'La versión optimizada no es válida.' }, 400)
      const head = await env.TRACKS.head(b.file)
      if (!head || head.size !== b.size) return json({ error: 'El archivo optimizado no está subido completo.' }, 400)
      const sheet = await readSheet(env.TRACKS, key)
      const doc = sheet?.doc ?? {}
      const optimized = { ...(doc.optimized ?? {}) }
      const old = optimized[b.track]?.file
      optimized[b.track] = { file: b.file, size: b.size, sha256: b.sha256, source: b.source, aac: { frames: a.frames, rate: a.rate, channels: a.channels, delay: a.delay, packets: a.packets, bitrate: a.bitrate } }
      await writeSheet(env.TRACKS, key, { ...doc, optimized })
      if (old && old !== b.file) await env.TRACKS.delete(old)
      return json({ ok: true })
    }

    if (p.startsWith('/api/song/') && p.endsWith('/tracks') && req.method === 'PUT') {
      const key = decodeURIComponent(p.slice(10, -7))
      const idx = await zipTrackIndex(env.TRACKS, key).catch((err) => ({ error: err }))
      if (!idx) return json({ error: 'Ese multitrack no existe' }, 404)
      if (idx.error) return json({ error: idx.error.message || 'No se pudo leer el ZIP.' }, 422)
      const sheet = await readSheet(env.TRACKS, key)
      let tracks
      try {
        const body = (await req.json().catch(() => ({}))).tracks
        tracks = await normalizeTracks(env.TRACKS, key, body, idx, configuredTracks(sheet?.doc ?? {}, idx), sheet?.doc?.optimized)
      } catch (err) {
        return json({ error: err.message }, 400)
      }
      await writeSheet(env.TRACKS, key, { ...(sheet?.doc ?? {}), tracks })
      // Las versiones optimizadas (M4A) de las pistas siguen en uso: no se borran.
      const optFiles = Object.values(sheet?.doc?.optimized ?? {}).map((o) => o?.file).filter(Boolean)
      await deleteOrphanTrackFiles(env.TRACKS, key, tracks, optFiles)
      forgetUsage(church)
      await contentLog(env, me, church, 'cancion.editada', key, { pistas: tracks.length })
      return json({ ok: true, manifest: await songManifest(env.TRACKS, key) })
    }

    if (p.startsWith('/api/migrate-metadata/') && req.method === 'POST') {
      const key = decodeURIComponent(p.slice('/api/migrate-metadata/'.length))
      const zip = await env.TRACKS.head(key)
      if (!zip) return json({ error: 'Ese multitrack no existe.' }, 404)
      const metadataKey = METADATA + key
      if (await env.TRACKS.head(metadataKey)) return json({ status: 'exists' })
      let source
      try {
        source = await extractSongJson(env.TRACKS, key)
      } catch (err) {
        return json({ error: err.message || 'No se pudo leer song.json.' }, 422)
      }
      if (!source || typeof source !== 'object' || Array.isArray(source)) {
        return json({ status: 'missing' })
      }
      let metadata
      try {
        const fallbackTitle = (zip.customMetadata?.name || key).replace(/\.zip$/i, '')
        const signature = source.timeSignature
        const validSignature = signature &&
          Number.isInteger(signature.num) && signature.num >= 1 && signature.num <= 12 &&
          [1, 2, 4, 8, 16].includes(signature.den)
          ? { num: signature.num, den: signature.den }
          : null
        metadata = normalizeMetadata({
          title: (typeof source.name === 'string' && source.name.trim() ? source.name.trim() : fallbackTitle).slice(0, 160),
          artist: typeof source.artist === 'string' && source.artist.trim().length <= 160 ? source.artist : null,
          duration: typeof source.duration === 'number' && source.duration > 0 && source.duration <= 86400 ? source.duration : null,
          bpm: typeof source.bpm === 'number' && source.bpm >= 20 && source.bpm <= 400 ? source.bpm : null,
          key: typeof source.key === 'string' && source.key.trim().length <= 32 ? source.key : null,
          timeSignature: validSignature
        })
      } catch (err) {
        return json({ error: `song.json no contiene datos válidos: ${err.message}` }, 422)
      }
      const saved = await writeSheet(env.TRACKS, key, metadata, { etagDoesNotMatch: '*' })
      return saved ? json({ status: 'migrated' }) : json({ status: 'exists' })
    }

    if (p.startsWith('/api/metadata/') && (req.method === 'PUT' || req.method === 'POST')) {
      const key = decodeURIComponent(p.slice(14))
      if (!(await env.TRACKS.head(key))) return json({ error: 'Ese multitrack no existe' }, 404)
      let metadata
      try {
        metadata = normalizeMetadata(await req.json())
      } catch (err) {
        return json({ error: err.message || 'La ficha no es válida.' }, 400)
      }
      await saveSongFields(env, key, metadata)
      await contentLog(env, me, church, 'cancion.editada', key, { titulo: metadata.title ?? null })
      return json({ ok: true })
    }

    if (p.startsWith('/api/file/') && req.method === 'DELETE') {
      const key = decodeURIComponent(p.slice(10))
      const extra = []
      let cursor
      do {
        const page = await env.TRACKS.list({ prefix: trackPrefix(key), cursor })
        extra.push(...page.objects.map((o) => o.key))
        cursor = page.truncated ? page.cursor : undefined
      } while (cursor)
      await env.TRACKS.delete([key, COVERS + key, METADATA + key, INDEX + key, ...extra])
      forgetUsage(church)
      await contentLog(env, me, church, 'cancion.borrada', key, null)
      return json({ ok: true })
    }
    if (p.startsWith('/api/cover/') && req.method === 'PUT') {
      const key = decodeURIComponent(p.slice(11))
      const type = req.headers.get('content-type') || ''
      if (!/^image\/(jpeg|png|webp)$/.test(type)) return json({ error: 'La portada debe ser JPG, PNG o WebP' }, 400)
      if (!(await env.TRACKS.head(key))) return json({ error: 'Ese multitrack no existe' }, 404)
      const bytes = await req.arrayBuffer()
      if (!bytes.byteLength || bytes.byteLength > MAX_COVER_BYTES) return json({ error: 'La portada debe pesar menos de 2 MB' }, 413)
      await env.TRACKS.put(COVERS + key, bytes, { httpMetadata: { contentType: type } })
      await contentLog(env, me, church, 'portada.cambiada', key, null)
      return json({ ok: true })
    }
    if (p.startsWith('/api/cover/') && req.method === 'DELETE') {
      await env.TRACKS.delete(COVERS + decodeURIComponent(p.slice(11)))
      return json({ ok: true })
    }
    if (p === '/api/upload/start' && req.method === 'POST') {
      const name = q('name') || ''
      const size = Number(q('size') || 0)
      const song = q('song')
      const optimized = !!song && q('optimized') === '1'
      if (optimized ? !/\.m4a$/i.test(name) : song ? !isAudioFile(name) : !/\.zip$/i.test(name)) {
        return json({ error: song ? 'La pista debe ser WAV o MP3' : 'Solo se pueden subir archivos .zip' }, 400)
      }
      if (!(size > 0)) return json({ error: 'El archivo está vacío' }, 400)
      if (size > Number(env.MAX_FILE_BYTES)) return json({ error: 'Archivo demasiado grande' }, 413)
      if (song && (isAuxiliary(song) || !(await env.TRACKS.head(song)))) return json({ error: 'Ese multitrack no existe' }, 404)
      const max = Number(env.MAX_TOTAL_BYTES)
      if (max > 0) {
        const used = await prefixBytes(env, undefined)
        if (used + size > max) return json({ error: 'Se alcanzó el límite de almacenamiento' }, 507)
      }
      // Cuota de la iglesia según su plan (null = sin límite, como la interna).
      const quota = me.limits?.storage_bytes
      if (quota) {
        const used = (await churchUsage(env, church, true)).bytes
        if (used + size > quota) {
          return json({ error: `Tu iglesia llegó al límite de almacenamiento de su plan (${Math.round(quota / 1073741824)} GB). Borra canciones que no uses o consulta un plan mayor con Gosen.`, code: 'quota' }, 507)
        }
      }
      const safe = name.replace(/[^\w.\- ]/g, '_')
      // Pista suelta: dentro de la carpeta de su canción, con un nombre que no se repite. Canción nueva: en la
      // carpeta de la iglesia (la interna, en la raíz como siempre).
      const key = song
        ? `${trackPrefix(song)}${optimized ? 'opt-' : ''}${crypto.randomUUID()}${safe.slice(safe.lastIndexOf('.')).toLowerCase()}`
        : `${songPrefix(church)}${Date.now()}-${safe}`
      const up = await env.TRACKS.createMultipartUpload(key, { customMetadata: { name } })
      return json({ key, uploadId: up.uploadId })
    }
    const upload = () => env.TRACKS.resumeMultipartUpload(q('key'), q('uploadId'))
    if (p === '/api/upload/part' && req.method === 'PUT') return json(await upload().uploadPart(Number(q('n')), req.body))
    if (p === '/api/upload/done' && req.method === 'POST') {
      const { parts } = await req.json()
      await upload().complete(parts)
      forgetUsage(church)
      // Se vuelve a medir: si entre varias subidas a la vez se pasó de la cuota, lo recién subido se quita.
      const quota = me.limits?.storage_bytes
      if (quota && (await churchUsage(env, church, true)).bytes > quota) {
        await env.TRACKS.delete(q('key'))
        forgetUsage(church)
        return json({ error: 'Tu iglesia llegó al límite de almacenamiento de su plan: el archivo no se guardó.', code: 'quota' }, 507)
      }
      if (!q('key').startsWith(TRACK_FILES)) await contentLog(env, me, church, 'cancion.subida', q('key'), null)
      return json({ ok: true })
    }
    if (p === '/api/upload/abort' && req.method === 'POST') {
      await upload().abort()
      return json({ ok: true })
    }
    return json({ error: 'No encontrado' }, 404)
  },

  // Una vez al día (wrangler.toml [triggers]): conciliación con Openpay, por si se perdió algún aviso.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(reconcileBilling(env).catch(() => null))
  }
}

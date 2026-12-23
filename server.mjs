// Taza Copilot server: the web platform, the ask API, live data for the map, and the Telegram bot.
// Run: npm start   (reads keys from ../.env, never sends them to the browser)
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync, statSync, readdirSync, renameSync, createReadStream } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { loadIndex, search, tokenize } from './lib/search.mjs';
import { ask, groupGaps, summarizeResearch, SEARCH_OPTS, HEART, HEART_RU, withInstructions } from './lib/copilot.mjs';
import { getStations, getStationDetail, hasAaiKey, warm, airSummary, compareAir, outdoorPlan } from './lib/aai.mjs';
import { listProviders, listModels, PROVIDERS, defaultProvider, clearModelCache, testModel, envKey } from './lib/providers.mjs';
import * as cfg from './lib/settings.mjs';
import { startTelegram } from './lib/telegram.mjs';
import { partnerBrief, inAlmaty } from './lib/partner.mjs';
import { hasStt, transcribe } from './lib/stt.mjs';
import { createUploads, isUploadId, LANGS, MAX_PDF_BYTES } from './lib/uploads.mjs';
import { createLibrary, docKey } from './lib/library.mjs';
import { timingSafeEqual, createHash, randomBytes } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(here, 'public');
const PORT = Number(process.env.PORT || 8787);
const CHUNKS = join(here, 'data', 'chunks.json');
// Research uploaded by the AAI team is layered on top of the base index (see lib/uploads.mjs)
const uploads = createUploads(process.env.UPLOAD_DIR || join(here, 'data', 'uploads'));
// Pages added from air.org.kz and sources the AAI team hid, both managed on the admin page (see lib/library.mjs)
mkdirSync(join(here, 'data'), { recursive: true });
const library = createLibrary(process.env.LIBRARY_FILE || join(here, 'data', 'library.json'));
const BASE_DOCS = JSON.parse(readFileSync(CHUNKS, 'utf8')).docs;
const extraCorpus = () => { const u = uploads.corpus(), l = library.corpus(); return { docs: [...u.docs, ...l.docs], chunks: [...u.chunks, ...l.chunks] }; };
// Settings, accounts and the activity log managed on the admin page (see lib/settings.mjs)
cfg.initSettings({ settings: join(here, 'data', 'settings.json'), accounts: join(here, 'data', 'accounts.json'), audit: join(here, 'data', 'audit.jsonl') });
let index = loadIndex(CHUNKS, extraCorpus(), library.hidden());
const LOG = process.env.LOG_FILE || join(here, 'data', 'log.jsonl');
mkdirSync(join(here, 'data'), { recursive: true });

// A crash in one request must never take the whole server down
process.on('unhandledRejection', err => console.error('Unhandled rejection:', err?.stack || err));
process.on('uncaughtException', err => console.error('Uncaught exception:', err?.stack || err));

// ---------- Responses: security headers, gzip, caching ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.md': 'text/plain; charset=utf-8', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.jpg': 'image/jpeg',
  '.webmanifest': 'application/manifest+json; charset=utf-8' };

const CSP = [
  "default-src 'self'",
  // Only one exact file from jsDelivr: an audio worklet the voice SDK may load
  "script-src 'self' blob: https://cdn.jsdelivr.net/npm/@alexanderolsen/libsamplerate-js@2.1.2/dist/libsamplerate.worklet.js",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data: blob: https://*.tile.openstreetmap.org",
  "media-src 'self' blob: data:",
  "connect-src 'self' https://api.elevenlabs.io wss://api.elevenlabs.io https://*.elevenlabs.io wss://*.elevenlabs.io https://*.livekit.cloud wss://*.livekit.cloud",
  "frame-ancestors 'none'", "base-uri 'self'", "form-action 'self'", "object-src 'none'",
].join('; ');
// Which websites may embed the widget: WIDGET_ORIGINS (space-separated, e.g. "https://air.org.kz"), by default any https site
const WIDGET_ANCESTORS = (process.env.WIDGET_ORIGINS || 'https:').split(/\s+/).filter(o => /^(https:|https:\/\/[\w.-]+(:\d+)?)$/.test(o)).join(' ') || 'https:';
const WIDGET_CSP = CSP.replace("frame-ancestors 'none'", `frame-ancestors 'self' ${WIDGET_ANCESTORS}`);
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'microphone=(self), geolocation=(), camera=()',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

const COMPRESSIBLE = /json|text|javascript|css|svg|manifest/;
const wantsGzip = req => /\bgzip\b/.test(req.headers['accept-encoding'] || '');

function send(req, res, status, body, type = 'application/json; charset=utf-8', extra = {}, gz = null) {
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY, ...extra };
  // Served over HTTPS through Cloudflare: browsers should never use plain HTTP for this site
  if (process.env.TRUST_PROXY === 'cloudflare') headers['Strict-Transport-Security'] = 'max-age=15552000';
  if (type.startsWith('text/html')) headers['Content-Security-Policy'] = extra['Content-Security-Policy'] || CSP;
  for (const k of Object.keys(headers)) if (headers[k] === undefined) delete headers[k]; // a page may drop a default header
  // Compress text over 1 KB (static files pass their pre-compressed copy; HEAD is never compressed)
  if (req.method !== 'HEAD' && buf.length > 1024 && COMPRESSIBLE.test(type) && wantsGzip(req)) {
    buf = gz || gzipSync(buf, { level: 6 });
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
  }
  headers['Content-Length'] = buf.length;
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : buf);
}

// Static files: the list of servable files is read once at start-up and only exact matches are
// served (so case or stream-name variants on Windows can't create extra copies). Each file is read
// and gzipped once, kept in memory, and revalidated with an ETag.
const STATIC = new Map();
(function scan(dir, prefix) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name), rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) scan(full, rel);
    else STATIC.set(rel, full);
  }
})(PUBLIC, '');
const staticCache = new Map();
// One version for this build of the site (from every file's size and date). Pages link their scripts and
// styles with ?v=<version>, so a browser never mixes an old cached file with a new page, and those
// versioned files can be cached for a year.
const VERSION = createHash('sha256').update([...STATIC.values()].map(f => { const s = statSync(f); return `${f}:${s.size}:${s.mtimeMs}`; }).join('|')).digest('hex').slice(0, 10);
const versionLinks = html => html.replace(/(src|href)="((?!https?:|data:|\/\/|#)[\w./-]+\.(?:js|css))"/g, `$1="$2?v=${VERSION}"`);
function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname).replace(/^\/+/, ''); }
  catch { return send(req, res, 400, 'Bad request', 'text/plain; charset=utf-8'); }
  const file = STATIC.get(rel); // exact, case-sensitive match against the start-up list only
  if (!file || !existsSync(file)) return send(req, res, 404, 'Not found', 'text/plain; charset=utf-8');
  const st = statSync(file);
  // The build version is part of the ETag: a page whose own file did not change still links new scripts
  const etag = `"${st.size.toString(36)}-${st.mtimeMs.toString(36)}-${VERSION}"`;
  // Proxies (Cloudflare) may send the ETag back weak (W/"…") or as a list
  const inm = String(req.headers['if-none-match'] || '').split(',').map(s => s.trim().replace(/^W\//, ''));
  if (inm.includes(etag)) {
    const h = { ETag: etag, ...SECURITY };
    if (rel === 'widget.html') delete h['X-Frame-Options'];
    res.writeHead(304, h); return res.end();
  }
  const type = TYPES[extname(file)] || 'application/octet-stream';
  // Videos: streamed from disk, with byte ranges (iPhones only play video that way); never kept in memory
  if (type === 'video/mp4') {
    const base = { ETag: etag, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400', 'Content-Type': type, ...SECURITY };
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    let start = 0, end = st.size - 1, status = 200;
    if (m && (m[1] || m[2])) {
      start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
      end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
      if (start > end || start >= st.size) { res.writeHead(416, { ...base, 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      status = 206; base['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }
    res.writeHead(status, { ...base, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return createReadStream(file, { start, end }).pipe(res);
  }
  let hit = staticCache.get(rel);
  if (!hit || hit.etag !== etag) {
    let body = readFileSync(file);
    if (type.startsWith('text/html')) body = Buffer.from(versionLinks(body.toString('utf8')));
    hit = { etag, body, gz: COMPRESSIBLE.test(type) && body.length > 1024 ? gzipSync(body, { level: 9 }) : null };
    staticCache.set(rel, hit);
  }
  // Vendor libraries never change for a given version: cache them for a day. Our own files: revalidate.
  // A script or style asked for with this build's ?v= never changes: cache it for a year
  const versioned = /[?&]v=([\w]+)/.exec(req.url || '')?.[1] === VERSION;
  const cache = versioned ? 'public, max-age=31536000, immutable'
    : rel.startsWith('vendor/') || rel.startsWith('tour/') || rel.startsWith('icons/') ? 'public, max-age=86400' : 'no-cache';
  // The widget is the one page other websites may show in a frame (it only reads public data and opens links)
  const frame = rel === 'widget.html' ? { 'X-Frame-Options': undefined, 'Content-Security-Policy': WIDGET_CSP } : {};
  return send(req, res, 200, hit.body, type, { ETag: etag, 'Cache-Control': cache, ...frame }, hit.gz);
}

async function readJson(req, limit = 10_000) {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > limit) throw Object.assign(new Error('Request too large'), { status: 413 });
  }
  try { const v = JSON.parse(data || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
  catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

// ---------- Abuse protection ----------
// Client IP: behind a reverse proxy set TRUST_PROXY=1 to use the last X-Forwarded-For hop
function clientIp(req) {
  // Behind Cloudflare Tunnel (TRUST_PROXY=cloudflare) the server listens on 127.0.0.1 only, so every request
  // comes through the tunnel and Cloudflare's CF-Connecting-IP header is the visitor's real address
  if (process.env.TRUST_PROXY === 'cloudflare') {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (/^[0-9a-fA-F:.]{3,45}$/.test(cf)) return cf;
  }
  if (process.env.TRUST_PROXY === '1') {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    if (xff.length) return xff[xff.length - 1];
  }
  return req.socket.remoteAddress || 'local';
}
// Per-IP limits per minute, per bucket
const hits = new Map();
const allowed = (ip, bucket, max) => {
  const key = `${bucket}:${ip}`, now = Date.now(), list = (hits.get(key) || []).filter(t => now - t < 60_000);
  if (list.length >= max) { hits.set(key, list); return false; } // refused hits are not recorded, so a flood stays cheap
  list.push(now); hits.set(key, list);
  return true;
};
let lastGapsRefresh = 0;
// A signed-in team member who has set their own password, or null. A wrong token counts as a failed sign-in.
function teamViewer(req, ip) {
  const sent = req.headers['x-admin-token'];
  if (!sent) return null;
  const viewer = failures('adminfail', ip) < maxFails() ? adminUser(req) : null;
  if (!viewer) { strike('adminfail', ip); return null; }
  return viewer.must_change ? null : viewer;
}
// Wrong sign-ins allowed per address per minute (the Super Admin can set 3–20 on the admin page)
const maxFails = () => cfg.site().login_failures_per_minute ?? 5;
// Only the start of an address goes to the activity log (enough to spot an attack, not to identify a person)
const ipHint = ip => String(ip).includes(':') ? String(ip).split(':').slice(0, 3).join(':') + '::' : String(ip).split('.').slice(0, 2).join('.') + '.x.x';
// Failed sign-ins: only failures are counted (a whole office signing in from one IP is never blocked)
const recentHits = key => (hits.get(key) || []).filter(t => Date.now() - t < 60_000);
const failures = (bucket, who) => recentHits(`${bucket}:${who}`).length;
const strike = (bucket, who) => { const l = recentHits(`${bucket}:${who}`); l.push(Date.now()); hits.set(`${bucket}:${who}`, l); };
// A strike is recorded before any waiting (so parallel requests cannot all slip past the limit) and taken back on success
const unstrike = (bucket, who) => { const l = recentHits(`${bucket}:${who}`); l.pop(); hits.set(`${bucket}:${who}`, l); };
// Default question limits per address. An office or a focus group shares one address, so they are generous;
// the daily AI budget is what caps the cost. The Super Admin can change all of them on the admin page.
const QUESTIONS_PER_MINUTE = 60;
const DAILY_QUESTIONS = Number(process.env.DAILY_QUESTIONS_PER_IP || 500);
// Refusals carry a code, so the page and the widget show the message in the visitor's language
const LIMIT_ERRORS = {
  minute: { code: 'limit_minute', error: 'Too many questions, wait a minute.' },
  day: { code: 'limit_day', error: "You have reached today's limit of questions. Please come back tomorrow." },
  budget: { code: 'limit_budget', error: "Taza has reached today's limit of answers. Please try again tomorrow." },
};
// Per-IP daily cap on AI answers paid by the server's key
const daily = new Map();
function dailyAllowed(ip, max = cfg.site().daily_questions_per_ip ?? DAILY_QUESTIONS) {
  const day = new Date().toISOString().slice(0, 10), d = daily.get(ip);
  if (!d || d.day !== day) { daily.set(ip, { day, n: 1 }); return true; }
  if (d.n >= max) return false;
  d.n++;
  return true;
}
setInterval(() => { const day = new Date().toISOString().slice(0, 10); for (const [k, v] of daily) if (v.day !== day) daily.delete(k); }, 3_600_000).unref();
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some(t => now - t < 60_000)) hits.delete(k); }, 60_000).unref();

// POSTs must be JSON from this site (blocks other websites from spending the AI credit through visitors' browsers).
// The one exception is the admin research upload, which sends the PDF itself (still same-site only).
function sameOriginJson(req, type = /^application\/json\b/i) {
  if (!type.test(req.headers['content-type'] || '')) return false;
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients (curl, tests) send no Origin; they still face the IP limits
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

// Daily AI budget on the server's own keys (default $20/day). Questions with a user's own key do not count.
const DAILY_BUDGET = Number(process.env.DAILY_BUDGET_USD || 20);
const budget = () => cfg.site().daily_budget_usd ?? DAILY_BUDGET;
const today = () => new Date().toISOString().slice(0, 10);
let spent = { day: today(), usd: 0 };
if (existsSync(LOG)) {
  for (const line of readFileSync(LOG, 'utf8').split('\n')) {
    try { const r = JSON.parse(line); if (r.at?.startsWith(spent.day) && !r.own_key && typeof r.cost_usd === 'number') spent.usd += r.cost_usd; } catch {}
  }
}
const overBudget = () => { if (spent.day !== today()) spent = { day: today(), usd: 0 }; return spent.usd >= budget(); };

const isProvider = id => typeof id === 'string' && Object.hasOwn(PROVIDERS, id);

// ---------- Suggested questions ----------
// Three simple questions journalists ask AAI most (from AAI's written answers to the media, November 2026)
const SUGGESTED_BY_LANG = {
  en: [
    'Why does smog get worse in Almaty in winter?',
    'What are the main sources of air pollution in Almaty?',
    'Which districts have the dirtiest air, and why?',
  ],
  ru: [
    'Почему зимой в Алматы усиливается смог?',
    'Какие основные источники загрязнения воздуха в Алматы?',
    'В каких районах Алматы самый грязный воздух и почему?',
  ],
  kk: [
    'Неге қыста Алматыда тұмша күшейеді?',
    'Алматы ауасы ластануының негізгі көздері қандай?',
    'Алматының қай аудандарында ауа ең лас және неге?',
  ],
};
const SUGGESTED = SUGGESTED_BY_LANG.en;
// They are simple, so they always use the fast model (it answers them correctly in all three languages,
// see the accuracy test) and all nine are pre-answered at start-up: a tap shows the answer at once
const SUGGESTED_MODEL = 'claude-haiku-5-5';
const ALL_SUGGESTED = Object.values(SUGGESTED_BY_LANG).flat();

// ---------- Answer cache and the single answer path ----------
const normQ = q => q.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const answers = new Map();
const cacheKey = (q, provider, model, mode = 'answer') => `${mode}|${provider}|${model && model !== 'auto' ? model : ''}|${normQ(q)}`;
function cached(q, provider, model, mode) {
  const hit = answers.get(cacheKey(q, provider, model, mode));
  return hit && Date.now() < hit.until ? hit.result : null;
}
function remember(q, provider, model, result, mode) {
  if (result.mode !== 'ai' || !result.found) return;
  const ttl = result.sources.some(s => s.live) ? 300_000 : 6 * 3600_000;
  answers.set(cacheKey(q, provider, model, mode), { until: Date.now() + ttl, result });
  if (answers.size > 500) answers.delete(answers.keys().next().value);
}

// ---------- Answer ids: share links, policy briefs and feedback ----------
// Answers given in the last 6 hours are kept in memory by id. Only these can be shared or rated, so
// the content of a shared link is always what the copilot itself wrote (it can't be forged by a client).
const RECENT_MS = 6 * 3600_000;
const recent = new Map();
const newId = () => randomBytes(9).toString('base64url'); // 12 characters, unguessable
const isAnswerId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{12}$/.test(id);
setInterval(() => { const now = Date.now(); for (const [k, v] of recent) if (v.until < now) recent.delete(k); }, 600_000).unref();
// Shared answers are kept 30 days (like the question log), without names or IPs
const SHARED = process.env.SHARED_FILE || join(here, 'data', 'shared.json');
let shared = {};
try { shared = JSON.parse(readFileSync(SHARED, 'utf8')) || {}; } catch {}
function saveShared() {
  const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const entries = Object.entries(shared).filter(([, v]) => v.at >= cutoff).slice(-5000);
  shared = Object.fromEntries(entries);
  writeFileSync(SHARED + '.tmp', JSON.stringify(shared));
  renameSync(SHARED + '.tmp', SHARED);
}
const publicAnswer = r => ({ question: r.question, lang: r.lang, text: r.text, found: r.found, model: r.model, kind: r.verdict ? 'factcheck' : 'answer', verdict: r.verdict || null, sources_differ: Boolean(r.sources_differ),
  sources: r.sources.map(s => ({ n: s.n, quote: s.quote, title: s.title, url: s.url, page: s.page, lang: s.lang, date: s.date, live: s.live })) });

// Live numbers for the brief and the widget, recomputed at most once a minute
let airCache = null;
async function air() {
  if (airCache && Date.now() - airCache.at < 60_000) return airCache.data;
  const data = await airSummary();
  airCache = { at: Date.now(), data };
  return data;
}

class BudgetError extends Error {}
let bot = null; // the Telegram bot, once started (for announcing new research)
// Telegram bot username, shown as a link in the site menu once the bot is running
let botUsername = /^[A-Za-z0-9_]{5,32}$/.test(process.env.TELEGRAM_BOT_USERNAME || '') ? process.env.TELEGRAM_BOT_USERNAME : null;
const RESERVE_USD = 0.03;        // held while an answer is being written (about one Sonnet answer)
const UNKNOWN_PRICE_USD = 0.02;  // charged to the budget when a provider's price is unknown

// One path for every channel (web, voice, Telegram): cache, budget, AI, and the accuracy log
async function answerQuestion(question, { provider, model, userKey, channel = 'web', onEvent, mode = 'answer' } = {}) {
  question = question.trim().slice(0, 500);
  const prov = provider || defaultProvider();
  if (prov === 'anthropic' && !userKey && (!model || model === 'auto') && mode === 'answer' && ALL_SUGGESTED.some(q => normQ(q) === normQ(question))) model = SUGGESTED_MODEL;
  const t0 = Date.now();
  let result;
  const hit = !userKey && cached(question, prov, model, mode);
  if (hit) result = { ...hit, ms: Date.now() - t0, cached: true };
  else {
    if (!userKey && overBudget()) throw new BudgetError('Daily AI budget reached');
    // Reserve an estimate before the call so parallel requests can't all slip under the budget,
    // then settle to the real cost (also when the call fails part-way)
    const reserve = userKey ? 0 : RESERVE_USD;
    spent.usd += reserve;
    let cost = reserve;
    try {
      // A user's own key is used for this request only. It is never stored or logged.
      result = await ask(index, question, { provider: prov, model: model || undefined, userKey, onEvent, mode });
      cost = userKey ? 0 : (typeof result.cost_usd === 'number' ? result.cost_usd : UNKNOWN_PRICE_USD);
      if (!userKey) remember(question, prov, model, result, mode);
    } catch (err) {
      if (!userKey && typeof err.cost_usd === 'number') cost = Math.max(err.cost_usd, 0);
      throw err;
    } finally {
      spent.usd += cost - reserve;
    }
  }
  // Every answer gets its own id, used to share it, make a policy brief from it, or rate it
  result = { ...result, id: newId() };
  recent.set(result.id, { result, until: Date.now() + RECENT_MS });
  appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), channel, question: result.question, lang: result.lang,
    mode: result.mode, kind: mode, verdict: result.verdict || undefined, provider: result.provider, model: result.model, auto: result.auto, route: result.route, on_topic: result.on_topic,
    own_key: result.own_key, cached: Boolean(result.cached), ms: result.ms, found: result.found, sources: result.sources.length,
    cost_usd: result.cached ? 0 : result.cost_usd }) + '\n');
  statsCache = null;
  return result;
}

// Tells the user why an AI call failed, without passing on the provider's raw message
function providerError(err, userKey) {
  const status = err?.status ?? err?.cause?.status;
  const msg = String(err?.message || '');
  if (status === 401 || status === 403 || /rejected the API key|invalid x-api-key|authentication|permission/i.test(msg)) {
    return userKey ? 'Your API key was rejected. Check the key in the menu (AI model).'
      : cfg.site().visitor_models ? "The site's AI key is not working right now. Add your own API key in the menu (AI model), or try again later."
        : "The site's AI key is not working right now. Please try again later.";
  }
  if (status === 402 || /returned 402|credit balance|insufficient_quota|billing|exceeded your current quota/i.test(msg)) {
    return userKey ? 'Your AI account has no credit left. Add credit, or use another key.'
      : "The site's AI account has no credit left. Please try again later.";
  }
  if (status === 404 || /returned 404|not_found_error|model.{0,40}(not found|does not exist)/i.test(msg)) {
    return 'This AI model is not available for this key. Choose another model in the menu (AI model).';
  }
  if (status === 429) return 'The AI provider is limiting requests right now. Please try again in a minute.';
  if (status === 529 || /overloaded/i.test(msg)) return 'The AI provider is overloaded. Please try again in a minute.';
  return 'The AI provider failed. Please try again in a moment.';
}
// The same problems, worded for the Super Admin checking a key on the admin page
function adminProviderError(err) {
  const status = err?.status ?? err?.cause?.status;
  const msg = String(err?.message || '');
  if (status === 401 || status === 403 || /rejected the API key|rejected|invalid x-api-key|authentication|permission/i.test(msg)) return 'The provider rejected this API key. Check that it was copied in full and is still active.';
  if (status === 402 || /returned 402|credit balance|insufficient_quota|billing|exceeded your current quota/i.test(msg)) return 'This AI account has no credit left. Add credit with the provider, or use another key.';
  if (status === 404 || /returned 404|not_found_error|model.{0,40}(not found|does not exist)/i.test(msg)) return 'This model is not available for this key. Choose another model.';
  if (status === 429) return 'The provider is limiting requests for this key right now. Try again in a minute.';
  if (status === 529 || /overloaded/i.test(msg)) return 'The provider is overloaded right now. Try again in a minute.';
  if (/timeout|timed out|aborted|fetch failed|ENOTFOUND|ECONNREFUSED/i.test(msg)) return 'Could not reach the provider. Try again in a minute.';
  const code = status || (msg.match(/returned (\d{3})/) || [])[1];
  return `The provider answered with an error${code ? ` (${code})` : ''}. Check the model, or try another one.`;
}
const validKey = k => (typeof k === 'string' && /^[\x21-\x7e]{10,300}$/.test(k.trim()) ? k.trim() : undefined);
// On the server's own keys only the cost-controlled choice is allowed: "auto" (Haiku, Sonnet when needed) or Haiku.
// Any other model needs the user's own key.
function allowedModel(provider, model, userKey) {
  if (userKey || !model) return true;
  if (provider === 'anthropic') return ['auto', 'claude-haiku-5-5', PROVIDERS.anthropic.model()].includes(model);
  return model === PROVIDERS[provider].model(); // other server-key providers: only their configured default
}

// ---------- Log retention: questions are kept for 30 days ----------
function pruneLog() {
  try {
    if (!existsSync(LOG)) return;
    const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const lines = readFileSync(LOG, 'utf8').split('\n').filter(Boolean);
    const kept = lines.filter(l => { try { return JSON.parse(l).at >= cutoff; } catch { return false; } });
    if (kept.length !== lines.length) writeFileSync(LOG, kept.map(l => l + '\n').join(''));
  } catch (err) { console.warn("Log pruning failed:", err.message); }
}
pruneLog();
setInterval(pruneLog, 86_400_000).unref();

// ---------- Accuracy dashboard (recomputed at most every 10 seconds) ----------
const avg = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
// Questions shown publicly are cleaned: no links, emails or phone numbers, and kept short
const clean = q => q.replace(/https?:\/\/\S+|www\.\S+/gi, '[link]').replace(/\S+@\S+\.\S+/g, '[email]')
  .replace(/\+?\d[\d\s()-]{7,}\d/g, '[number]').replace(/\s+/g, ' ').trim().slice(0, 140);
let statsCache = null;
function stats() {
  if (statsCache && Date.now() - statsCache.at < 10_000) return statsCache.data;
  const data = computeStats();
  statsCache = { at: Date.now(), data };
  return data;
}
function computeStats() {
  if (!existsSync(LOG)) return { questions: 0 };
  const all = readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  // AI answers. Rows logged on 5 Nov 2026 by a version that wrote the answer kind into "mode" are AI answers too
  // when they name a provider.
  const isAi = r => r.mode === 'ai' || (['answer', 'factcheck'].includes(r.mode) && Boolean(r.provider));
  const rows = all.filter(isAi);
  if (!rows.length) return { questions: 0 };
  // Feedback: the last vote for each answer counts (a person can change or undo their vote)
  const lastVote = new Map();
  for (const r of all) if (r.type === 'feedback' && r.id) lastVote.set(r.id, r.vote);
  const up = [...lastVote.values()].filter(v => v === 'up').length, down = [...lastVote.values()].filter(v => v === 'down').length;
  // Questions that are not about air (e.g. "price of bitcoin") are left out of the quality numbers
  const offTopic = new Set(rows.filter(r => r.on_topic === false || r.route === 'off-topic question').map(r => normQ(r.question)));
  const onTopic = rows.filter(r => !offTopic.has(normQ(r.question)));
  // Time and cost are measured on freshly generated answers; instant cached repeats would flatter them
  const fresh = rows.filter(r => !r.cached);
  const ms = (fresh.length ? fresh : rows).map(r => r.ms).sort((a, b) => a - b);
  const costs = fresh.filter(r => typeof r.cost_usd === 'number' && !r.own_key).map(r => r.cost_usd);
  const models = {};
  for (const r of fresh.filter(r => !r.own_key)) {
    const m = models[r.model || 'unknown'] ||= { model: r.model || 'unknown', provider: r.provider, questions: 0, costs: [] };
    m.questions++;
    if (typeof r.cost_usd === 'number') m.costs.push(r.cost_usd);
  }
  // Unanswered on-topic questions, each shown once (newest first)
  const seen = new Set();
  const unanswered = [];
  for (const r of [...onTopic].reverse()) {
    const k = normQ(r.question);
    if (r.found || seen.has(k)) continue;
    seen.add(k);
    unanswered.push(clean(r.question));
    if (unanswered.length >= 10) break;
  }
  return {
    questions: rows.length,
    on_topic_questions: onTopic.length,
    answered_with_source_pct: onTopic.length ? Math.round(100 * onTopic.filter(r => r.found).length / onTopic.length) : null,
    median_seconds: +(ms[Math.floor(ms.length / 2)] / 1000).toFixed(1),
    cost_per_answer_usd: costs.length ? +avg(costs).toFixed(4) : null,
    feedback: { up, down, helpful_pct: up + down ? Math.round(100 * up / (up + down)) : null },
    // The track's metric: time to a sourced answer, minutes instead of hours. Each answer with a source is
    // counted as one manual search avoided (MANUAL_MINUTES, a conservative 20 minutes by default).
    time_saved: (() => {
      const sourced = onTopic.filter(r => r.found).length, minutes = Number(process.env.MANUAL_MINUTES || 20);
      return { sourced_answers: sourced, manual_minutes: minutes, hours: +(sourced * minutes / 60).toFixed(1) };
    })(),
    by_model: Object.values(models).sort((a, b) => b.questions - a.questions)
      .map(m => ({ model: m.model, provider: m.provider, questions: m.questions, cost_each_usd: m.costs.length ? +avg(m.costs).toFixed(4) : null })),
    unanswered,
  };
}

// ---------- Admin helpers ----------
// Constant-time token check (hashing first makes both sides the same length)
const sha = s => createHash('sha256').update(String(s)).digest();
const isOwnerToken = t => Boolean((process.env.ADMIN_TOKEN || '').trim()) && typeof t === 'string'
  && timingSafeEqual(sha(t.trim()), sha(process.env.ADMIN_TOKEN.trim()));
// Who is calling the admin API: the owner's ADMIN_TOKEN (a Super Admin), or a signed-in team member
const adminUser = req => {
  const t = req.headers['x-admin-token'];
  return isOwnerToken(t) ? cfg.OWNER : cfg.sessionUser(t);
};
// Rebuild the search index with the uploaded research, and forget cached answers so new research is used
function reindex() {
  index = loadIndex(CHUNKS, extraCorpus(), library.hidden());
  answers.clear();
}
// Every source the team can manage: built-in, uploaded, added from air.org.kz (hidden ones included)
function allSources() {
  const hidden = library.hidden();
  const row = (d, origin) => ({ key: docKey(d), title: d.title, lang: d.lang, date: d.date, kind: d.kind, url: d.url || null, origin, hidden: hidden.has(docKey(d)) });
  return [...library.added().map(d => row(d, 'auto')), ...uploads.corpus().docs.map(d => row(d, 'upload')), ...BASE_DOCS.map(d => row(d, 'built-in'))];
}
// The daily check of air.org.kz (turned on or off on the admin page): a few minutes after start, then hourly
// it asks whether a day has passed since the last check
async function libraryCheck() {
  const known = [...BASE_DOCS, ...uploads.corpus().docs].map(docKey);
  // A page whose opening text is already in an indexed passage is a copy (same report under another address)
  const norm = t => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const texts = index.items.map(i => norm(i.chunk.blocks.join(' ')));
  const isDuplicate = blocks => { const probe = norm(blocks.join(' ')).slice(20, 220); return probe.length >= 120 && texts.some(t => t.includes(probe)); };
  const r = await library.check(known, isDuplicate);
  if (r.added.length) { reindex(); console.log(`Library: ${r.added.length} new page(s) from air.org.kz`); }
  return r;
}
setTimeout(() => { if (library.due()) libraryCheck().catch(err => console.warn('Library check failed:', err.message)); }, 3 * 60_000).unref();
setInterval(() => { if (library.due()) libraryCheck().catch(err => console.warn('Library check failed:', err.message)); }, 3_600_000).unref();
async function readBody(req, limit) {
  if (Number(req.headers['content-length'] || 0) > limit) throw Object.assign(new Error('The file is too large (max 30 MB).'), { status: 413 });
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('The file is too large (max 30 MB).'), { status: 413 });
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}
// Title, language, date and an optional public link come in headers (URI-encoded), so the body is just the PDF
function uploadMeta(req) {
  let title;
  try { title = decodeURIComponent(String(req.headers['x-doc-title'] || '')); } catch { return { error: 'Invalid title.' }; }
  title = title.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim();
  if (title.length < 3 || title.length > 200) return { error: 'Give the research a title (3 to 200 characters).' };
  const lang = String(req.headers['x-doc-lang'] || '');
  if (!LANGS.includes(lang)) return { error: 'Choose the language of the document.' };
  const date = String(req.headers['x-doc-date'] || '') || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return { error: 'Invalid date.' };
  let link = null;
  try { link = req.headers['x-doc-url'] ? decodeURIComponent(String(req.headers['x-doc-url'])).trim() : null; } catch { return { error: 'Invalid link.' }; }
  if (link) {
    try { const u = new URL(link); if (u.protocol !== 'https:' || link.length > 500) throw 0; link = u.href.split('#')[0]; }
    catch { return { error: 'The public link must start with https:// (or leave it empty).' }; }
  }
  return { title, lang, date, url: link };
}

// ---------- Research gaps: unanswered questions grouped into topics (AAI team only) ----------
// Recomputed at most every 6 hours on the fast model (a fraction of a cent); the cost counts toward the budget
let gapsCache = null;
function unansweredQuestions() {
  if (!existsSync(LOG)) return [];
  const rows = readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(r => r && (r.mode === 'ai' || (['answer', 'factcheck'].includes(r.mode) && Boolean(r.provider))) && r.on_topic !== false && r.route !== 'off-topic question');
  const answered = new Set(rows.filter(r => r.found).map(r => normQ(r.question)));
  const seen = new Set(), out = [];
  for (const r of rows.reverse()) {
    const k = normQ(r.question);
    if (r.found || answered.has(k) || seen.has(k)) continue;
    seen.add(k); out.push(clean(r.question));
  }
  return out;
}
async function researchGaps(force = false) {
  if (!force && gapsCache && Date.now() - gapsCache.at < 6 * 3600_000) return gapsCache.data;
  const questions = unansweredQuestions();
  let data = { at: new Date().toISOString(), total: questions.length, topics: [] };
  if (questions.length) {
    if (overBudget()) throw new BudgetError('Daily AI budget reached');
    const g = await groupGaps(questions);
    if (typeof g.cost_usd === 'number') spent.usd += g.cost_usd;
    data = { ...data, topics: g.topics };
  }
  gapsCache = { at: Date.now(), data };
  return data;
}

// ---------- Accuracy test results (re-read only when the file changes) ----------
const EVAL = join(here, 'data', 'eval-results.json');
let evalCache = { mtime: 0, data: { available: false } };
function evalSummary() {
  try {
    if (!existsSync(EVAL)) return { available: false };
    const mtime = statSync(EVAL).mtimeMs;
    if (mtime !== evalCache.mtime) {
      const r = JSON.parse(readFileSync(EVAL, 'utf8'));
      evalCache = { mtime, data: { available: true, run_at: r.run_at, model: r.model, total: r.total, passed: r.passed,
        accuracy_pct: r.accuracy_pct, median_seconds: r.median_seconds, cost_usd: r.cost_usd, escalated: r.escalated || 0,
        items: r.items.map(x => ({ question: x.question, expected: x.expected, pass: x.pass, escalated: Boolean(x.model && x.model !== r.model) })) } };
    }
    return evalCache.data;
  } catch { return { available: false }; }
}

// ---------- Routes ----------
const server = createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url || '/', 'http://localhost'); }
  catch { return send(req, res, 400, 'Bad request', 'text/plain; charset=utf-8'); }
  const ip = clientIp(req);
  try {
    if (req.method === 'POST' && !sameOriginJson(req, url.pathname === '/api/admin/upload' ? /^application\/pdf$/i : undefined)) {
      return send(req, res, 403, { error: 'Requests must come from this site as JSON.' });
    }
    if (!['GET', 'HEAD', 'POST'].includes(req.method)) return send(req, res, 405, { error: 'Method not allowed' });

    if (url.pathname === '/api/health') {
      const providers = await listProviders();
      return send(req, res, 200, { ai: providers.some(p => p.ready), live_data: hasAaiKey(), docs: index.docs.length, pages: index.N, telegram: botUsername });
    }
    // What the site shows that the Super Admin can change (no secrets here)
    if (url.pathname === '/api/config') {
      const s = cfg.site();
      return send(req, res, 200, { visitor_models: s.visitor_models, notice: s.notice });
    }
    if (url.pathname === '/api/providers') return send(req, res, 200, cfg.site().visitor_models ? await listProviders() : []);
    if (url.pathname === '/api/suggested') {
      const l = url.searchParams.get('lang') || '';
      const custom = cfg.site().suggested;
      if (custom && Object.hasOwn(custom, l) && custom[l].length) return send(req, res, 200, custom[l]);
      return send(req, res, 200, (Object.hasOwn(SUGGESTED_BY_LANG, l) ? SUGGESTED_BY_LANG[l] : SUGGESTED));
    }
    if (url.pathname === '/api/models' && req.method === 'POST') {
      if (!allowed(ip, 'models', 20)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' });
      if (!cfg.site().visitor_models) return send(req, res, 403, { error: 'Choosing a model is turned off on this site.' });
      const { provider: id, api_key } = await readJson(req);
      if (!isProvider(id)) return send(req, res, 400, { error: 'Unknown provider' });
      const userKey = PROVIDERS[id].local ? undefined : validKey(api_key);
      if (!userKey && !PROVIDERS[id].local && !PROVIDERS[id].key()) return send(req, res, 200, { models: [], error: 'Add an API key first.' });
      try { return send(req, res, 200, { models: await listModels(id, userKey) }); }
      catch (err) { return send(req, res, 200, { models: [], error: /rejected/.test(err.message) ? 'This API key was rejected.' : 'Could not load the model list.' }); }
    }
    if (url.pathname === '/api/ask' && req.method === 'POST') {
      if (!allowed(ip, 'ask', cfg.site().questions_per_minute ?? QUESTIONS_PER_MINUTE)) return send(req, res, 429, LIMIT_ERRORS.minute);
      const body = await readJson(req);
      const { question, stream, mode: askMode } = body;
      // When the Super Admin turns off the model menu, visitors always use the site's own provider, model and key
      const { provider, model, api_key } = cfg.site().visitor_models ? body : {};
      if (askMode !== undefined && !['answer', 'factcheck'].includes(askMode)) return send(req, res, 400, { error: 'Invalid mode' });
      const mode = askMode || 'answer';
      if (typeof question !== 'string' || question.trim().length < 3 || question.length > 500) {
        return send(req, res, 400, { error: 'Ask a question between 3 and 500 characters.' });
      }
      if (provider !== undefined && !isProvider(provider)) return send(req, res, 400, { error: 'Unknown provider' });
      if (model !== undefined && (typeof model !== 'string' || !/^[\w.:/@-]{1,120}$/.test(model))) return send(req, res, 400, { error: 'Invalid model name' });
      const prov = provider || defaultProvider();
      const userKey = PROVIDERS[prov].local ? undefined : validKey(api_key); // a user key is never sent to Ollama
      if (!allowedModel(prov, model, userKey)) return send(req, res, 400, { error: 'This model needs your own API key (menu → AI model).' });
      if (!userKey && !cached(question.trim(), prov, model, mode) && !dailyAllowed(ip)) return send(req, res, 429, LIMIT_ERRORS.day);
      // Streaming: Server-Sent Events over the POST response (stage, delta, final, error)
      if (stream === true) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', ...SECURITY });
        const ev = (type, data) => { if (!res.writableEnded) res.write(`event: ${type}
data: ${JSON.stringify(data)}

`); };
        try {
          const result = await answerQuestion(question, { provider: prov, model, userKey, channel: 'web', mode,
            onEvent: e => ev(e.type, e.type === 'delta' ? { text: e.text } : e) });
          ev('final', result);
        } catch (err) {
          if (!(err instanceof BudgetError)) console.error('Answer failed:', err.message);
          ev('error', err instanceof BudgetError ? LIMIT_ERRORS.budget : { error: providerError(err, userKey) });
        }
        return res.end();
      }
      try {
        return send(req, res, 200, await answerQuestion(question, { provider: prov, model, userKey, channel: 'web', mode }));
      } catch (err) {
        if (err instanceof BudgetError) return send(req, res, 503, LIMIT_ERRORS.budget);
        console.error('Answer failed:', err.message);
        return send(req, res, 502, { error: providerError(err, userKey) });
      }
    }
    if (url.pathname === '/api/live') {
      if (!hasAaiKey()) return send(req, res, 200, { available: false });
      try { return send(req, res, 200, { available: true, ...(await getStations()) }); }
      catch { return send(req, res, 200, { available: true, error: 'Live data is temporarily unavailable' }); }
    }
    if (url.pathname === '/api/stats') {
      if (!allowed(ip, 'stats', 30)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' });
      // The dashboard is for the AAI team (signed in on the admin page). Visitors only get the hours saved,
      // the one number shown on the home page. The text of unanswered questions needs the "gaps" permission.
      const data = stats();
      const viewer = teamViewer(req, ip);
      if (!viewer) return send(req, res, 200, { time_saved: data.time_saved ? { hours: data.time_saved.hours } : null });
      return send(req, res, 200, cfg.can(viewer, 'gaps') || !data.unanswered ? data : { ...data, unanswered: undefined, unanswered_count: data.unanswered.length });
    }
    // ---------- Share, policy brief, feedback ----------
    if (url.pathname === '/api/share' && req.method === 'POST') {
      if (!allowed(ip, 'share', 20)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' });
      const { id } = await readJson(req);
      if (!isAnswerId(id)) return send(req, res, 400, { error: 'Invalid answer.' });
      if (!shared[id]) {
        const hit = recent.get(id);
        if (!hit) return send(req, res, 404, { error: 'This answer is too old to share. Ask again.' });
        shared[id] = { ...publicAnswer(hit.result), at: new Date().toISOString() };
        saveShared();
      }
      return send(req, res, 200, { id });
    }
    const ans = url.pathname.match(/^\/api\/answer\/([A-Za-z0-9_-]{12})$/);
    if (ans) {
      if (!allowed(ip, 'answer', 60)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' });
      const a = Object.hasOwn(shared, ans[1]) ? shared[ans[1]] : null;
      return a ? send(req, res, 200, a) : send(req, res, 404, { error: 'This shared answer does not exist or has expired.' });
    }
    if (url.pathname === '/api/air') {
      if (!allowed(ip, 'air', 60)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' });
      if (!hasAaiKey()) return send(req, res, 200, { available: false });
      return send(req, res, 200, { available: true, ...(await air()) });
    }
    // Schools and kindergartens with an AAI sensor, most polluted first (for decision-makers: where to act first)
    if (url.pathname === '/api/outdoor') {
      if (!allowed(ip, 'air', 60)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' });
      if (!hasAaiKey()) return send(req, res, 200, { available: false });
      try {
        return send(req, res, 200, { available: true, ...(await outdoorPlan()) });
      } catch {
        return send(req, res, 503, { error: 'The AAI data is not available right now, try again in a minute.' });
      }
    }
    // Taza for inDrive: the daily message for drivers and riders, ready for a push or an in-app banner.
    // Public numbers only (no personal data), so any partner app may call it (CORS open, no cookies).
    if (url.pathname === '/api/partner/brief') {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=60' };
      if (!allowed(ip, 'air', 60)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' }, undefined, cors);
      if (!hasAaiKey()) return send(req, res, 200, { available: false }, undefined, cors);
      const lang = String(url.searchParams.get('lang') || 'en').slice(0, 5), role = String(url.searchParams.get('role') || '').slice(0, 10);
      // The best and worst hours are a bonus: never wait more than 4 seconds for them
      const plan = await Promise.race([outdoorPlan().catch(() => null), new Promise(r => setTimeout(() => r(null), 4000))]);
      // An optional point (pickup, or where a driver waits): used for this answer only, never logged or stored
      const lat = Number.parseFloat(url.searchParams.get('lat')), lng = Number.parseFloat(url.searchParams.get('lng'));
      const point = inAlmaty(lat, lng) ? { lat, lng } : null;
      const stations = point ? (await getStations().catch(() => null))?.stations : null;
      const host = /^[\w.-]{1,100}(:\d{1,5})?$/.test(req.headers.host || '') ? req.headers.host : 'localhost';
      const origin = /^https:\/\//.test(process.env.PUBLIC_URL || '') ? process.env.PUBLIC_URL.replace(/\/+$/, '')
        : `${process.env.TRUST_PROXY === 'cloudflare' ? 'https' : 'http'}://${host}`;
      if (point) cors['Cache-Control'] = 'no-store';
      return send(req, res, 200, partnerBrief({ air: await air(), plan, lang, role, point, stations, origin }), undefined, cors);
    }
    // Search only, no AI: the best passages from AAI's research with title, page and a link that opens on that page.
    // For other assistants that write the answer themselves (the WhatsApp agent). Several queries can be sent at
    // once, separated by "|" (the same question in English, Russian and Kazakh finds reports in every language).
    if (url.pathname === '/api/search') {
      if (!allowed(ip, 'search', 60)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' });
      // q, or the names an assistant may use instead (a voice agent once called it with the question elsewhere)
      const p = url.searchParams;
      const q = String(p.get('q') || p.get('query') || p.get('question') || p.get('text') || '').slice(0, 400).trim();
      // An empty call is answered with what to do (an agent reads this text), not with an error the agent turns
      // into "AAI's research does not cover it"
      if (q.length < 2) return send(req, res, 200, { found: 0, results: [], error: 'No search words were sent. Call taza_search_research again with the question in q, as keywords in English, Russian and Kazakh separated by |, for example: kebab houses air | шашлычные воздух | кәуапхана ауа.' });
      const lang = ['en', 'ru', 'kk'].includes(url.searchParams.get('lang')) ? url.searchParams.get('lang') : null;
      const k = Math.min(8, Math.max(1, Number.parseInt(url.searchParams.get('k'), 10) || 7));
      // An assistant often searches with the question itself ("сколько машин в Алматы"); AAI's reports say "registered
      // vehicles" ("зарегистрировано автомобилей", "тіркелген автокөлік"), so a question about cars gets those words too
      const CARS = /\b(cars?|vehicles?)\b|машин|автомобил|көлік/i;
      // and a question about the low emission zone, the words of AAI's answer on its status ("LEZ … technical mode")
      const LEZ = /\bLEZ\b|low.emission|низк\w* выброс|низкоэмисс|төмен (шығарынд|эмисс)/i;
      const reportWords = s => {
        const kk = /[әғқңөұүһі]/i.test(s), ru = /[а-яё]/i.test(s);
        if (CARS.test(s)) s += kk ? ' тіркелген автокөлік саны' : ru ? ' зарегистрировано автомобилей' : ' vehicles registered';
        if (LEZ.test(s)) s += kk ? ' LEZ аймақ техникалық режим' : ru ? ' LEZ зона технический режим' : ' LEZ pilot technical mode';
        // a power plant going over to gas: AAI's answer gives the change in gross emissions in thousand tonnes a year
        if (/\b(chp|tpp)|тэц|жэо/i.test(s) && /\bgas\b|газ/i.test(s))
          s += kk ? ' жалпы шығарындылар мың тонна жылына' : ru ? ' валовых выбросов тыс. тонн в год' : ' gross emissions thousand tonnes per year';
        return s;
      };
      const queries = q.split('|').map(s => s.trim()).filter(s => s.length > 1).slice(0, 4).map(reportWords);
      // heart diseases: the Ministry's figures AAI quotes are in Russian and say "системы кровообращения"
      if (HEART.test(q)) queries.push(HEART_RU);
      // The same passage in another language is skipped (dedupe), so the slots carry different facts
      const ranked = search(index, queries, { limit: 12, maxPerDoc: 2, neighbors: true, dedupe: true, fresh: SEARCH_OPTS.fresh });
      // The best k by relevance, whatever their language: putting the asker's language first BEFORE choosing pushed out
      // facts that exist in one language only (the LEZ running since 28 April is in a Russian media answer). AAI's newest
      // material (last 45 days) keeps one of the k slots when it was found at all.
      const since = new Date(Date.now() - SEARCH_OPTS.fresh.days * 864e5).toISOString().slice(0, 10);
      // AAI's two newest matching passages (the current status of a policy, a plant or the zone) keep a slot each
      // and the best passage in the asker's language is always in (when the other languages' words were weak, as in
      // "kebab houses | шаурма кебаб", it is often the one that answers). Must-haves first, then the rest by relevance.
      const isNew = r => r.date && r.date >= since;
      const bestOwn = lang && ranked.find(r => r.lang === lang);
      const must = [...new Set([bestOwn, ...ranked.filter(isNew).slice(0, 2)].filter(Boolean))].slice(0, Math.max(1, k - 2));
      let found = [...must, ...ranked.filter(r => !must.includes(r))].slice(0, k);
      // kept in relevance order
      found.sort((a, b) => ranked.indexOf(a) - ranked.indexOf(b));
      // Within those, the asker's language first
      if (lang) found = [...found.filter(r => r.lang === lang), ...found.filter(r => r.lang !== lang)];
      // From each page, the paragraphs that share the most words with the question (kept in page order, up to ~1,200 characters)
      const words = new Set(queries.flatMap(tokenize));
      // Rare words count more when choosing the paragraph ("Turksib" over "cigarettes", which every page of the report has)
      const idf = w => Math.log(1 + (index.N - (index.df.get(w) || 0) + 0.5) / ((index.df.get(w) || 0) + 0.5));
      // The best-matching paragraph and the ones right after it (the figures usually follow the sentence that
      // names the topic: "…95% ready." → "emissions fall from 37.1 to 2.7 thousand t"), up to ~2,500 characters
      const pick = (blocks, withBest = false) => {
        const list = (blocks || []).map(b => b.replace(/\s+/g, ' ').trim());
        // a paragraph that holds measured figures (µg/m³, %, "times") is the more likely answer
        const score = list.map(b => [...new Set(tokenize(b).filter(w => words.has(w)))].reduce((s, w) => s + idf(w), 0)
          + (/\d\s?(мкг|µg|μg|%|раз|times|есе|тыс|мың|thousand)/i.test(b) ? 2 : 0));
        const i = score.indexOf(Math.max(...score));
        // the second-best paragraph somewhere else in the text: a summary line ("Turksib … 776 cigarettes") and the
        // explanation further down often both match, and the figure asked about may be in either
        const j = score.map((s, k) => [s, k]).filter(([, k]) => k < i - 1 || k > i + 2).sort((a, b) => b[0] - a[0])[0]?.[1];
        // best paragraph first, the one after it, the second-best and the one after it, then the rest around the best,
        // kept in their original order
        const order = [i, i + 1, j, j + 1, i + 2, i - 1, i + 3, i - 2].filter(k => k != null && k >= 0 && k < list.length);
        const keep = new Set(); let len = 0;
        for (const k of order) { if (len && len + list[k].length > 2800) continue; keep.add(k); len += list[k].length; if (len > 2500) break; }
        const text = [...keep].sort((a, b) => a - b).map(k => list[k]).join(' ').slice(0, 2900);
        return withBest ? { text, best: i } : text;
      };
      // An article (no pages) is searched as a whole for its best paragraph: the figure asked about is
      // often in another part of it ("Turksib … 776 cigarettes" in the key findings; CHP-2's 37.1 → 2.7 in the answer
      // to another question). A media answer then says which question that paragraph answers.
      // A report (PDF) is searched across its pages too, and the page and link then point to the page of that paragraph
      // (Turksib's 776 cigarettes are on page 2 of the 2025 report, while page 3 matched the search)
      const whole = r => {
        if (!(r.kind === 'article' || (r.kind === 'report' && r.page))) return { text: pick(r.blocks), section: r.section, page: r.page ?? null, url: r.url || null };
        const parts = index.items.filter(it => it.chunk.doc === r.doc).map(it => it.chunk);
        const owner = parts.flatMap(c => c.blocks.map(() => c));
        const { text, best } = pick(parts.flatMap(c => c.blocks), true);
        const at = owner[best] || r;
        const page = r.page ? at.page ?? r.page : null;
        const url = r.url && page ? r.url.replace(/#page=\d+$/, '') + `#page=${page}` : r.url || null;
        return { text, section: at.section ?? r.section, page, url };
      };
      const results = found.slice(0, k).map((r, i) => { const w = whole(r); return { n: i + 1, title: r.title, page: w.page, url: w.url,
        answer_to_question: w.section ? `${w.section.n}: ${w.section.q}` : undefined, published_online: r.url ? undefined : false, lang: r.lang, date: r.date || null,
        text: w.text }; })
        // two sections of one report can now lead to the same best paragraph: the copy goes, and the numbering follows
        .filter((r, i, all) => all.findIndex(x => x.text === r.text) === i).map((r, i) => ({ ...r, n: i + 1 }));
      // A passage that points to another publication Taza has (an AAI project page → its special project with The
      // Steppe, which holds the figures) brings that publication's best-matching passage too, so an assistant whose
      // search words missed it still gets the detailed answer (at most two added)
      const byUrl = new Map(index.docs.filter(d => d.url).map(d => [d.url.split('#')[0], d]));
      let added = 0;
      for (const r of [...results]) {
        for (const link of r.text.match(/https?:\/\/[^\s)»"<]+/g) || []) {
          let d = byUrl.get(link);
          try { d ||= byUrl.get(encodeURI(decodeURI(link))); } catch {}
          if (!d || added >= 2 || results.some(x => x.url && x.url.split('#')[0] === d.url)) continue;
          // the best paragraph of the whole publication (with the ones after it), not just its best section
          const all = index.items.filter(it => it.chunk.doc === d.id).flatMap(it => it.chunk.blocks);
          if (!all.length) continue;
          results.push({ n: results.length + 1, title: d.title, page: null, url: d.url, lang: d.lang, date: d.date || null,
            linked_from: r.n, text: pick(all) });
          added++;
        }
      }
      return send(req, res, 200, { query: queries, results, found: results.length,
        note: results.length ? 'Quote these passages exactly and give the title, page and link. If they do not answer the question, say AAI research does not cover it.' : 'Nothing in AAI research matches. Say so; do not guess.' });
    }
    if (url.pathname === '/api/compare') {
      if (!allowed(ip, 'air', 60)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' });
      if (!hasAaiKey()) return send(req, res, 200, { available: false });
      const q = Object.fromEntries(['type', 'a', 'b', 'year'].map(k => [k, String(url.searchParams.get(k) || '').slice(0, 20)]));
      try {
        return send(req, res, 200, { available: true, ...(await compareAir(q)) });
      } catch (err) {
        return send(req, res, 400, { error: /^(Pick|Unknown)/.test(err.message) ? err.message : 'The AAI data is not available right now, try again in a minute.' });
      }
    }
    if (url.pathname === '/api/schools') {
      if (!allowed(ip, 'air', 60)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' });
      if (!hasAaiKey()) return send(req, res, 200, { available: false });
      const { stations, meta } = await getStations();
      const SCHOOL = /mektep|mektebi|litsei|gimnaziya|школ|мектеп|лицей|гимназ/i, KINDER = /balabaq|böbekjai|балабақша|детск/i;
      const list = stations.filter(s => SCHOOL.test(s.name) || KINDER.test(s.name))
        .map(s => ({ id: s.id, name: s.name, pm25: s.pm25, category: s.category, lat: s.lat, lng: s.lng, kind: SCHOOL.test(s.name) ? 'school' : 'kindergarten' }))
        .sort((a, b) => b.pm25 - a.pm25);
      return send(req, res, 200, { available: true, updated: meta?.generated_at || null, total: list.length,
        above_who: list.filter(s => s.pm25 > 15).length, above_kz: list.filter(s => s.pm25 > 35).length, schools: list });
    }
    if (url.pathname === '/api/feedback' && req.method === 'POST') {
      if (!allowed(ip, 'feedback', 30)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' });
      const { id, vote } = await readJson(req);
      if (!isAnswerId(id) || !['up', 'down', null].includes(vote ?? null)) return send(req, res, 400, { error: 'Invalid feedback.' });
      const hit = recent.get(id);
      if (!hit) return send(req, res, 404, { error: 'This answer is too old to rate.' });
      // No question text: only the vote, the model and the route, so the dashboard can show what helps
      appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), type: 'feedback', id, vote: vote ?? null,
        model: hit.result.model, route: hit.result.route, found: hit.result.found }) + '\n');
      statsCache = null;
      return send(req, res, 200, { ok: true });
    }
    // ---------- Admin: the AAI team's accounts, research, settings and activity ----------
    if (url.pathname.startsWith('/api/admin/')) {
      if (!process.env.ADMIN_TOKEN && !cfg.listUsers().length) return send(req, res, 403, { error: 'The admin area is turned off. Set ADMIN_TOKEN on the server.' });
      if (!allowed(ip, 'admin', 60)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' });
      // Sign in with a username and password (team members), or with the owner's admin token
      const tooMany = () => send(req, res, 429, { error: 'Too many failed attempts. Wait a minute and try again.' });
      if (url.pathname === '/api/admin/login' && req.method === 'POST') {
        const ipFails = failures('adminfail', ip);
        if (ipFails >= maxFails()) return tooMany();
        strike('adminfail', ip);
        const { username, password, token } = await readJson(req);
        if (typeof token === 'string' && token) {
          if (!isOwnerToken(token)) { cfg.audit({ username: 'someone' }, 'login_failed', { user: 'owner token', ip_hint: ipHint(ip) }); return send(req, res, 401, { error: 'Wrong admin token.' }); }
          unstrike('adminfail', ip);
          return send(req, res, 200, { token: cfg.ownerSession(), user: cfg.OWNER });
        }
        // Per account as well (many addresses guessing one password), but an address with no failed attempts
        // always gets through, so nobody can lock a team member out of their own account
        const acct = String(username || '').trim().toLowerCase().slice(0, 60);
        if (ipFails > 0 && failures('adminfail-user', acct) >= 30) return tooMany();
        let r;
        try { r = await cfg.login(username, password); }
        catch (err) { if (err instanceof cfg.BusyError) return tooMany(); throw err; }
        if (!r) {
          strike('adminfail-user', acct);
          cfg.audit({ username: 'someone' }, 'login_failed', { user: acct || '(empty)', ip_hint: ipHint(ip) });
          return send(req, res, 401, { error: 'Wrong username or password.' });
        }
        unstrike('adminfail', ip);
        return send(req, res, 200, r);
      }
      const user = adminUser(req);
      if (!user) {
        if (failures('adminfail', ip) >= maxFails()) return tooMany();
        strike('adminfail', ip);
        return send(req, res, 401, { error: 'Please sign in again.' });
      }
      const need = perm => {
        if (cfg.can(user, perm)) return true;
        send(req, res, 403, { error: 'Your role cannot do this. Ask a Super Admin.' });
        return false;
      };
      const json = async () => { const b = await readJson(req, 20_000); return b && typeof b === 'object' ? b : {}; };
      const fail = err => send(req, res, 400, { error: err.message });
      if (url.pathname === '/api/admin/me' && req.method === 'GET') return send(req, res, 200, { user, perms: cfg.permsOf(user) });
      if (url.pathname === '/api/admin/password' && req.method === 'POST') {
        if (failures('adminfail', ip) >= maxFails()) return tooMany();
        strike('adminfail', ip);
        const b = await json();
        try { await cfg.changeOwnPassword(user, req.headers['x-admin-token'], b.current, b.next); unstrike('adminfail', ip); return send(req, res, 200, { ok: true }); }
        catch (err) {
          if (err instanceof cfg.BusyError) { unstrike('adminfail', ip); return tooMany(); }
          if (!/current password/.test(err.message)) unstrike('adminfail', ip);
          return fail(err);
        }
      }
      // A new account (or a password set by someone else) must choose its own password before anything else
      if (user.must_change && url.pathname !== '/api/admin/logout') return send(req, res, 403, { error: 'Choose a new password first.', must_change: true });
      if (url.pathname === '/api/admin/logout' && req.method === 'POST') {
        cfg.logout(req.headers['x-admin-token']);
        return send(req, res, 200, { ok: true });
      }
      // ----- Settings (Super Admin): AI provider, model and key -----
      if (url.pathname === '/api/admin/settings' && req.method === 'GET') {
        if (!need('settings')) return;
        return send(req, res, 200, { ai: cfg.aiView(), instructions: cfg.instructionsView(), site: cfg.site(), limits: cfg.LIMITS,
          providers: cfg.AI_PROVIDERS.map(id => ({ id, label: PROVIDERS[id].label, env_key: Boolean(envKey(id)) })),
          defaults: { login_failures_per_minute: 5, questions_per_minute: QUESTIONS_PER_MINUTE, daily_questions_per_ip: DAILY_QUESTIONS, daily_budget_usd: DAILY_BUDGET },
          spent_today_usd: +spent.usd.toFixed(3) });
      }
      if (url.pathname === '/api/admin/settings/ai' && req.method === 'POST') {
        if (!need('settings')) return;
        const b = await json();
        const cur = cfg.aiChoice();
        const provider = b.provider ?? cur.provider ?? 'anthropic';
        if (!cfg.AI_PROVIDERS.includes(provider)) return send(req, res, 400, { error: 'Unknown provider.' });
        try {
          if (b.clear_key === true) {
            // Removing the only key of the provider the site uses would stop every answer
            if (provider === defaultProvider() && !envKey(provider)) return send(req, res, 400, { error: 'The site is using this key right now. Switch to another provider first, or paste a new key instead.' });
            const ai = cfg.setAi(user, { clear_key: true, target: provider });
            clearModelCache(); answers.clear();
            return send(req, res, 200, { ai });
          }
          const model = typeof b.model === 'string' && b.model ? b.model : (provider === cur.provider && cur.model) || PROVIDERS[provider].model();
          if (!model) return send(req, res, 400, { error: 'Choose a model first.' });
          if (!/^[\w.:/@-]{1,120}$/.test(model)) return send(req, res, 400, { error: 'Invalid model name.' });
          if (b.key !== undefined && b.key !== null && b.key !== '' && !validKey(b.key)) return send(req, res, 400, { error: 'This does not look like an API key.' });
          const useKey = validKey(b.key) || PROVIDERS[provider].key();
          if (!useKey) return send(req, res, 400, { error: 'Add an API key for this provider first.' });
          // A real call with this key and model before anything is saved
          try { await testModel(provider, model, useKey); }
          catch (err) { return send(req, res, 400, { error: `Not saved. ${adminProviderError(err)}` }); }
          const ai = cfg.setAi(user, { provider, model, key: validKey(b.key) });
          clearModelCache(); answers.clear();
          prewarm();
          return send(req, res, 200, { ai, tested: true });
        } catch (err) { return fail(err); }
      }
      // Lists the models a key can use: the key typed on the page (not saved), or the saved one
      if (url.pathname === '/api/admin/settings/models' && req.method === 'POST') {
        if (!need('settings')) return;
        const b = await json();
        if (!cfg.AI_PROVIDERS.includes(b.provider)) return send(req, res, 400, { error: 'Unknown provider.' });
        const typed = validKey(b.key);
        if (!typed && !PROVIDERS[b.provider].key()) return send(req, res, 200, { ok: false, models: [], error: 'No API key yet for this provider.' });
        try { return send(req, res, 200, { ok: true, models: await listModels(b.provider, typed) }); }
        catch (err) { return send(req, res, 200, { ok: false, models: [], error: adminProviderError(err) }); }
      }
      // ----- Settings (Super Admin): the assistant's instructions -----
      if (url.pathname === '/api/admin/settings/instructions' && req.method === 'POST') {
        if (!need('settings')) return;
        try { const view = cfg.setInstructions(user, (await json()).text); answers.clear(); return send(req, res, 200, view); }
        catch (err) { return fail(err); }
      }
      if (url.pathname === '/api/admin/settings/instructions/restore' && req.method === 'POST') {
        if (!need('settings')) return;
        try { const view = cfg.restoreInstructions(user, Number((await json()).version)); answers.clear(); return send(req, res, 200, view); }
        catch (err) { return fail(err); }
      }
      // Try instructions on one question before saving them (not cached, not saved)
      if (url.pathname === '/api/admin/settings/instructions/try' && req.method === 'POST') {
        if (!need('settings')) return;
        if (!allowed(ip, 'trydraft', 6)) return send(req, res, 429, { error: 'Too many tries, wait a minute.' });
        const b = await json();
        let text;
        try { text = cfg.checkInstructions(b.text ?? ''); } catch (err) { return fail(err); }
        if (typeof b.question !== 'string' || b.question.trim().length < 3 || b.question.length > 500) return send(req, res, 400, { error: 'Ask a question between 3 and 500 characters.' });
        if (overBudget()) return send(req, res, 503, { error: "Today's AI budget is used up." });
        try {
          const r = await withInstructions(text, () => ask(index, b.question.trim(), { provider: defaultProvider() }));
          spent.usd += typeof r.cost_usd === 'number' ? r.cost_usd : UNKNOWN_PRICE_USD;
          return send(req, res, 200, { answer: r.text, sources: (r.sources || []).length, model: r.model, found: r.found });
        } catch (err) { return send(req, res, 502, { error: adminProviderError(err) }); }
      }
      // ----- Settings (Super Admin): what the site shows and its limits -----
      if (url.pathname === '/api/admin/settings/site' && req.method === 'POST') {
        if (!need('settings')) return;
        try { return send(req, res, 200, { site: cfg.setSite(user, await json()) }); }
        catch (err) { return fail(err); }
      }
      // ----- Team accounts and roles (Super Admin) -----
      if (url.pathname === '/api/admin/users' && req.method === 'GET') {
        if (!need('users')) return;
        return send(req, res, 200, { users: cfg.listUsers(), roles: cfg.ROLES });
      }
      if (url.pathname === '/api/admin/users/create' && req.method === 'POST') {
        if (!need('users')) return;
        try { return send(req, res, 200, { user: cfg.createUser(user, await json()) }); } catch (err) { return fail(err); }
      }
      if (url.pathname === '/api/admin/users/update' && req.method === 'POST') {
        if (!need('users')) return;
        try { return send(req, res, 200, { user: cfg.updateUser(user, await json()) }); } catch (err) { return fail(err); }
      }
      if (url.pathname === '/api/admin/users/delete' && req.method === 'POST') {
        if (!need('users')) return;
        try { cfg.deleteUser(user, (await json()).id); return send(req, res, 200, { ok: true }); } catch (err) { return fail(err); }
      }
      // ----- Activity log: who changed what, and when -----
      if (url.pathname === '/api/admin/activity' && req.method === 'GET') {
        if (!need('activity')) return;
        return send(req, res, 200, { activity: cfg.activity(300) });
      }
      if (url.pathname === '/api/admin/gaps' && req.method === 'GET') {
        if (!need('gaps')) return;
        let refresh = url.searchParams.get('refresh') === '1';
        if (refresh && !cfg.can(user, 'settings')) {
          if (Date.now() - lastGapsRefresh < 600_000) refresh = false;
          else lastGapsRefresh = Date.now();
        }
        try { return send(req, res, 200, await researchGaps(refresh)); }
        catch (err) { return send(req, res, err instanceof BudgetError ? 503 : 502, { error: err instanceof BudgetError ? 'Today\x27s AI budget is used up.' : 'Could not group the questions right now.' }); }
      }
      if (url.pathname === '/api/admin/uploads' && req.method === 'GET') {
        if (!need('research')) return;
        return send(req, res, 200, uploads.list().map(u => ({ ...u, chunks: index.items.filter(i => i.chunk.doc === u.id).length })));
      }
      if (url.pathname === '/api/admin/upload' && req.method === 'POST') {
        if (!need('research')) return;
        const meta = uploadMeta(req);
        if (meta.error) return send(req, res, 400, { error: meta.error });
        const buf = await readBody(req, MAX_PDF_BYTES);
        if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') return send(req, res, 400, { error: 'This file is not a PDF.' });
        const entry = await uploads.add(buf, meta);
        reindex();
        console.log(`Research added: ${entry.id} "${entry.title}" (${entry.pages} pages, ${entry.chunks} sections)`);
        cfg.audit(user, 'research_added', { id: entry.id, title: entry.title });
        // A 5-point summary in three languages, and (if asked) a message to the bot's "new research" subscribers
        let summary = null, notified = 0;
        try {
          if (!overBudget()) {
            const text = index.items.filter(i => i.chunk.doc === entry.id).map(i => i.chunk.blocks.join(' ')).join(' ');
            const r = await summarizeResearch(entry.title, text);
            if (typeof r.cost_usd === 'number') spent.usd += r.cost_usd;
            summary = r.summary;
            uploads.update(entry.id, { summary });
          }
        } catch (err) { console.warn('Research summary failed:', err.message); }
        if (summary && req.headers['x-notify'] === '1' && bot?.announceResearch) {
          notified = await bot.announceResearch({ ...entry, summary }).catch(err => { console.warn('Announcing research failed:', err.message); return 0; });
        }
        return send(req, res, 200, { ...entry, summary, notified });
      }
      // The research library: automatic updates from air.org.kz, and hiding or showing any source
      if (url.pathname === '/api/admin/library' && req.method === 'GET') {
        if (!need('library')) return;
        return send(req, res, 200, { auto: library.state(), sources: allSources() });
      }
      if (url.pathname === '/api/admin/library/check' && req.method === 'POST') {
        if (!need('library')) return;
        try { return send(req, res, 200, await libraryCheck()); }
        catch (err) { return send(req, res, 502, { error: 'Could not reach air.org.kz right now.' }); }
      }
      if (url.pathname === '/api/admin/library/auto' && req.method === 'POST') {
        if (!need('library')) return;
        const { enabled } = await readJson(req);
        if (typeof enabled !== 'boolean') return send(req, res, 400, { error: 'Send enabled: true or false.' });
        library.setAuto(enabled);
        cfg.audit(user, 'library_auto', { enabled });
        return send(req, res, 200, { auto: library.state() });
      }
      if (url.pathname === '/api/admin/library/hide' && req.method === 'POST') {
        if (!need('library')) return;
        const { key, hidden } = await readJson(req);
        if (typeof key !== 'string' || typeof hidden !== 'boolean' || !allSources().some(s => s.key === key)) return send(req, res, 400, { error: 'Unknown source.' });
        library.setHidden(key, hidden);
        cfg.audit(user, hidden ? 'source_hidden' : 'source_shown', { key });
        reindex();
        return send(req, res, 200, { key, hidden, sources: index.docs.length });
      }
      if (url.pathname === '/api/admin/delete' && req.method === 'POST') {
        if (!need('research')) return;
        const { id } = await readJson(req);
        if (!isUploadId(id) || !uploads.remove(id)) return send(req, res, 404, { error: 'Unknown document.' });
        reindex();
        cfg.audit(user, 'research_removed', { id });
        return send(req, res, 200, { removed: id });
      }
      return send(req, res, 404, { error: 'Not found' });
    }
    // Uploaded research PDFs (opened from an answer's source link), sandboxed so a PDF can't run scripts on this site
    const up = url.pathname.match(/^\/research\/(up-[a-z0-9]{6,24})\.pdf$/);
    if (up) {
      const file = uploads.pdfPath(up[1]);
      if (!file) return send(req, res, 404, 'Not found', 'text/plain; charset=utf-8');
      return send(req, res, 200, readFileSync(file), 'application/pdf',
        { 'Content-Security-Policy': 'sandbox', 'Content-Disposition': `inline; filename="${up[1]}.pdf"`, 'Cache-Control': 'private, max-age=3600' });
    }
    // Latest accuracy test (scripts/eval.mjs): public summary and the questions with expected facts
    if (url.pathname === '/api/eval') {
      if (!allowed(ip, 'stats', 30)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' });
      if (!teamViewer(req, ip)) return send(req, res, 200, { available: false }); // part of the team dashboard
      return send(req, res, 200, evalSummary());
    }
    const st = url.pathname.match(/^\/api\/station\/(\d{1,9})$/);
    if (st) {
      if (!hasAaiKey()) return send(req, res, 200, { available: false });
      if (!allowed(ip, 'station', 40)) return send(req, res, 429, { error: 'Too many requests, wait a minute.' });
      const id = Number(st[1]);
      let known = false;
      try { known = (await getStations()).stations.some(s => s.id === id); } catch {}
      if (!known) return send(req, res, 404, { available: true, error: 'Unknown sensor.' });
      try { return send(req, res, 200, { available: true, ...(await getStationDetail(id)) }); }
      catch { return send(req, res, 200, { available: true, error: 'This sensor has no data right now.' }); }
    }
    // Voice agent: a short-lived signed URL, so the ElevenLabs key never reaches the browser
    if (url.pathname === '/api/voice/session') {
      const cfgPath = join(here, 'data', 'voice-agent.json');
      if (!process.env.ELEVENLABS_API_KEY || !existsSync(cfgPath)) return send(req, res, 200, { available: false });
      if (!allowed(ip, 'voice', 3)) return send(req, res, 429, { error: 'Too many voice sessions, wait a minute.' });
      const { agent_id } = JSON.parse(readFileSync(cfgPath, 'utf8'));
      const r = await fetch(`https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(agent_id)}`,
        { headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY }, signal: AbortSignal.timeout(10_000) });
      if (!r.ok) return send(req, res, 502, { error: 'The voice service is not available right now.' });
      return send(req, res, 200, { available: true, signed_url: (await r.json()).signed_url });
    }
    if (url.pathname === '/api/sources') {
      return send(req, res, 200, index.docs.map(d => ({ title: d.title, lang: d.lang, date: d.date, url: d.url, pages: d.pages, kind: d.kind })));
    }
    if (url.pathname.startsWith('/api/')) return send(req, res, 404, { error: 'Not found' });
    return serveStatic(req, res, url.pathname);
  } catch (err) {
    if (err.status) return send(req, res, err.status, { error: err.message });
    console.error('Request failed:', err.message);
    return send(req, res, 500, { error: 'Something went wrong. Try again.' });
  }
});
server.headersTimeout = 20_000;
server.requestTimeout = 120_000;

const HOST = process.env.HOST || '127.0.0.1';
server.listen(PORT, HOST, async () => {
  const providers = await listProviders();
  const ready = providers.filter(p => p.ready).map(p => p.id);
  console.log(`Taza Copilot on http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT} | AI providers: ${ready.join(', ') || 'none (demo mode)'} | live data: ${hasAaiKey() ? 'on' : 'off'} | ${index.docs.length} sources, ${index.N} sections | AI budget $${budget()}/day ($${spent.usd.toFixed(3)} used today)`);
  // Keep AAI data warm in the background so no question waits for the API
  await warm().catch(() => {});
  setInterval(() => warm().catch(() => {}), 4 * 60_000).unref();
  // Telegram bot, sharing the same answers, cache, budget and accuracy log
  if (process.env.TELEGRAM_BOT_TOKEN) {
    bot = startTelegram({
      onReady: username => { botUsername = username; },
      token: process.env.TELEGRAM_BOT_TOKEN.trim(), sourceCount: index.docs.length, dataDir: join(here, 'data'),
      publicUrl: /^https:\/\//.test(process.env.PUBLIC_URL || '') ? process.env.PUBLIC_URL : null,
      askQuestion: (q, onEvent, { mode } = {}) => answerQuestion(q, { channel: 'telegram', onEvent: onEvent || undefined, mode: mode === 'factcheck' ? 'factcheck' : 'answer' }),
      transcribe: hasStt() ? transcribe : null, // voice notes, with the ElevenLabs key
      // AAI team chats for the weekly research-gaps report (TELEGRAM_ADMIN_CHATS=123,456; ids from the bot's /myid)
      gapsFn: () => researchGaps(), teamChats: String(process.env.TELEGRAM_ADMIN_CHATS || '').split(',').map(s => s.trim()).filter(Boolean),
    });
  }
  prewarm();
});

// Pre-answer the suggested questions (on Anthropic's fast model), one after another, so they open instantly.
// Runs at start and again after the Super Admin changes the AI settings (which empties the answer cache).
let prewarming = false;
async function prewarm() {
  if (prewarming || process.env.PREWARM === 'off' || defaultProvider() !== 'anthropic' || !PROVIDERS.anthropic.key()) return;
  prewarming = true;
  try {
    for (const q of ALL_SUGGESTED) {
      if (overBudget()) break;
      if (cached(q, 'anthropic', SUGGESTED_MODEL)) continue;
      try { const r = await ask(index, q, { provider: 'anthropic', model: SUGGESTED_MODEL }); remember(q, 'anthropic', SUGGESTED_MODEL, r); if (typeof r.cost_usd === 'number') spent.usd += r.cost_usd; }
      catch (err) { console.warn('Pre-answer failed:', err.message); if (err?.status === 401) break; }
    }
    console.log('Suggested questions ready');
  } finally { prewarming = false; }
}

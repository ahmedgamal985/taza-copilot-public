// Settings the AAI team changes from the admin page, without touching the code:
// the AI provider, model and key, the assistant's extra instructions, the site's limits and texts,
// and the team's accounts and roles. Saved in data/ (copied to R2 like the other data files).
//
// Security:
// - API keys are encrypted (AES-256-GCM) with a key derived from SETTINGS_SECRET or ADMIN_TOKEN, and are
//   never sent back to the browser: the page only learns that a key is set and its last 4 characters.
// - Passwords are hashed with scrypt and a salt per user. Sessions are random tokens stored only as hashes.
// - Every change is written to data/audit.jsonl (who, what, when), never with a key or a password.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, appendFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const ROLES = ['super_admin', 'admin', 'editor', 'viewer'];
// What each role may do. Super Admin may do everything, including settings and accounts.
const PERMS = {
  super_admin: ['*'],
  admin: ['research', 'library', 'gaps', 'activity'],
  editor: ['research', 'library'],
  viewer: ['gaps'],
};
export const can = (user, perm) => Boolean(user) && (PERMS[user.role] || []).some(p => p === '*' || p === perm);
export const permsOf = user => (user ? PERMS[user.role] || [] : []);

export const AI_PROVIDERS = ['anthropic', 'openai', 'openrouter', 'deepinfra'];
export const LIMITS = {
  questions_per_minute: [1, 120], daily_questions_per_ip: [1, 5000], daily_budget_usd: [0, 1000],
  login_failures_per_minute: [3, 20],
};
const DEFAULT_SITE = { visitor_models: false, questions_per_minute: null, daily_questions_per_ip: null, daily_budget_usd: null, login_failures_per_minute: null,
  notice: { en: '', ru: '', kk: '' }, suggested: null };
const MAX_INSTRUCTIONS = 4000;
const SESSION_MS = 12 * 3600_000;

let files = null;
let settings = null;
let accounts = null;

const readJson = (f, d) => { try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : d; } catch { return d; } };
const writeJson = (f, v) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f + '.tmp', JSON.stringify(v, null, 1)); renameSync(f + '.tmp', f); };

export function initSettings(paths) {
  files = paths;
  settings = readJson(files.settings, {});
  settings.ai ||= { provider: null, model: null, keys: {} };
  settings.ai.keys ||= {};
  settings.instructions ||= { text: '', version: 0, by: null, at: null, history: [] };
  settings.site = { ...DEFAULT_SITE, ...(settings.site || {}), notice: { ...DEFAULT_SITE.notice, ...(settings.site?.notice || {}) } };
  accounts = readJson(files.accounts, {});
  accounts.users ||= [];
  accounts.sessions ||= [];
  trimAudit();
}
const saveSettings = () => writeJson(files.settings, settings);
const saveAccounts = () => writeJson(files.accounts, accounts);

// The activity log keeps its newest 5000 entries (checked every 200 writes and at start)
let auditWrites = 0;
function trimAudit() {
  try {
    if (!existsSync(files.audit)) return;
    const lines = readFileSync(files.audit, 'utf8').split('\n').filter(Boolean);
    if (lines.length > 5000) { writeFileSync(files.audit + '.tmp', lines.slice(-5000).join('\n') + '\n'); renameSync(files.audit + '.tmp', files.audit); }
  } catch (err) { console.warn('Trimming the activity log failed:', err.message); }
}
export function audit(user, action, detail = {}) {
  const row = { at: new Date().toISOString(), by: user?.username || 'system', role: user?.role || null, action, ...detail };
  try { appendFileSync(files.audit, JSON.stringify(row) + '\n'); } catch (err) { console.warn('Audit log failed:', err.message); }
  if (++auditWrites % 200 === 0) trimAudit();
}
export function activity(limit = 200) {
  if (!existsSync(files.audit)) return [];
  const lines = readFileSync(files.audit, 'utf8').trim().split('\n').filter(Boolean);
  return lines.slice(-limit).reverse().map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

// ---------- API keys, encrypted at rest ----------
// SETTINGS_SECRET (its own random secret) is preferred, so changing ADMIN_TOKEN never makes saved keys unreadable.
// Keys saved earlier with ADMIN_TOKEN can still be read, and are saved under SETTINGS_SECRET the next time they change.
const secrets = () => [process.env.SETTINGS_SECRET, process.env.ADMIN_TOKEN].map(s => (s || '').trim()).filter(s => s.length >= 16);
export const canStoreKeys = () => secrets().length > 0;
const keyFrom = s => createHash('sha256').update('taza-settings:' + s).digest();
function encrypt(text) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', keyFrom(secrets()[0]), iv, { authTagLength: 16 });
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map(b => b.toString('base64')).join('.');
}
function decrypt(blob) {
  const [iv, tag, data] = String(blob).split('.').map(s => Buffer.from(s, 'base64'));
  if (!iv || iv.length !== 12 || !tag || tag.length !== 16 || !data) return null;
  for (const s of secrets()) {
    try {
      const d = createDecipheriv('aes-256-gcm', keyFrom(s), iv, { authTagLength: 16 });
      d.setAuthTag(tag);
      return Buffer.concat([d.update(data), d.final()]).toString('utf8');
    } catch { /* try the next secret */ }
  }
  return null;
}
// The key saved on the admin page for a provider (null if none, or if it can no longer be read)
export function storedKey(provider) {
  const k = settings?.ai.keys[provider];
  return k?.enc ? decrypt(k.enc) : null;
}
// What the AI settings look like to the admin page: never the keys themselves
export function aiView() {
  const keys = {};
  for (const p of AI_PROVIDERS) {
    const k = settings.ai.keys[p];
    keys[p] = k ? { set: true, last4: k.last4, at: k.at, readable: storedKey(p) !== null } : { set: false };
  }
  return { provider: settings.ai.provider, model: settings.ai.model, keys, can_store_keys: canStoreKeys() };
}
export function setAi(user, { provider, model, key, clear_key, target: keyTarget }) {
  // Everything is checked before anything changes, so a refused request never leaves a half-made change
  if (provider !== undefined && provider !== null && !AI_PROVIDERS.includes(provider)) throw new Error('Unknown provider.');
  if (model !== undefined && model !== null && (typeof model !== 'string' || !/^[\w.:/@-]{1,120}$/.test(model))) throw new Error('Invalid model name.');
  if (keyTarget !== undefined && !AI_PROVIDERS.includes(keyTarget)) throw new Error('Unknown provider.');
  const newKey = typeof key === 'string' && key.trim() ? key.trim() : null;
  if (newKey && !/^[\x21-\x7e]{10,300}$/.test(newKey)) throw new Error('This does not look like an API key.');
  if (newKey && !canStoreKeys()) throw new Error('Keys cannot be saved: set SETTINGS_SECRET (or ADMIN_TOKEN) on the server first.');
  const target = keyTarget || provider || settings.ai.provider || 'anthropic';
  if (provider !== undefined) settings.ai.provider = provider;
  if (model !== undefined) settings.ai.model = model || null;
  if (newKey) settings.ai.keys[target] = { enc: encrypt(newKey), last4: newKey.slice(-4), at: new Date().toISOString() };
  if (clear_key === true) delete settings.ai.keys[target];
  saveSettings();
  audit(user, 'ai_settings', { provider: settings.ai.provider, model: settings.ai.model,
    key: typeof key === 'string' && key.trim() ? `set for ${target}` : clear_key ? `removed for ${target}` : undefined });
  return aiView();
}
export const aiChoice = () => ({ provider: settings?.ai.provider || null, model: settings?.ai.model || null });

// ---------- The assistant's extra instructions (on top of the fixed rules) ----------
export const instructions = () => settings?.instructions.text || '';
export const instructionsView = () => {
  const i = settings.instructions;
  return { text: i.text, version: i.version, by: i.by, at: i.at, max: MAX_INSTRUCTIONS,
    history: i.history.slice().reverse().map(h => ({ version: h.version, by: h.by, at: h.at, text: h.text })) };
};
export function checkInstructions(text) {
  if (typeof text !== 'string') throw new Error('Send the instructions as text.');
  const t = text.replace(/\r\n/g, '\n').trim();
  if (t.length > MAX_INSTRUCTIONS) throw new Error(`Keep the instructions under ${MAX_INSTRUCTIONS} characters.`);
  return t;
}
export function setInstructions(user, text) {
  const t = checkInstructions(text);
  const i = settings.instructions;
  if (t === i.text) return instructionsView();
  i.version += 1;
  Object.assign(i, { text: t, by: user.username, at: new Date().toISOString() });
  i.history.push({ version: i.version, text: t, by: i.by, at: i.at });
  i.history = i.history.slice(-30);
  saveSettings();
  audit(user, 'instructions', { version: i.version, chars: t.length });
  return instructionsView();
}
export function restoreInstructions(user, version) {
  const h = settings.instructions.history.find(x => x.version === version);
  if (!h) throw new Error('Unknown version.');
  return setInstructions(user, h.text);
}

// ---------- Site settings ----------
export const site = () => settings?.site || DEFAULT_SITE;
const LIMIT_NAMES = { questions_per_minute: 'Questions per minute', daily_questions_per_ip: 'Questions per day', daily_budget_usd: 'AI budget per day', login_failures_per_minute: 'Wrong sign-ins per minute' };
export function setSite(user, input) {
  // Everything is checked into "next" first; the live settings change only if all of it is valid
  const next = {}, changed = [];
  if (input.visitor_models !== undefined) {
    if (typeof input.visitor_models !== 'boolean') throw new Error('visitor_models must be true or false.');
    next.visitor_models = input.visitor_models; changed.push('visitor_models');
  }
  for (const [k, [min, max]] of Object.entries(LIMITS)) {
    if (input[k] === undefined) continue;
    if (input[k] === null || input[k] === '') { next[k] = null; changed.push(k); continue; }
    const n = Number(input[k]);
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${LIMIT_NAMES[k]} must be between ${min} and ${max}.`);
    next[k] = n; changed.push(k);
  }
  if (input.notice !== undefined) {
    if (typeof input.notice !== 'object' || input.notice === null) throw new Error('Invalid notice.');
    next.notice = {};
    for (const l of ['en', 'ru', 'kk']) {
      const v = input.notice[l] ?? '';
      if (typeof v !== 'string' || v.length > 300) throw new Error('Keep each notice under 300 characters.');
      next.notice[l] = v.trim();
    }
    changed.push('notice');
  }
  if (input.suggested !== undefined) {
    if (input.suggested === null) next.suggested = null;
    else {
      if (typeof input.suggested !== 'object' || Array.isArray(input.suggested)) throw new Error('Invalid suggested questions.');
      const out = {};
      for (const l of ['en', 'ru', 'kk']) {
        const list = input.suggested[l] || [];
        if (!Array.isArray(list) || list.length > 12) throw new Error('Up to 12 suggested questions per language.');
        out[l] = list.map(q => String(q).trim()).filter(q => q.length >= 3 && q.length <= 200);
      }
      next.suggested = out;
    }
    changed.push('suggested');
  }
  const s = settings.site;
  for (const k of Object.keys(next)) s[k] = next[k];
  saveSettings();
  audit(user, 'site_settings', { changed });
  return s;
}

// ---------- Accounts, roles and sessions ----------
const hashPassword = (pw, salt = randomBytes(16).toString('hex')) => ({ salt, hash: scryptSync(pw, salt, 64).toString('hex') });
// Password checks run off the main thread, at most 4 at a time, with a short queue: a flood of sign-in
// attempts can never stall the public site
let scrypting = 0;
const scryptQueue = [];
export class BusyError extends Error {}
async function scryptSlot(pw, salt) {
  if (scrypting >= 4) {
    if (scryptQueue.length >= 40) throw new BusyError('Too many sign-in attempts right now. Wait a minute and try again.');
    await new Promise(r => scryptQueue.push(r));
  }
  scrypting++;
  try { return await new Promise((res, rej) => scrypt(pw, salt, 64, (e, k) => (e ? rej(e) : res(k)))); }
  finally { scrypting--; scryptQueue.shift()?.(); }
}
async function checkPassword(pw, u) {
  const h = await scryptSlot(pw.slice(0, 200), u.salt);
  const want = Buffer.from(u.hash, 'hex');
  return want.length === h.length && timingSafeEqual(h, want);
}
const publicUser = u => ({ id: u.id, username: u.username, name: u.name, role: u.role, disabled: Boolean(u.disabled),
  must_change: Boolean(u.must_change), created_at: u.created_at, created_by: u.created_by, last_login: u.last_login || null });
const validPassword = pw => typeof pw === 'string' && pw.length >= 10 && pw.length <= 200;
const validUsername = u => typeof u === 'string' && /^[a-z0-9._@-]{3,60}$/i.test(u);
const sha = s => createHash('sha256').update(String(s)).digest('hex');

export const listUsers = () => accounts.users.map(publicUser);
const superAdmins = () => accounts.users.filter(u => u.role === 'super_admin' && !u.disabled);

export function createUser(by, { username, name, role, password }) {
  if (!validUsername(username)) throw new Error('Username: 3–60 letters, numbers or . _ @ -');
  if (accounts.users.some(u => u.username.toLowerCase() === username.toLowerCase())) throw new Error('This username is taken.');
  if (!ROLES.includes(role)) throw new Error('Unknown role.');
  if (!validPassword(password)) throw new Error('The password needs at least 10 characters.');
  const u = { id: 'u-' + randomBytes(6).toString('hex'), username: username.trim(), name: String(name || '').trim().slice(0, 80),
    role, ...hashPassword(password), created_at: new Date().toISOString(), created_by: by.username, disabled: false, must_change: true };
  accounts.users.push(u);
  saveAccounts();
  audit(by, 'user_created', { user: u.username, user_role: role });
  return publicUser(u);
}
export function updateUser(by, { id, role, disabled, password, name }) {
  const u = accounts.users.find(x => x.id === id);
  if (!u) throw new Error('Unknown user.');
  const losesSuper = u.role === 'super_admin' && ((role && role !== 'super_admin') || disabled === true);
  if (losesSuper && superAdmins().length <= 1) throw new Error('Keep at least one active Super Admin.');
  // Everything is checked before anything changes, so a refused request never leaves a half-made change
  if (role !== undefined && !ROLES.includes(role)) throw new Error('Unknown role.');
  if (disabled !== undefined && typeof disabled !== 'boolean') throw new Error('Invalid value.');
  if (password !== undefined && !validPassword(password)) throw new Error('The password needs at least 10 characters.');
  const changes = [];
  if (role !== undefined) { u.role = role; changes.push(`role=${role}`); }
  if (disabled !== undefined) { u.disabled = disabled; changes.push(disabled ? 'disabled' : 'enabled'); }
  if (name !== undefined) { u.name = String(name).trim().slice(0, 80); changes.push('name'); }
  if (password !== undefined) { Object.assign(u, hashPassword(password), { must_change: true }); changes.push('password'); }
  // A changed role, a disabled account or a new password ends that user's sessions
  if (role !== undefined || disabled === true || password !== undefined) accounts.sessions = accounts.sessions.filter(s => s.user !== u.id);
  saveAccounts();
  audit(by, 'user_updated', { user: u.username, changes });
  return publicUser(u);
}
export function deleteUser(by, id) {
  const u = accounts.users.find(x => x.id === id);
  if (!u) throw new Error('Unknown user.');
  if (u.role === 'super_admin' && !u.disabled && superAdmins().length <= 1) throw new Error('Keep at least one active Super Admin.');
  accounts.users = accounts.users.filter(x => x.id !== id);
  accounts.sessions = accounts.sessions.filter(s => s.user !== id);
  saveAccounts();
  audit(by, 'user_deleted', { user: u.username });
}

// The owner's ADMIN_TOKEN always works as a Super Admin (the way in before any account exists)
export const OWNER = { id: 'owner', username: 'owner', name: 'Owner (admin token)', role: 'super_admin' };

function newSession(userId) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  accounts.sessions = accounts.sessions.filter(s => s.exp > now);
  // At most 10 open sessions per person: the oldest ones end
  const mine = accounts.sessions.filter(s => s.user === userId);
  if (mine.length >= 10) { const drop = new Set(mine.slice(0, mine.length - 9)); accounts.sessions = accounts.sessions.filter(s => !drop.has(s)); }
  accounts.sessions.push({ h: sha(token), user: userId, exp: now + SESSION_MS });
  return token;
}
export async function login(username, password) {
  const u = accounts.users.find(x => typeof username === 'string' && x.username.toLowerCase() === username.trim().toLowerCase());
  // Same work whether or not the user exists, so timing does not reveal usernames
  const ok = u ? await checkPassword(String(password || ''), u) : (await checkPassword(String(password || ''), { salt: 'x', hash: '00'.repeat(64) }), false);
  if (!u || !ok || u.disabled) return null;
  const token = newSession(u.id);
  u.last_login = new Date().toISOString();
  saveAccounts();
  audit(u, 'login');
  return { token, user: publicUser(u) };
}
// The owner signs in with ADMIN_TOKEN, but the browser only ever gets a normal 12-hour session (signing out ends it)
export function ownerSession() {
  const token = newSession(OWNER.id);
  saveAccounts();
  audit(OWNER, 'login');
  return token;
}
export function sessionUser(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const h = sha(token), now = Date.now();
  const s = accounts.sessions.find(x => x.h === h && x.exp > now);
  if (!s) return null;
  if (s.user === OWNER.id) return process.env.ADMIN_TOKEN ? OWNER : null;
  const u = accounts.users.find(x => x.id === s.user && !x.disabled);
  return u ? publicUser(u) : null;
}
// A user changes their own password (needs the current one). Other sessions of that user end.
export async function changeOwnPassword(user, token, current, next) {
  const u = accounts.users.find(x => x.id === user.id);
  if (!u) throw new Error('This account cannot change its password here.');
  if (!await checkPassword(String(current || ''), u)) throw new Error('The current password is wrong.');
  if (!validPassword(next)) throw new Error('The new password needs at least 10 characters.');
  if (next === current) throw new Error('Choose a password different from the current one.');
  Object.assign(u, hashPassword(next), { must_change: false });
  const h = sha(token);
  accounts.sessions = accounts.sessions.filter(s => s.user !== u.id || s.h === h);
  saveAccounts();
  audit(u, 'password_changed');
}
export function logout(token) {
  if (typeof token !== 'string') return;
  const h = sha(token);
  accounts.sessions = accounts.sessions.filter(s => s.h !== h);
  saveAccounts();
}

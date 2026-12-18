// End-to-end test of the Super Admin system (accounts, roles, AI keys, instructions, site settings, limits).
// Needs a local server that talks to the mock AI (scripts/mock-ai.mjs), never a real provider, on clean data:
//   node scripts/mock-ai.mjs &
//   rm -f data/settings.json data/accounts.json data/audit.jsonl
//   PORT=8799 PREWARM=off TELEGRAM_BOT_TOKEN= ANTHROPIC_BASE_URL=http://127.0.0.1:8798 \
//     OPENROUTER_BASE_URL=http://127.0.0.1:8798/v1 OPENAI_BASE_URL=http://127.0.0.1:8798/v1 node --env-file=.env server.mjs &
//   node scripts/test-super-admin.mjs .env data
// Takes about 5 minutes (it waits out the one-minute sign-in limits). The keys below are fake test values.
import { readFileSync } from 'node:fs';
const B = 'http://localhost:8799', MOCK = 'http://127.0.0.1:8798';
const env = Object.fromEntries(readFileSync(process.argv[2], 'utf8').split(/\r?\n/).filter(l => /^[A-Z_]+=/.test(l)).map(l => [l.split('=')[0], l.slice(l.indexOf('=') + 1).trim().replace(/^"|"$/g, '')]));
const OWNER = env.ADMIN_TOKEN, GOOD = 'sk-ant-test-GOODKEY-1234567890abcd', BAD = 'sk-ant-test-BADKEY-0000000000wxyz';
const DATA = process.argv[3];
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ' + extra}`); };
const call = async (path, { tok, body, method, headers = {} } = {}) => {
  const r = await fetch(B + path, { method: method || (body ? 'POST' : 'GET'), headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(tok ? { 'x-admin-token': tok } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  let data = {}; try { data = await r.json(); } catch {}
  return { s: r.status, d: data };
};
const NOCREDIT = 'sk-test-NOCREDIT-00000000000cred';
const seenAll = async () => (await fetch(MOCK + '/_seen')).json();
const lastKey = async () => { const s = await (await fetch(MOCK + '/_seen')).json(); return s.filter(x => x.path.startsWith('/v1/messages')).at(-1)?.key; };

// 1. Signing in
ok('no token → 401', (await call('/api/admin/me')).s === 401);
ok('wrong owner token → 401', (await call('/api/admin/login', { body: { token: 'wrong-token-123' } })).s === 401);
let r = await call('/api/admin/login', { body: { token: OWNER } });
ok('owner token signs in as Super Admin', r.s === 200 && r.d.user.role === 'super_admin', JSON.stringify(r.d));
ok('…and the browser gets a session, never the owner token itself', typeof r.d.token === 'string' && r.d.token !== OWNER && r.d.token.length >= 40);
const ownerSess = r.d.token;
ok('the owner session works', (await call('/api/admin/me', { tok: ownerSess })).s === 200);
await call('/api/admin/logout', { tok: ownerSess, body: {} });
ok('signing out ends the owner session', (await call('/api/admin/me', { tok: ownerSess })).s === 401);
const O = OWNER;

// 2. AI key: checked, saved encrypted, never returned
r = await call('/api/admin/settings/models', { tok: O, body: { provider: 'anthropic', key: BAD } });
ok('a wrong key is reported as rejected', r.d.ok === false && /rejected/i.test(r.d.error), JSON.stringify(r.d));
r = await call('/api/admin/settings/models', { tok: O, body: { provider: 'anthropic', key: GOOD } });
ok('a good key loads the models', r.d.ok === true && r.d.models.includes('claude-sonnet-5-5'), JSON.stringify(r.d));
r = await call('/api/admin/settings/ai', { tok: O, body: { provider: 'anthropic', model: 'auto', key: BAD } });
ok('saving a rejected key is refused, nothing saved', r.s === 400 && /rejected/i.test(r.d.error) && !(r.d.ai), JSON.stringify(r.d));
r = await call('/api/admin/settings/ai', { tok: O, body: { provider: 'anthropic', model: 'auto', key: NOCREDIT } });
ok('saving a key with no credit is refused with a clear reason', r.s === 400 && /no credit/i.test(r.d.error), JSON.stringify(r.d));
r = await call('/api/admin/settings/ai', { tok: O, body: { provider: 'anthropic', model: 'claude-made-up-9', key: GOOD } });
ok('saving a model the key cannot use is refused', r.s === 400 && /model is not available/i.test(r.d.error), JSON.stringify(r.d));
let before = (await seenAll()).length;
r = await call('/api/admin/settings/ai', { tok: O, body: { provider: 'anthropic', model: 'auto', key: GOOD } });
const tests = (await seenAll()).slice(before).filter(x => x.path.startsWith('/v1/messages'));
ok('saving tests both auto models with a real call', tests.length === 2 && tests.every(x => x.key === 'abcd' && x.max_tokens <= 16) && new Set(tests.map(x => x.model)).size === 2, JSON.stringify(tests));
ok('saving the key works', r.s === 200 && r.d.ai.keys.anthropic.set && r.d.ai.keys.anthropic.last4 === 'abcd', JSON.stringify(r.d));
r = await call('/api/admin/settings', { tok: O });
ok('settings never contain the key', !JSON.stringify(r.d).includes('GOODKEY') && !JSON.stringify(r.d).includes('"enc"'));
const onDisk = readFileSync(`${DATA}/settings.json`, 'utf8');
ok('settings.json stores the key encrypted, not in plain text', !onDisk.includes('GOODKEY') && onDisk.includes('"enc"'));
r = await call('/api/ask', { body: { question: 'Why is the air worse in winter in Almaty?' } });
ok('the site now uses the saved key for answers', (await lastKey()) === 'abcd', `last key ${await lastKey()} / ${JSON.stringify(r.d)}`);
ok('…and a provider problem shows a clear message', /overloaded|failed/i.test(r.d.error || ''), JSON.stringify(r.d));
// Other providers (OpenAI format): save, use for answers, guard against removing the key in use
r = await call('/api/admin/settings/models', { tok: O, body: { provider: 'openrouter', key: GOOD } });
ok('OpenRouter key loads its models', r.d.ok === true && r.d.models.includes('test/model-a'), JSON.stringify(r.d));
r = await call('/api/admin/settings/ai', { tok: O, body: { provider: 'openrouter', model: 'test/model-a', key: BAD } });
ok('OpenRouter: rejected key refused', r.s === 400 && /rejected/i.test(r.d.error), JSON.stringify(r.d));
r = await call('/api/admin/settings/ai', { tok: O, body: { provider: 'openrouter', model: 'test/model-a', key: NOCREDIT } });
ok('OpenRouter: no-credit key refused', r.s === 400 && /no credit/i.test(r.d.error), JSON.stringify(r.d));
r = await call('/api/admin/settings/ai', { tok: O, body: { provider: 'openrouter', model: 'test/model-a', key: GOOD } });
ok('OpenRouter: good key tested and saved', r.s === 200 && r.d.ai.provider === 'openrouter' && r.d.ai.keys.openrouter.last4 === 'abcd', JSON.stringify(r.d));
before = (await seenAll()).length;
r = await call('/api/ask', { body: { question: 'How bad is the air in Almaty in winter?' } });
const orCalls = (await seenAll()).slice(before).filter(x => x.path.startsWith('/v1/chat/completions'));
ok('the site answers with OpenRouter and the saved key', orCalls.length > 0 && orCalls.every(x => x.key === 'abcd' && x.model === 'test/model-a'), JSON.stringify(orCalls) + JSON.stringify(r.d).slice(0, 200));
ok('…and returns an answer', r.s === 200 && r.d.text === 'OK' && r.d.provider === 'openrouter', `${r.s} ${JSON.stringify(r.d).slice(0, 200)}`);
r = await call('/api/admin/settings/ai', { tok: O, body: { provider: 'openrouter', clear_key: true } });
ok('the key in use (no backup key) cannot be removed', r.s === 400, JSON.stringify(r.d));
r = await call('/api/admin/settings/ai', { tok: O, body: { provider: 'anthropic', model: 'auto' } });
ok('switching back to Anthropic uses its saved key', r.s === 200 && r.d.ai.provider === 'anthropic', JSON.stringify(r.d));
r = await call('/api/admin/settings/ai', { tok: O, body: { provider: 'openrouter', clear_key: true } });
ok('a key not in use can be removed, without switching provider', r.s === 200 && !r.d.ai.keys.openrouter.set && r.d.ai.provider === 'anthropic', JSON.stringify(r.d));
r = await call('/api/admin/settings/ai', { tok: O, body: { provider: 'nope' } });
ok('unknown provider refused', r.s === 400);
r = await call('/api/admin/settings/ai', { tok: O, body: { model: 'bad model; drop' } });
ok('invalid model name refused', r.s === 400);

// 3. Instructions
r = await call('/api/admin/settings/instructions', { tok: O, body: { text: 'Use a warm, simple tone.' } });
ok('instructions saved as version 1', r.s === 200 && r.d.version === 1, JSON.stringify(r.d));
r = await call('/api/admin/settings/instructions', { tok: O, body: { text: 'Second version.' } });
r = await call('/api/admin/settings/instructions/restore', { tok: O, body: { version: 1 } });
ok('restoring version 1 makes version 3 with its text', r.d.version === 3 && r.d.text === 'Use a warm, simple tone.', JSON.stringify(r.d));
r = await call('/api/admin/settings/instructions', { tok: O, body: { text: 'x'.repeat(4001) } });
ok('instructions over 4000 characters refused', r.s === 400);

// 4. Site settings
r = await call('/api/admin/settings/site', { tok: O, body: { visitor_models: false, questions_per_minute: 30, notice: { en: '<b>Test</b> notice', ru: '', kk: '' }, suggested: { en: ['What is PM2.5?'], ru: [], kk: [] } } });
ok('site settings saved', r.s === 200, JSON.stringify(r.d));
r = await call('/api/config');
ok('public config shows the notice and the model menu off', r.d.visitor_models === false && r.d.notice.en === '<b>Test</b> notice');
ok('provider list hidden from visitors', (await call('/api/providers')).d.length === 0);
ok('model list closed to visitors', (await call('/api/models', { body: { provider: 'anthropic', api_key: BAD } })).s === 403);
await call('/api/ask', { body: { question: 'What is the main source of pollution?', provider: 'anthropic', api_key: BAD } });
ok('a visitor\'s own key is ignored when the menu is off', (await lastKey()) === 'abcd', `last key ${await lastKey()}`);
ok('custom suggested questions shown', JSON.stringify((await call('/api/suggested?lang=en')).d) === '["What is PM2.5?"]');
ok('Russian falls back to the default questions', (await call('/api/suggested?lang=ru')).d.length === 3);
r = await call('/api/admin/settings/site', { tok: O, body: { questions_per_minute: 100000 } });
ok('out-of-range limit refused', r.s === 400);

// 5. Accounts and roles
r = await call('/api/admin/users/create', { tok: O, body: { name: 'Saina Antonova', username: 'saina', role: 'super_admin', password: 'Temp-Password-123' } });
ok('Super Admin account created', r.s === 200 && r.d.user.must_change === true, JSON.stringify(r.d));
const sainaId = r.d.user.id;
r = await call('/api/admin/users/create', { tok: O, body: { name: 'Ed <script>alert(1)</script>', username: 'editor1', role: 'editor', password: 'short' } });
ok('weak password refused', r.s === 400);
r = await call('/api/admin/users/create', { tok: O, body: { name: 'Ed', username: 'saina', role: 'editor', password: 'Another-pass-123' } });
ok('duplicate username refused', r.s === 400);
r = await call('/api/admin/login', { body: { username: 'saina', password: 'wrong-password' } });
ok('wrong password → 401', r.s === 401);
r = await call('/api/admin/login', { body: { username: 'saina', password: 'Temp-Password-123' } });
ok('Saina signs in', r.s === 200);
let S = r.d.token;
ok('…but must change the password first', (await call('/api/admin/settings', { tok: S })).s === 403);
r = await call('/api/admin/password', { tok: S, body: { current: 'Temp-Password-123', next: 'Saina-New-Strong-Pass-2027' } });
ok('she changes her password', r.s === 200, JSON.stringify(r.d));
ok('then she can open the settings', (await call('/api/admin/settings', { tok: S })).s === 200);
r = await call('/api/admin/users/create', { tok: S, body: { name: 'Team Editor', username: 'editor1', role: 'editor', password: 'Editor-Temp-Pass-1' } });
ok('Saina adds an editor', r.s === 200);
const edId = r.d.user.id;
r = await call('/api/admin/login', { body: { username: 'editor1', password: 'Editor-Temp-Pass-1' } });
let E = r.d.token;
await call('/api/admin/password', { tok: E, body: { current: 'Editor-Temp-Pass-1', next: 'Editor-Own-Pass-2027' } });
ok('editor cannot open settings', (await call('/api/admin/settings', { tok: E })).s === 403);
ok('editor cannot list users', (await call('/api/admin/users', { tok: E })).s === 403);
ok('editor cannot change the key', (await call('/api/admin/settings/ai', { tok: E, body: { key: BAD } })).s === 403);
ok('editor cannot make himself Super Admin', (await call('/api/admin/users/update', { tok: E, body: { id: edId, role: 'super_admin' } })).s === 403);
ok('editor can see research', (await call('/api/admin/uploads', { tok: E })).s === 200);
r = await call('/api/admin/users/update', { tok: S, body: { id: edId, role: 'super_admin' } });
ok('Saina makes him Super Admin', r.s === 200);
ok('his old session ends when the role changes', (await call('/api/admin/me', { tok: E })).s === 401);
r = await call('/api/admin/users/update', { tok: S, body: { id: edId, disabled: true } });
ok('Saina disables him', r.s === 200);
r = await call('/api/admin/login', { body: { username: 'editor1', password: 'Editor-Own-Pass-2027' } });
if (r.s === 429) { await new Promise(x => setTimeout(x, 61_000)); r = await call('/api/admin/login', { body: { username: 'editor1', password: 'Editor-Own-Pass-2027' } }); }
ok('a disabled account cannot sign in (right password, clean minute)', r.s === 401 && !r.d.token, String(r.s));
r = await call('/api/admin/users/update', { tok: S, body: { id: sainaId, role: 'viewer' } });
ok('the last active Super Admin cannot be demoted', r.s === 400, JSON.stringify(r.d));
ok('…nor deleted', (await call('/api/admin/users/delete', { tok: S, body: { id: sainaId } })).s === 400);
ok('…nor disabled', (await call('/api/admin/users/update', { tok: S, body: { id: sainaId, disabled: true } })).s === 400);
r = await call('/api/admin/users/update', { tok: S, body: { id: edId, role: 'viewer', password: 'short' } });
const afterBad = (await call('/api/admin/users', { tok: S })).d.users.find(u => u.id === edId);
ok('a refused change (short password) leaves the role unchanged', r.s === 400 && afterBad.role === 'super_admin', JSON.stringify(afterBad));
r = await call('/api/admin/settings/site', { tok: S, body: { visitor_models: true, questions_per_minute: 99999 } });
ok('a refused site change leaves every setting unchanged', r.s === 400 && (await call('/api/config')).d.visitor_models === false);
r = await call('/api/admin/users/delete', { tok: S, body: { id: edId } });
ok('Saina deletes the test account', r.s === 200);

// 6. Activity log, logout, cross-site requests
const act = (await call('/api/admin/activity', { tok: S })).d.activity || [];
ok('activity log records the changes', act.some(a => a.action === 'user_created') && act.some(a => a.action === 'ai_settings'));
const auditTxt = readFileSync(`${DATA}/audit.jsonl`, 'utf8');
ok('activity log has no keys or passwords', !/GOODKEY|Temp-Password|Saina-New|Editor-/.test(auditTxt));
const accTxt = readFileSync(`${DATA}/accounts.json`, 'utf8');
ok('accounts file has no plain passwords or session tokens', !/Temp-Password|Saina-New|Editor-/.test(accTxt) && !accTxt.includes(S));
r = await call('/api/admin/settings/ai', { tok: S, body: { key: BAD }, headers: { Origin: 'https://evil.example' } });
ok('a request from another website is refused', r.s === 403);
const { createHash } = await import('node:crypto');
const hS = createHash('sha256').update(S).digest('hex');
ok('the session is stored (hashed) while signed in', readFileSync(`${DATA}/accounts.json`, 'utf8').includes(hS));
await call('/api/admin/logout', { tok: S, body: {} });
ok('after sign-out the session is deleted', !readFileSync(`${DATA}/accounts.json`, 'utf8').includes(hS));
r = await call('/api/admin/me', { tok: S });
ok('after sign-out the old token is refused', r.s === 401 || r.s === 429, String(r.s));
const fails = (await call('/api/admin/activity', { tok: O })).d.activity.filter(a => a.action === 'login_failed');
ok('failed sign-ins are in the activity log, with only part of the address', fails.length > 0 && fails.every(a => /x\.x$|::$/.test(a.ip_hint) && !JSON.stringify(a).includes('wrong-password')), JSON.stringify(fails[0]));
// 20 guesses sent at the same moment: the limit must still hold (at most 5 reach the password check)
await new Promise(r => setTimeout(r, 61_000)); // start from a clean minute
const burst = await Promise.all(Array.from({ length: 20 }, (_, i) => call('/api/admin/login', { body: { username: 'saina', password: 'guess-' + i } })));
const checked = burst.filter(x => x.s === 401).length, refused = burst.filter(x => x.s === 429).length;
ok('20 parallel guesses: at most 5 checked, the rest refused', checked <= 5 && checked + refused === 20, `checked ${checked}, refused ${refused}`);
ok('…and the right password from this address is refused for the minute', (await call('/api/admin/login', { body: { username: 'saina', password: 'Saina-New-Strong-Pass-2027' } })).s === 429);
// A wrong admin token sent to /api/stats counts as a failed attempt too
await new Promise(r => setTimeout(r, 61_000));
for (let i = 0; i < 5; i++) await call('/api/stats', { tok: 'wrong-token-xyz-' + i });
ok('wrong tokens on /api/stats count as failed attempts', (await call('/api/admin/login', { body: { token: OWNER } })).s === 429);

// The Super Admin sets the wrong-sign-in limit; it applies at once
r = await call('/api/admin/settings/site', { tok: O, body: { login_failures_per_minute: 2 } });
ok('a sign-in limit below 3 is refused', r.s === 400);
r = await call('/api/admin/settings/site', { tok: O, body: { login_failures_per_minute: 3 } });
ok('the Super Admin sets the sign-in limit to 3', r.s === 200 && r.d.site.login_failures_per_minute === 3);
await new Promise(x => setTimeout(x, 61_000));
const seq = [];
for (let i = 0; i < 4; i++) seq.push((await call('/api/admin/login', { body: { username: 'saina', password: 'nope-' + i } })).s);
ok('…and the 4th wrong try in a minute is refused at once', seq.join(',') === '401,401,401,429', seq.join(','));
console.log(`\n${pass} passed, ${fail} failed`);

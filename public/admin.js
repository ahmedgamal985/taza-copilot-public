// Admin page: sign-in, research, and (for a Super Admin) the AI, the assistant's instructions, the site and the team.
// The session token is kept in sessionStorage only (this tab), and sent as a header, never in a URL.
// Everything typed by people is shown as text (esc), never as HTML.
const $ = s => document.querySelector(s);
const t = (k, v) => I18N.t(k, v);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LANG_NAMES = { en: 'English', ru: 'Русский', kk: 'Қазақша' };
const ROLE_NAMES = { super_admin: 'Super Admin', admin: 'Admin', editor: 'Editor', viewer: 'Viewer' };

let token = '';
try { token = sessionStorage.getItem('taza-admin') || ''; } catch {}
const saveToken = v => { token = v; try { v ? sessionStorage.setItem('taza-admin', v) : sessionStorage.removeItem('taza-admin'); } catch {} };

const api = (path, opts = {}) => fetch(path, { ...opts, headers: { 'x-admin-token': token, ...(opts.headers || {}) } })
  .then(async r => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) }));
const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const say = (el, text, ok) => { el.className = ok === undefined ? '' : ok ? 'ok' : 'error'; el.textContent = text || ''; };
const when = iso => {
  if (!iso) return '';
  const d = new Date(iso), p = n => String(n).padStart(2, '0');
  if (I18N.lang === 'kk') return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
  return d.toLocaleString(I18N.lang === 'en' ? 'en-GB' : 'ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
};

// ---------- Sign-in and tabs ----------
let me = null, perms = [];
const can = p => perms.includes('*') || perms.includes(p);
const TAB_PERM = { research: ['research', 'library'], ai: ['settings'], instructions: ['settings'], site: ['settings'], team: ['users'], activity: ['activity'] };
let tab = 'research';

function showSignin(msg) {
  me = null; perms = [];
  $('#signin').hidden = false; $('#who').hidden = true; $('#tabs').hidden = true;
  document.querySelectorAll('.adm-tab').forEach(s => { s.hidden = true; });
  $('#signinMsg').textContent = msg || '';
}
$('#useToken').addEventListener('click', () => {
  const tok = $('#tokenFields').hidden;
  $('#tokenFields').hidden = !tok; $('#pwFields').hidden = tok;
  $('#useToken').textContent = tok ? 'Sign in with a username instead' : 'Sign in with the admin token instead';
});

async function open() {
  if (!token) return showSignin();
  const r = await api('/api/admin/me');
  if (!r.ok) {
    if (r.status === 401) saveToken('');
    return showSignin(r.status === 403 ? t('adm_off') : r.status === 401 ? '' : (r.data.error || t('adm_err')));
  }
  me = r.data.user; perms = r.data.perms;
  $('#signin').hidden = true; $('#who').hidden = false;
  $('#whoText').textContent = `${me.name || me.username} · ${ROLE_NAMES[me.role] || me.role}`;
  $('#pwOpen').hidden = me.id === 'owner';
  if (me.must_change) return showPasswordForm(true);
  $('#pwForm').hidden = true;
  const visible = Object.keys(TAB_PERM).filter(k => TAB_PERM[k].some(can));
  document.querySelectorAll('[data-tab]').forEach(b => { b.hidden = !visible.includes(b.dataset.tab); });
  $('#tabs').hidden = visible.length < 2;
  if (!visible.includes(tab)) tab = visible[0] || 'research';
  showTab(tab);
}
function showTab(name) {
  tab = name;
  document.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  document.querySelectorAll('.adm-tab').forEach(s => { s.hidden = true; });
  if (name === 'research') { $('#panel').hidden = false; loadResearch(); }
  else { $(`#tab-${name}`).hidden = false; ({ ai: loadAi, instructions: loadInstructions, site: loadSite, team: loadTeam, activity: loadActivity })[name]?.(); }
}
$('#tabs').addEventListener('click', e => { const b = e.target.closest('[data-tab]'); if (b) showTab(b.dataset.tab); });

$('#signin').addEventListener('submit', async e => {
  e.preventDefault();
  const useTok = !$('#tokenFields').hidden;
  const body = useTok ? { token: $('#token').value.trim() } : { username: $('#username').value.trim(), password: $('#password').value };
  $('#token').value = ''; $('#password').value = '';
  const r = await post('/api/admin/login', body);
  if (!r.ok) return showSignin(r.data.error || t('adm_err'));
  saveToken(r.data.token);
  open();
});
$('#signout').addEventListener('click', async () => { await post('/api/admin/logout'); saveToken(''); showSignin(); });

// ---------- Changing one's own password (required at the first sign-in) ----------
function showPasswordForm(required) {
  $('#tabs').hidden = true;
  document.querySelectorAll('.adm-tab').forEach(x => { x.hidden = true; });
  $('#pwForm').hidden = false; $('#pwCancel').hidden = required;
  $('#pwLead').textContent = required ? 'Welcome! Before you start, choose your own password: at least 10 characters. A long sentence you can remember is best.'
    : 'Choose a new password: at least 10 characters. A long sentence you can remember is best.';
  say($('#pwMsg'), '');
}
$('#pwOpen').addEventListener('click', () => showPasswordForm(false));
$('#pwCancel').addEventListener('click', () => { $('#pwForm').hidden = true; open(); });
$('#pwForm').addEventListener('submit', async e => {
  e.preventDefault();
  if ($('#pwNew').value !== $('#pwNew2').value) return say($('#pwMsg'), 'The two new passwords are not the same.', false);
  const r = await post('/api/admin/password', { current: $('#pwCur').value, next: $('#pwNew').value });
  if (!r.ok) return say($('#pwMsg'), r.data.error || t('adm_err'), false);
  ['#pwCur', '#pwNew', '#pwNew2'].forEach(id => { $(id).value = ''; });
  $('#pwForm').hidden = true;
  open();
});

// ---------- Research ----------
let docs = [];
function renderDocs() {
  $('#docs').innerHTML = docs.length ? docs.slice().reverse().map(d => `
    <li>
      <div><b>${esc(d.title)}</b><br><span class="muted small">${esc(t('adm_meta', { lang: LANG_NAMES[d.lang] || d.lang, date: d.date, pages: d.pages, chunks: d.chunks }))}</span>
        ${d.summary ? `<details class="small"><summary>${esc(t('adm_summary'))}</summary><ul>${(d.summary[I18N.lang] || d.summary.en || []).map(p => `<li>${esc(p)}</li>`).join('')}</ul></details>` : ''}</div>
      <div class="admin-actions">
        <a href="${esc(d.url && /^https:\/\//.test(d.url) ? d.url : `/research/${d.id}.pdf`)}" target="_blank" rel="noopener">${esc(t('adm_open'))}</a>
        <button type="button" class="link-btn danger" data-remove="${esc(d.id)}">${esc(t('adm_remove'))}</button>
      </div>
    </li>`).join('') : `<li class="muted">${esc(t('adm_none'))}</li>`;
}
async function loadResearch() {
  $('#upload').hidden = !can('research');
  if (can('research')) {
    const r = await api('/api/admin/uploads');
    if (r.status === 401) { saveToken(''); return showSignin(); }
    if (r.ok) { docs = r.data; renderDocs(); }
  }
  if (can('library')) loadLibrary();
}

$('#upload').addEventListener('submit', async e => {
  e.preventDefault();
  const file = $('#file').files[0];
  const msg = $('#uploadMsg');
  msg.className = '';
  if (!file) return;
  if (file.size > 30 * 1024 * 1024) { msg.className = 'error'; msg.textContent = 'Max 30 MB.'; return; }
  $('#uploadBtn').disabled = true;
  msg.textContent = t('adm_working');
  try {
    const r = await api('/api/admin/upload', {
      method: 'POST', body: file,
      headers: { 'Content-Type': 'application/pdf', 'x-doc-title': encodeURIComponent($('#title').value.trim()),
        'x-doc-lang': $('#lang').value, 'x-doc-date': $('#date').value, 'x-doc-url': encodeURIComponent($('#link').value.trim()),
        'x-notify': $('#notify').checked ? '1' : '0' },
    });
    if (!r.ok) { msg.className = 'error'; msg.textContent = r.status === 401 ? t('adm_bad') : (r.data.error || t('adm_err')); return; }
    msg.className = 'ok';
    msg.innerHTML = `${esc(t('adm_done', { pages: r.data.pages, chunks: r.data.chunks }))} <a href="/">${esc(t('adm_try'))} →</a>` +
      (r.data.summary ? `<br>${esc(t('adm_notified', { n: r.data.notified || 0 }))}` : '');
    $('#upload').reset();
    $('#date').valueAsDate = new Date();
    await loadResearch();
  } catch { msg.className = 'error'; msg.textContent = t('adm_err'); }
  finally { $('#uploadBtn').disabled = false; }
});

$('#docs').addEventListener('click', async e => {
  const id = e.target.closest('[data-remove]')?.dataset.remove;
  if (!id) return;
  const d = docs.find(x => x.id === id);
  if (!confirm(t('adm_confirm', { title: d?.title || id }))) return;
  const r = await api('/api/admin/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
  $('#uploadMsg').className = r.ok ? 'ok' : 'error';
  $('#uploadMsg').textContent = r.ok ? t('adm_removed') : (r.data.error || t('adm_err'));
  loadResearch();
});

// ---------- The research library: daily updates from air.org.kz, and hiding or showing any source ----------
let lib = { auto: null, sources: [] };
const ORIGIN = { 'built-in': 'origin_builtin', upload: 'origin_upload', auto: 'origin_auto' };
const openLink = u => (u && /^https:\/\//.test(u) ? `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(t('adm_open'))}</a>` : '');
function sourceRow(s) {
  return `<li${s.hidden ? ' class="muted"' : ''}>
      <div><b>${esc(s.title)}</b><br><span class="muted small">${esc(t(ORIGIN[s.origin] || 'origin_builtin'))} · ${esc(LANG_NAMES[s.lang] || s.lang || '')} · ${esc(s.date || '')}${s.hidden ? ` · <b>${esc(t('src_hidden'))}</b>` : ''}</span></div>
      <div class="admin-actions">${openLink(s.url)}
        <button type="button" class="link-btn${s.hidden ? '' : ' danger'}" data-key="${esc(s.key)}" data-hide="${s.hidden ? '0' : '1'}">${esc(t(s.hidden ? 'src_show' : 'src_hide'))}</button></div>
    </li>`;
}
function renderLibrary() {
  const a = lib.auto;
  if (!a) return;
  $('#libAuto').checked = a.enabled;
  $('#libStatus').textContent = [
    a.last_run ? t('lib_status', { last: when(a.last_run), checked: a.checked ?? 0, added: a.last_added ?? 0 }) : t('lib_never'),
    a.enabled ? (a.next_run ? t('lib_next', { next: when(a.next_run) }) : '') : t('lib_off'),
    a.last_status === 'failed' ? t('lib_failed') : '',
  ].filter(Boolean).join(' · ');
  const added = lib.sources.filter(s => s.origin === 'auto');
  $('#libAdded').innerHTML = added.length ? added.map(sourceRow).join('') : `<li class="muted">${esc(t('lib_none'))}</li>`;
  const q = $('#srcFilter').value.trim().toLowerCase();
  const list = lib.sources.filter(s => !q || `${s.title} ${s.lang} ${s.date}`.toLowerCase().includes(q));
  const hiddenN = lib.sources.filter(s => s.hidden).length;
  $('#srcCount').textContent = t('src_count', { n: lib.sources.length - hiddenN, h: hiddenN });
  $('#srcList').innerHTML = list.map(sourceRow).join('');
}
async function loadLibrary() {
  const r = await api('/api/admin/library');
  if (r.ok) { lib = r.data; renderLibrary(); }
}
$('#libAuto').addEventListener('change', async e => {
  const r = await api('/api/admin/library/auto', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: e.target.checked }) });
  if (r.ok) { lib.auto = r.data.auto; renderLibrary(); } else { e.target.checked = !e.target.checked; $('#libMsg').className = 'error'; $('#libMsg').textContent = r.data.error || t('adm_err'); }
});
$('#libCheck').addEventListener('click', async () => {
  const btn = $('#libCheck'), msg = $('#libMsg');
  btn.disabled = true; msg.className = ''; msg.textContent = t('lib_checking');
  const r = await api('/api/admin/library/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  btn.disabled = false;
  if (!r.ok) { msg.className = 'error'; msg.textContent = r.data.error || t('lib_failed'); return; }
  msg.className = 'ok';
  msg.textContent = t('lib_result', { checked: r.data.checked, added: r.data.added.length, dup: r.data.duplicates || 0 });
  await loadLibrary();
});
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-key][data-hide]');
  if (!b) return;
  b.disabled = true;
  const r = await api('/api/admin/library/hide', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: b.dataset.key, hidden: b.dataset.hide === '1' }) });
  if (r.ok) await loadLibrary(); else { b.disabled = false; $('#libMsg').className = 'error'; $('#libMsg').textContent = r.data.error || t('adm_err'); }
});
$('#srcFilter').addEventListener('input', renderLibrary);


// ---------- AI provider, model and key (Super Admin) ----------
let settings = null;
async function loadSettings() {
  const r = await api('/api/admin/settings');
  if (r.status === 401) { saveToken(''); showSignin(); return null; }
  if (!r.ok) return null;
  settings = r.data;
  return settings;
}
const option = (value, label, selected) => `<option value="${esc(value)}"${selected ? ' selected' : ''}>${esc(label)}</option>`;
function fillModels(models, current) {
  const list = [...new Set([...(current ? [current] : []), ...models])];
  $('#aiModel').innerHTML = list.length ? list.map(m => option(m, m, m === current)).join('') : option('', 'Check the key first to load the models', true);
}
function renderKeyState() {
  const p = $('#aiProvider').value, k = settings.ai.keys[p];
  const env = settings.providers.find(x => x.id === p)?.env_key;
  $('#aiKeyState').textContent = k?.set ? (k.readable ? `· saved, ends with …${k.last4}` : '· saved key can no longer be read: paste it again')
    : env ? '· using the key set on the server' : '· no key yet';
  $('#aiClear').hidden = !k?.set;
}
async function loadAi() {
  if (!await loadSettings()) return;
  const ai = settings.ai, cur = ai.provider || 'anthropic';
  $('#aiProvider').innerHTML = settings.providers.map(p => option(p.id, p.label, p.id === cur)).join('');
  fillModels(cur === 'anthropic' ? ['auto'] : [], ai.provider === cur ? ai.model : (cur === 'anthropic' ? 'auto' : ''));
  renderKeyState();
  say($('#aiTestMsg'), ai.can_store_keys ? '' : 'Keys cannot be saved yet: the server has no ADMIN_TOKEN or SETTINGS_SECRET.', ai.can_store_keys ? undefined : false);
  say($('#aiMsg'), '');
}
$('#aiProvider').addEventListener('change', () => {
  const p = $('#aiProvider').value;
  fillModels(p === 'anthropic' ? ['auto'] : [], settings.ai.provider === p ? settings.ai.model : (p === 'anthropic' ? 'auto' : ''));
  renderKeyState(); say($('#aiTestMsg'), '');
});
$('#aiTest').addEventListener('click', async () => {
  const btn = $('#aiTest'); btn.disabled = true; say($('#aiTestMsg'), 'Checking…');
  const r = await post('/api/admin/settings/models', { provider: $('#aiProvider').value, key: $('#aiKey').value.trim() || undefined });
  btn.disabled = false;
  if (!r.ok || !r.data.ok) return say($('#aiTestMsg'), r.data.error || 'Could not check the key.', false);
  fillModels(r.data.models, $('#aiModel').value || (r.data.models.includes('auto') ? 'auto' : r.data.models[0]));
  say($('#aiTestMsg'), `The key works: ${r.data.models.length} models available. Choose one and press Save.`, true);
});
$('#aiSave').addEventListener('click', async () => {
  const model = $('#aiModel').value;
  if (!model) return say($('#aiMsg'), 'Check the key and choose a model first.', false);
  const key = $('#aiKey').value.trim();
  // The server asks the AI one tiny real question with this key and model, and saves only if it answers,
  // so a typo or an empty account never takes the site down
  const btn = $('#aiSave'); btn.disabled = true;
  say($('#aiMsg'), 'Testing with a real question…');
  const r = await post('/api/admin/settings/ai', { provider: $('#aiProvider').value, model, key: key || undefined });
  btn.disabled = false;
  if (!r.ok) return say($('#aiMsg'), r.data.error || t('adm_err'), false);
  $('#aiKey').value = '';
  settings.ai = r.data.ai; renderKeyState();
  say($('#aiMsg'), 'Tested and saved: the AI answered with this key. The next question on the site uses it.', true);
});
$('#aiClear').addEventListener('click', async () => {
  if (!confirm('Remove the saved key for this provider? The site will fall back to the key set on the server, if any.')) return;
  const r = await post('/api/admin/settings/ai', { provider: $('#aiProvider').value, clear_key: true });
  if (!r.ok) return say($('#aiMsg'), r.data.error || t('adm_err'), false);
  settings.ai = r.data.ai; renderKeyState(); say($('#aiMsg'), 'The saved key was removed.', true);
});

// ---------- The assistant's instructions (Super Admin) ----------
function renderInstructions(v) {
  $('#insText').value = v.text;
  $('#insCount').textContent = `${v.text.length} / ${v.max} characters${v.version ? ` · version ${v.version}, saved by ${v.by} on ${when(v.at)}` : ''}`;
  $('#insHistory').innerHTML = v.history.length ? v.history.map(h => `<li><div><b>Version ${h.version}</b> · ${esc(h.by)} · ${esc(when(h.at))}
      <details class="small"><summary>Show</summary><div class="adm-try">${esc(h.text) || '<i>(empty)</i>'}</div></details></div>
      <div class="admin-actions">${h.version === v.version ? '<span class="muted small">current</span>' : `<button type="button" class="link-btn" data-restore="${h.version}">Use this version</button>`}</div></li>`).join('')
    : '<li class="muted">No saved versions yet.</li>';
}
async function loadInstructions() {
  if (!await loadSettings()) return;
  renderInstructions(settings.instructions);
  say($('#insMsg'), ''); $('#insTryOut').hidden = true;
}
$('#insText').addEventListener('input', () => { $('#insCount').textContent = `${$('#insText').value.length} / 4000 characters (not saved)`; });
$('#insSave').addEventListener('click', async () => {
  const r = await post('/api/admin/settings/instructions', { text: $('#insText').value });
  if (!r.ok) return say($('#insMsg'), r.data.error || t('adm_err'), false);
  renderInstructions(r.data); say($('#insMsg'), 'Saved. The next answer on the site follows these instructions.', true);
});
$('#insTry').addEventListener('click', async () => {
  const q = $('#insQ').value.trim();
  if (q.length < 3) return say($('#insMsg'), 'Type a question to try.', false);
  const btn = $('#insTry'); btn.disabled = true; say($('#insMsg'), 'Writing an answer with these instructions…'); $('#insTryOut').hidden = true;
  const r = await post('/api/admin/settings/instructions/try', { text: $('#insText').value, question: q });
  btn.disabled = false;
  if (!r.ok) return say($('#insMsg'), r.data.error || t('adm_err'), false);
  say($('#insMsg'), `Answer with these instructions (not saved yet) · ${r.data.sources} sources · ${r.data.model || ''}`, true);
  $('#insTryOut').textContent = r.data.answer || '(no answer)'; $('#insTryOut').hidden = false;
});
$('#insHistory').addEventListener('click', async e => {
  const v = e.target.closest('[data-restore]')?.dataset.restore;
  if (!v || !confirm(`Go back to version ${v}?`)) return;
  const r = await post('/api/admin/settings/instructions/restore', { version: Number(v) });
  if (!r.ok) return say($('#insMsg'), r.data.error || t('adm_err'), false);
  renderInstructions(r.data); say($('#insMsg'), `Version ${v} is in use again (saved as a new version).`, true);
});

// ---------- Site settings (Super Admin) ----------
const lines = id => $(id).value.split('\n').map(s => s.trim()).filter(Boolean);
async function loadSite() {
  if (!await loadSettings()) return;
  const s = settings.site, d = settings.defaults;
  $('#siteVisitor').checked = s.visitor_models;
  $('#siteQpm').value = s.questions_per_minute ?? ''; $('#siteQpm').placeholder = `default ${d.questions_per_minute}`;
  $('#siteQpd').value = s.daily_questions_per_ip ?? ''; $('#siteQpd').placeholder = `default ${d.daily_questions_per_ip}`;
  $('#siteBudget').value = s.daily_budget_usd ?? ''; $('#siteBudget').placeholder = `default ${d.daily_budget_usd}`;
  $('#siteFails').value = s.login_failures_per_minute ?? ''; $('#siteFails').placeholder = `default ${d.login_failures_per_minute}`;
  $('#siteSpent').textContent = `Spent on AI today: $${settings.spent_today_usd}. Empty boxes use the defaults.`;
  $('#noticeEn').value = s.notice.en || ''; $('#noticeRu').value = s.notice.ru || ''; $('#noticeKk').value = s.notice.kk || '';
  $('#sugEn').value = (s.suggested?.en || []).join('\n'); $('#sugRu').value = (s.suggested?.ru || []).join('\n'); $('#sugKk').value = (s.suggested?.kk || []).join('\n');
  say($('#siteMsg'), '');
}
$('#siteSave').addEventListener('click', async () => {
  const sug = { en: lines('#sugEn'), ru: lines('#sugRu'), kk: lines('#sugKk') };
  const r = await post('/api/admin/settings/site', {
    visitor_models: $('#siteVisitor').checked,
    questions_per_minute: $('#siteQpm').value, daily_questions_per_ip: $('#siteQpd').value, daily_budget_usd: $('#siteBudget').value, login_failures_per_minute: $('#siteFails').value,
    notice: { en: $('#noticeEn').value, ru: $('#noticeRu').value, kk: $('#noticeKk').value },
    suggested: sug.en.length || sug.ru.length || sug.kk.length ? sug : null,
  });
  if (!r.ok) return say($('#siteMsg'), r.data.error || t('adm_err'), false);
  say($('#siteMsg'), 'Saved. Visitors see the changes when they open or reload the site.', true);
});

// ---------- Team accounts and roles (Super Admin) ----------
let roles = [];
const roleSelect = (cur, id) => `<select data-role="${esc(id)}">${roles.map(r => option(r, ROLE_NAMES[r] || r, r === cur)).join('')}</select>`;
async function loadTeam() {
  const r = await api('/api/admin/users');
  if (!r.ok) return say($('#teamMsg'), r.data.error || t('adm_err'), false);
  roles = r.data.roles;
  $('#nuRole').innerHTML = roles.map(x => option(x, ROLE_NAMES[x] || x, x === 'editor')).join('');
  const users = r.data.users;
  $('#userList').innerHTML = users.length ? users.map(u => `<li${u.disabled ? ' class="muted"' : ''}>
      <div><b>${esc(u.name || u.username)}</b> <span class="muted small">@${esc(u.username)}${u.disabled ? ' · <b>disabled</b>' : ''}</span><br>
        <span class="muted small">Added by ${esc(u.created_by)} on ${esc(when(u.created_at))}${u.last_login ? ` · last sign-in ${esc(when(u.last_login))}` : ''}</span></div>
      <div class="admin-actions">${roleSelect(u.role, u.id)}
        <button type="button" class="link-btn" data-pass="${esc(u.id)}">New password</button>
        <button type="button" class="link-btn" data-toggle="${esc(u.id)}" data-off="${u.disabled ? '0' : '1'}">${u.disabled ? 'Enable' : 'Disable'}</button>
        <button type="button" class="link-btn danger" data-del="${esc(u.id)}" data-name="${esc(u.username)}">Delete</button></div></li>`).join('')
    : '<li class="muted">No accounts yet. You are signed in with the admin token: start by adding a Super Admin account for yourself.</li>';
}
$('#nuAdd').addEventListener('click', async () => {
  const r = await post('/api/admin/users/create', { name: $('#nuName').value, username: $('#nuUser').value.trim(), role: $('#nuRole').value, password: $('#nuPass').value });
  if (!r.ok) return say($('#teamMsg'), r.data.error || t('adm_err'), false);
  $('#nuName').value = ''; $('#nuUser').value = ''; $('#nuPass').value = '';
  say($('#teamMsg'), `Added ${r.data.user.username} as ${ROLE_NAMES[r.data.user.role]}. Send them the username and password privately.`, true);
  loadTeam();
});
$('#userList').addEventListener('change', async e => {
  const id = e.target.dataset.role;
  if (!id) return;
  const r = await post('/api/admin/users/update', { id, role: e.target.value });
  say($('#teamMsg'), r.ok ? 'Role changed. That person signs in again to use it.' : (r.data.error || t('adm_err')), r.ok);
  loadTeam();
});
$('#userList').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  let r;
  if (b.dataset.pass) {
    const pw = prompt('New password (at least 10 characters):');
    if (!pw) return;
    r = await post('/api/admin/users/update', { id: b.dataset.pass, password: pw });
  } else if (b.dataset.toggle) {
    r = await post('/api/admin/users/update', { id: b.dataset.toggle, disabled: b.dataset.off === '1' });
  } else if (b.dataset.del) {
    if (!confirm(`Delete the account ${b.dataset.name}? This cannot be undone.`)) return;
    r = await post('/api/admin/users/delete', { id: b.dataset.del });
  } else return;
  say($('#teamMsg'), r.ok ? 'Done.' : (r.data.error || t('adm_err')), r.ok);
  loadTeam();
});

// ---------- Activity log ----------
const ACTIONS = { login: 'signed in', login_failed: 'failed sign-in', password_changed: 'changed their password', ai_settings: 'changed the AI settings', instructions: 'saved the assistant instructions', site_settings: 'changed the site settings',
  user_created: 'added an account', user_updated: 'changed an account', user_deleted: 'deleted an account', research_added: 'added research',
  research_removed: 'removed research', library_auto: 'changed the daily air.org.kz check', source_hidden: 'hid a source', source_shown: 'showed a source again' };
async function loadActivity() {
  const r = await api('/api/admin/activity');
  if (!r.ok) return;
  const detail = a => [a.ip_hint && `from ${a.ip_hint}`, a.user && `account ${a.user}`, a.user_role && `role ${ROLE_NAMES[a.user_role] || a.user_role}`, a.changes?.length && a.changes.join(', '),
    a.provider && `provider ${a.provider}`, a.model && `model ${a.model}`, a.key, a.version && `version ${a.version}`, a.changed?.length && a.changed.join(', '),
    a.title, a.enabled !== undefined && (a.enabled ? 'on' : 'off')].filter(Boolean).join(' · ');
  $('#actList').innerHTML = r.data.activity.length ? r.data.activity.map(a => `<li><b>${esc(a.by)}</b> ${esc(ACTIONS[a.action] || a.action)}
      <span class="muted small">· ${esc(when(a.at))}${detail(a) ? ` · ${esc(detail(a))}` : ''}</span></li>`).join('') : '<li class="muted">Nothing yet.</li>';
}

document.addEventListener('click', e => { const l = e.target.closest('[data-lang]')?.dataset.lang; if (l) I18N.set(l); });
document.addEventListener('taza:lang', () => { renderDocs(); renderLibrary(); if (me && tab !== 'research') showTab(tab); });
I18N.apply();
$('#date').valueAsDate = new Date();
open();

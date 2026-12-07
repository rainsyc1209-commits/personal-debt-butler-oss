import { renderDashboard, renderDetail, renderSessions, renderQueue, beijingInputToISO } from './admin-render.mjs';
const $ = selector => document.querySelector(selector);
let token = sessionStorage.getItem('research-token') || '';
let reviewer = sessionStorage.getItem('research-reviewer') || '';
let page = 'sessions', selected;
const query = () => new URLSearchParams([...new FormData($('#filters'))].filter(([, value]) => value)).toString();
async function api(path, data) {
  const response = await fetch(path, { method: data ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, ...(data ? { 'Content-Type': 'application/json' } : {}) }, body: data ? JSON.stringify(data) : undefined });
  const body = await response.json();
  if (!response.ok) { if (response.status === 401) logout(); throw new Error(body.error || '操作未完成'); }
  return body;
}
async function run(work) { try { $('#status').textContent = '正在加载…'; await work(); $('#status').textContent = ''; } catch (error) { $('#status').textContent = error.message; } }
function logout() { token = ''; reviewer = ''; sessionStorage.removeItem('research-token'); sessionStorage.removeItem('research-reviewer'); $('#workspace').hidden = true; $('#login').hidden = false; $('#logout').hidden = true; $('#content').replaceChildren(); }
async function show() {
  const suffix = '?' + query();
  if (page === 'sessions') {
    $('#content').innerHTML = renderSessions(await api('/api/admin/sessions' + suffix));
  } else if (page === 'queue') {
    $('#content').innerHTML = renderQueue(await api('/api/admin/queue' + suffix));
  } else {
    $('#content').innerHTML = renderDashboard(await api('/api/admin/dashboard' + suffix));
  }
}
async function detail(id) {
  selected = id;
  $('#content').innerHTML = renderDetail(await api('/api/admin/sessions/' + encodeURIComponent(id)));
}
document.addEventListener('submit', event => {
  event.preventDefault();
  const form = event.target, data = Object.fromEntries(new FormData(form));
  run(async () => {
    if (form.id === 'login') {
      token = data.token; reviewer = data.reviewer.trim();
      await api('/api/admin/sessions');
      sessionStorage.setItem('research-token', token); sessionStorage.setItem('research-reviewer', reviewer);
      form.reset(); form.hidden = true; $('#workspace').hidden = false; $('#logout').hidden = false; await show();
    } else if (form.id === 'filters') await show();
    else if (form.id === 'review') { await api(`/api/admin/sessions/${selected}/review`, { ...data, tier: data.tier ? Number(data.tier) : null, reviewer }); await detail(selected); }
    else if (form.id === 'contact') { await api(`/api/admin/sessions/${selected}/contact`, { ...data, contacted_at: beijingInputToISO(data.contacted_at), reviewer }); await detail(selected); }
    else if (form.dataset.queue) { await api(`/api/admin/sessions/${form.dataset.id}/queue/${form.dataset.queue}`, { ...data, reviewer }); await show(); }
  });
});
document.addEventListener('click', event => {
  const button = event.target.closest('button'); if (!button) return;
  if (button.id === 'logout') logout();
  else if (button.dataset.page) run(async () => { page = button.dataset.page; await show(); });
  else if (button.dataset.session) run(() => detail(button.dataset.session));
  else if (button.hasAttribute('data-back')) run(show);
  else if (button.id === 'export') run(async () => {
    const response = await fetch('/api/admin/export.csv?' + query(), { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) throw new Error('导出失败，请检查凭证');
    const href = URL.createObjectURL(await response.blob()), link = document.createElement('a'); link.href = href; link.download = 'research.csv'; link.click(); URL.revokeObjectURL(href);
  });
});
if (token && reviewer) run(async () => { await api('/api/admin/sessions'); $('#login').hidden = true; $('#workspace').hidden = false; $('#logout').hidden = false; await show(); });

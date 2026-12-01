import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CONFIG = window.FLATMATE_CONFIG || {};
const SUPABASE_URL = String(CONFIG.SUPABASE_URL || '');
const SUPABASE_ANON_KEY = String(CONFIG.SUPABASE_ANON_KEY || '');
const configReady = SUPABASE_URL.startsWith('https://') && !SUPABASE_URL.includes('YOUR-PROJECT') && SUPABASE_ANON_KEY.length > 20 && !SUPABASE_ANON_KEY.includes('YOUR_SUPABASE');
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const today = new Date();
const isoToday = localDateString(today);
const state = {
  session: null, user: null, membership: null, household: null,
  members: [], chores: [], groceries: [], cleaning: [], expenses: [],
  contributions: [], notifications: [], channel: null, choreFilter: 'open',
  moneyMonth: isoToday.slice(0, 7), loading: false
};
let supabase;

function localDateString(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function initials(name) {
  return String(name || '?').trim().split(/\s+/).slice(0, 2).map(x => x[0] || '').join('').toUpperCase();
}
function memberName(id) {
  return state.members.find(m => m.user_id === id)?.display_name || (id ? 'Former housemate' : 'Household pot');
}
function money(value) {
  return new Intl.NumberFormat('en-ZA', { style: 'currency', currency: 'ZAR' }).format(Number(value || 0));
}
function dateLabel(value) {
  if (!value) return 'No due date';
  const d = new Date(`${value}T00:00:00`);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleDateString('en-ZA', { day: 'numeric', month: 'short' });
}
function monthRange(month) {
  const [year, mon] = month.split('-').map(Number);
  const start = `${month}-01`;
  const endDate = new Date(year, mon, 1);
  return { start, end: localDateString(endDate) };
}
function notify(message, isError = false) {
  const toast = document.createElement('div');
  toast.className = `toast${isError ? ' error' : ''}`;
  toast.textContent = message;
  $('#toast-region').append(toast);
  window.setTimeout(() => toast.remove(), 3600);
}
function setMessage(selector, message, isError = false) {
  const el = $(selector);
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('error', isError);
}
function showScreen(screen) {
  $('#auth-screen').classList.toggle('hidden', screen !== 'auth');
  $('#setup-screen').classList.toggle('hidden', screen !== 'setup');
  $('#app-shell').classList.toggle('hidden', screen !== 'app');
}
function friendlyError(error) {
  const message = error?.message || 'Something went wrong. Please try again.';
  if (/Invalid login credentials/i.test(message)) return 'Email or password is incorrect.';
  if (/Email not confirmed/i.test(message)) return 'Please confirm your email address, then sign in.';
  if (/duplicate key|already registered/i.test(message)) return 'That account already exists. Try signing in instead.';
  if (/JWT/i.test(message)) return 'Your session expired. Please sign in again.';
  return message;
}
function showAuthTab(tab) {
  $$('.auth-tab').forEach(button => button.classList.toggle('active', button.dataset.authTab === tab));
  $('#login-form').classList.toggle('hidden', tab !== 'login');
  $('#signup-form').classList.toggle('hidden', tab !== 'signup');
  setMessage('#auth-message', '');
}

async function boot() {
  $('#today-label').textContent = today.toLocaleDateString('en-ZA', { weekday: 'short', day: 'numeric', month: 'short' });
  $('#money-month').value = state.moneyMonth;
  ['#chore-form [name=due]', '#cleaning-form [name=due]', '#expense-form [name=date]', '#contribution-form [name=date]'].forEach(selector => { const input = $(selector); if (input) input.value = isoToday; });
  if (!configReady) {
    showScreen('auth');
    setMessage('#auth-message', 'Setup needed: add your Supabase Project URL and publishable/anon key to config.js, then reload this page.', true);
    $('#login-form').querySelector('button').disabled = true;
    $('#signup-form').querySelector('button').disabled = true;
    return;
  }
  supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });
  const { data, error } = await supabase.auth.getSession();
  if (error) setMessage('#auth-message', friendlyError(error), true);
  state.session = data?.session || null;
  if (state.session) await handleSession(state.session);
  else showScreen('auth');
  supabase.auth.onAuthStateChange((_event, session) => {
    state.session = session;
    queueMicrotask(async () => {
      if (session) await handleSession(session);
      else { resetHouseholdState(); showScreen('auth'); }
    });
  });
  bindEvents();
}

function resetHouseholdState() {
  if (state.channel) supabase?.removeChannel(state.channel);
  state.channel = null;
  state.user = null; state.membership = null; state.household = null;
  state.members = []; state.chores = []; state.groceries = []; state.cleaning = [];
  state.expenses = []; state.contributions = []; state.notifications = [];
}

async function handleSession(session) {
  if (!supabase || !session?.user) return;
  state.session = session;
  state.user = session.user;
  showScreen('setup');
  setMessage('#setup-message', 'Checking your household…');
  const { data: memberships, error } = await supabase
    .from('household_members')
    .select('id, household_id, user_id, display_name, role, joined_at')
    .eq('user_id', state.user.id)
    .order('joined_at', { ascending: true });
  if (error) {
    setMessage('#setup-message', `Could not load your household membership: ${friendlyError(error)}`, true);
    return;
  }
  if (!memberships?.length) {
    setMessage('#setup-message', 'Create a new household or join one with an invite code.');
    return;
  }
  state.membership = memberships[0];
  const { data: household, error: householdError } = await supabase
    .from('households').select('id, name, invite_code, created_by').eq('id', state.membership.household_id).single();
  if (householdError) {
    setMessage('#setup-message', `Could not load your household: ${friendlyError(householdError)}`, true);
    return;
  }
  state.household = household;
  await loadHouseholdData();
  showScreen('app');
  renderAll();
  subscribeToHousehold();
}

async function loadHouseholdData() {
  if (!state.household) return;
  const hid = state.household.id;
  const { start, end } = monthRange(state.moneyMonth);
  const results = await Promise.all([
    supabase.from('household_members').select('id, user_id, display_name, role, joined_at').eq('household_id', hid).order('joined_at'),
    supabase.from('chores').select('*').eq('household_id', hid).order('due_date', { ascending: true, nullsFirst: false }),
    supabase.from('groceries').select('*').eq('household_id', hid).order('created_at', { ascending: false }),
    supabase.from('cleaning_tasks').select('*').eq('household_id', hid).order('due_date', { ascending: true, nullsFirst: false }),
    supabase.from('expenses').select('*').eq('household_id', hid).gte('expense_date', start).lt('expense_date', end).order('expense_date', { ascending: false }),
    supabase.from('contributions').select('*').eq('household_id', hid).gte('contribution_date', start).lt('contribution_date', end).order('contribution_date', { ascending: false }),
    supabase.from('notifications').select('*').eq('household_id', hid).eq('user_id', state.user.id).order('created_at', { ascending: false }).limit(30)
  ]);
  const labels = ['housemates', 'chores', 'groceries', 'cleaning rota', 'expenses', 'contributions', 'notifications'];
  const failure = results.find(r => r.error);
  if (failure) {
    console.error('Supabase data load:', failure.error);
    notify(`Could not load ${labels[results.indexOf(failure)]}: ${friendlyError(failure.error)}`, true);
    return;
  }
  [state.members, state.chores, state.groceries, state.cleaning, state.expenses, state.contributions, state.notifications] = results.map(r => r.data || []);
  if (state.membership) {
    state.membership = state.members.find(m => m.user_id === state.user.id) || state.membership;
  }
}

function subscribeToHousehold() {
  if (state.channel) supabase.removeChannel(state.channel);
  const hid = state.household.id;
  let refreshQueued = false;
  const queueRefresh = () => {
    if (refreshQueued) return;
    refreshQueued = true;
    window.setTimeout(async () => {
      refreshQueued = false;
      await loadHouseholdData();
      renderAll();
    }, 350);
  };
  const channel = supabase.channel(`flatmate-household-${hid}`);
  ['household_members', 'chores', 'groceries', 'cleaning_tasks', 'expenses', 'contributions'].forEach(table => {
    channel.on('postgres_changes', { event: '*', schema: 'public', table, filter: `household_id=eq.${hid}` }, queueRefresh);
  });
  channel.on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications', filter: `user_id=eq.${state.user.id}` }, payload => {
    const notification = payload.new;
    queueRefresh();
    if (localStorage.getItem('flatmateHub.desktopAlerts') === 'yes' && 'Notification' in window && Notification.permission === 'granted') {
      const n = new Notification(notification.title || 'Flatmate Hub', { body: notification.message || 'You have a new household update.' });
      n.onclick = () => { window.focus(); $('#notifications-popover').classList.remove('hidden'); n.close(); };
    }
  });
  state.channel = channel.subscribe(status => {
    if (status === 'CHANNEL_ERROR') console.warn('Realtime channel error. Check that realtime tables are enabled in Supabase.');
  });
}

function populateMemberSelects() {
  const normal = state.members.map(m => `<option value="${escapeHtml(m.user_id)}">${escapeHtml(m.display_name)}${m.user_id === state.user.id ? ' (you)' : ''}</option>`).join('');
  $$('.member-select').forEach(select => {
    const previous = select.value;
    const includePot = select.name === 'paidBy';
    select.innerHTML = `${includePot ? '<option value="household">Household pot</option>' : ''}${normal}`;
    if ([...select.options].some(option => option.value === previous)) select.value = previous;
    else if (includePot && state.members.some(m => m.user_id === state.user.id)) select.value = state.user.id;
  });
}

function renderAll() {
  if (!state.household || !state.user) return;
  $('#side-household-name').textContent = state.household.name;
  $('#profile-name').textContent = state.membership?.display_name || 'Account';
  $('#profile-avatar').textContent = initials(state.membership?.display_name || 'A');
  $('#account-email').textContent = state.user.email || '';
  $('#invite-code').textContent = state.household.invite_code;
  $('#profile-form [name="displayName"]').value = state.membership?.display_name || '';
  $('#stat-members').textContent = state.members.length;
  $('#member-count-label').textContent = `${state.members.length} member${state.members.length === 1 ? '' : 's'}`;
  $('#settings-members').innerHTML = state.members.map(m => `<div class="settings-member"><span class="avatar">${escapeHtml(initials(m.display_name))}</span><span class="row-main"><b>${escapeHtml(m.display_name)}${m.user_id === state.user.id ? ' (you)' : ''}</b><small>${escapeHtml(m.user_id === state.household.created_by ? 'Household administrator' : 'Household member')}</small></span>${m.user_id === state.household.created_by ? '<span class="role-pill">Admin</span>' : ''}</div>`).join('');
  $('#sidebar-members').innerHTML = state.members.slice(0, 5).map(m => `<span class="avatar" title="${escapeHtml(m.display_name)}">${escapeHtml(initials(m.display_name))}</span>`).join('') + (state.members.length > 5 ? `<span class="avatar">+${state.members.length - 5}</span>` : '');
  populateMemberSelects();
  renderOverview(); renderChores(); renderGroceries(); renderCleaning(); renderMoney(); renderNotifications();
  $('#nav-chore-count').textContent = state.chores.filter(x => !x.is_done).length;
  $('#nav-grocery-count').textContent = state.groceries.filter(x => !x.is_bought).length;
}

function choreCard(task, kind = 'chores', compact = false) {
  const isCleaning = kind === 'cleaning';
  const done = !!task.is_done;
  const due = task.due_date;
  const overdue = due && due < isoToday && !done;
  const title = escapeHtml(task.title);
  const person = escapeHtml(memberName(task.assignee_id));
  return `<article class="task-card ${done ? 'completed' : ''}" data-kind="${kind}" data-id="${escapeHtml(task.id)}">
    <button class="task-check ${done ? 'done' : ''}" data-action="toggle" data-kind="${kind}" data-id="${escapeHtml(task.id)}" aria-label="${done ? 'Mark incomplete' : 'Mark complete'}">${done ? '✓' : ''}</button>
    ${isCleaning ? `<span class="rota-icon">${escapeHtml(task.icon || '🧹')}</span>` : ''}
    <div class="row-main"><b>${title}</b><div class="task-meta"><span>Assigned to ${person}</span><span class="task-tag ${overdue ? 'overdue' : ''}">${overdue ? 'Overdue · ' : 'Due · '}${dateLabel(due)}</span><span class="task-tag">${escapeHtml(task.frequency || 'Once')}</span></div></div>
    ${compact ? '' : `<button class="delete-button" data-action="delete" data-kind="${kind}" data-id="${escapeHtml(task.id)}" aria-label="Delete task">×</button>`}
  </article>`;
}

function renderOverview() {
  const openChores = state.chores.filter(x => !x.is_done);
  const openGroceries = state.groceries.filter(x => !x.is_bought);
  const weekEnd = new Date(); weekEnd.setDate(weekEnd.getDate() + 7);
  const weekEndIso = localDateString(weekEnd);
  const weekCleaning = state.cleaning.filter(x => !x.is_done && x.due_date >= isoToday && x.due_date <= weekEndIso);
  $('#stat-chores').textContent = openChores.length;
  $('#stat-groceries').textContent = openGroceries.length;
  $('#stat-cleaning').textContent = weekCleaning.length;
  $('#dashboard-chores').innerHTML = openChores.slice(0, 4).map(t => `<div class="compact-row"><button class="task-check" data-action="toggle" data-kind="chores" data-id="${escapeHtml(t.id)}" aria-label="Mark complete"></button><div class="row-main"><b>${escapeHtml(t.title)}</b><small>${escapeHtml(memberName(t.assignee_id))} · ${dateLabel(t.due_date)}</small></div></div>`).join('') || '<p class="muted small">No chores waiting. Nice work.</p>';
  $('#dashboard-groceries').innerHTML = openGroceries.slice(0, 4).map(g => `<div class="grocery-preview-row"><span class="grocery-bullet"></span><div class="row-main"><b>${escapeHtml(g.name)}</b><small>${escapeHtml(g.quantity || g.category || 'To buy')}</small></div></div>`).join('') || '<p class="muted small">Your shopping list is clear.</p>';
  $('#dashboard-cleaning').innerHTML = state.cleaning.filter(x => !x.is_done).slice(0, 3).map(t => `<div class="rota-preview-row"><span class="rota-icon">${escapeHtml(t.icon || '🧹')}</span><div class="row-main"><b>${escapeHtml(t.title)}</b><small>${escapeHtml(memberName(t.assignee_id))} · ${dateLabel(t.due_date)}</small></div></div>`).join('') || '<p class="muted small">Nothing scheduled on the rota.</p>';
  const totalExpenses = state.expenses.reduce((sum, x) => sum + Number(x.amount), 0);
  $('#dashboard-spend').textContent = money(totalExpenses);
  const balances = calculateBalances();
  $('#dashboard-balance-preview').innerHTML = balances.slice(0, 3).map(x => `<div class="balance-mini"><span>${escapeHtml(x.name)}</span><b class="${x.balance >= 0 ? 'positive' : 'negative'}">${x.balance >= 0 ? '+' : '−'}${money(Math.abs(x.balance))}</b></div>`).join('') || '<p class="muted small">Add members and record expenses to see balances.</p>';
}

function renderChores() {
  const all = state.chores;
  const list = all.filter(x => state.choreFilter === 'all' || (state.choreFilter === 'done' ? x.is_done : !x.is_done));
  $('#chore-list').innerHTML = list.map(t => choreCard(t)).join('') || `<div class="panel empty-state"><h2>${state.choreFilter === 'done' ? 'No completed chores yet' : 'Nothing on the chore list'}</h2><p class="muted small">Add a task above to get started.</p></div>`;
  $('#chore-result-count').textContent = `${list.length} task${list.length === 1 ? '' : 's'}`;
  $$('#chore-filters button').forEach(b => b.classList.toggle('active', b.dataset.filter === state.choreFilter));
}

function renderGroceries() {
  const open = state.groceries.filter(x => !x.is_bought);
  const bought = state.groceries.filter(x => x.is_bought);
  $('#grocery-remaining').textContent = open.length;
  $('#grocery-bought').textContent = bought.length;
  const progress = state.groceries.length ? Math.round(bought.length / state.groceries.length * 100) : 0;
  $('#grocery-progress').style.width = `${progress}%`;
  const ordered = [...open, ...bought];
  $('#grocery-list').innerHTML = ordered.map(g => `<div class="grocery-item ${g.is_bought ? 'bought' : ''}"><button class="task-check ${g.is_bought ? 'done' : ''}" data-action="grocery-toggle" data-id="${escapeHtml(g.id)}" aria-label="${g.is_bought ? 'Mark not bought' : 'Mark bought'}">${g.is_bought ? '✓' : ''}</button><div class="row-main"><b>${escapeHtml(g.name)}</b><small>${escapeHtml(g.quantity || 'Quantity not specified')} · Added by ${escapeHtml(memberName(g.added_by))}${g.is_bought && g.bought_by ? ` · Bought by ${escapeHtml(memberName(g.bought_by))}` : ''}</small></div><span class="category-label">${escapeHtml(g.category || 'Other')}</span><button class="delete-button" data-action="grocery-delete" data-id="${escapeHtml(g.id)}" aria-label="Remove item">×</button></div>`).join('') || '<p class="muted small">No groceries yet. Add the first item above.</p>';
  $('#dashboard-groceries').innerHTML = open.slice(0, 4).map(g => `<div class="grocery-preview-row"><span class="grocery-bullet"></span><div class="row-main"><b>${escapeHtml(g.name)}</b><small>${escapeHtml(g.quantity || g.category || 'To buy')}</small></div></div>`).join('') || '<p class="muted small">Your shopping list is clear.</p>';
}

function renderCleaning() {
  $('#cleaning-list').innerHTML = state.cleaning.map(t => choreCard(t, 'cleaning')).join('') || '<div class="panel"><p class="muted small">No cleaning duties scheduled. Add your first task above.</p></div>';
}

function calculateBalances() {
  const memberCount = Math.max(state.members.length, 1);
  const totalExpenses = state.expenses.reduce((sum, e) => sum + Number(e.amount), 0);
  const share = totalExpenses / memberCount;
  return state.members.map(member => {
    const contributed = state.contributions.filter(c => c.member_id === member.user_id).reduce((sum, c) => sum + Number(c.amount), 0);
    const paidPersonally = state.expenses.filter(e => e.paid_by === member.user_id).reduce((sum, e) => sum + Number(e.amount), 0);
    return { user_id: member.user_id, name: member.display_name, contributed, paidPersonally, share, balance: contributed + paidPersonally - share };
  });
}

function renderMoney() {
  const totalExpenses = state.expenses.reduce((sum, x) => sum + Number(x.amount), 0);
  const totalContributions = state.contributions.reduce((sum, x) => sum + Number(x.amount), 0);
  const share = state.members.length ? totalExpenses / state.members.length : 0;
  $('#month-expenses').textContent = money(totalExpenses);
  $('#month-contributions').textContent = money(totalContributions);
  $('#month-share').textContent = money(share);
  const balances = calculateBalances();
  $('#member-balances').innerHTML = balances.map(b => `<div class="member-balance"><span class="avatar">${escapeHtml(initials(b.name))}</span><span class="row-main"><b>${escapeHtml(b.name)}${b.user_id === state.user.id ? ' (you)' : ''}</b><small>Contributed ${money(b.contributed)} · Paid personally ${money(b.paidPersonally)}</small></span><span class="balance-value ${b.balance >= 0 ? 'positive' : 'negative'}">${b.balance >= 0 ? '+' : '−'}${money(Math.abs(b.balance))}</span></div>`).join('') || '<p class="muted small">No members found.</p>';
  const transactions = [
    ...state.expenses.map(x => ({ ...x, type: 'expense', date: x.expense_date, amount: Number(x.amount) })),
    ...state.contributions.map(x => ({ ...x, type: 'contribution', date: x.contribution_date, amount: Number(x.amount) }))
  ].sort((a, b) => b.date.localeCompare(a.date));
  $('#transactions-list').innerHTML = transactions.map(x => x.type === 'expense'
    ? `<div class="transaction-row"><span class="transaction-icon">↗</span><span class="row-main"><b>${escapeHtml(x.description)}</b><small>${dateLabel(x.date)} · Paid by ${escapeHtml(x.paid_by ? memberName(x.paid_by) : 'Household pot')} · ${escapeHtml(x.category || 'Other')}</small></span><strong class="transaction-amount">−${money(x.amount)}</strong><button class="delete-button" data-action="expense-delete" data-id="${escapeHtml(x.id)}" aria-label="Delete expense">×</button></div>`
    : `<div class="transaction-row"><span class="transaction-icon">＋</span><span class="row-main"><b>${escapeHtml(x.note || 'Household contribution')}</b><small>${dateLabel(x.date)} · Contributed by ${escapeHtml(memberName(x.member_id))}</small></span><strong class="transaction-amount income">+${money(x.amount)}</strong><button class="delete-button" data-action="contribution-delete" data-id="${escapeHtml(x.id)}" aria-label="Delete contribution">×</button></div>`).join('') || '<p class="muted small">No money activity recorded for this month.</p>';
}

function renderNotifications() {
  const unread = state.notifications.filter(n => !n.is_read).length;
  $('#notification-dot').classList.toggle('hidden', unread === 0);
  $('#notifications-list').innerHTML = state.notifications.map(n => `<div class="notification-item ${n.is_read ? '' : 'unread'}" data-notification-id="${escapeHtml(n.id)}"><span class="notification-badge">${n.kind === 'assignment' ? '✓' : '✦'}</span><span><b>${escapeHtml(n.title)}</b><small>${escapeHtml(n.message)} · ${new Date(n.created_at).toLocaleString('en-ZA', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</small></span></div>`).join('') || '<p class="muted small" style="padding:14px 4px">No notifications yet.</p>';
}

async function withSubmit(form, action, onError = null) {
  const button = form.querySelector('button[type="submit"]');
  if (button) { button.disabled = true; button.dataset.originalText = button.textContent; button.textContent = 'Saving…'; }
  try { await action(new FormData(form)); }
  catch (error) { console.error(error); if (onError) onError(error); else notify(friendlyError(error), true); }
  finally { if (button) { button.disabled = false; button.textContent = button.dataset.originalText || 'Save'; } }
}

async function insertRow(table, row, successMessage) {
  const { error } = await supabase.from(table).insert(row);
  if (error) throw error;
  notify(successMessage);
  await loadHouseholdData(); renderAll();
}
async function updateRow(table, id, changes, successMessage) {
  const { error } = await supabase.from(table).update(changes).eq('id', id).eq('household_id', state.household.id);
  if (error) throw error;
  if (successMessage) notify(successMessage);
  await loadHouseholdData(); renderAll();
}
async function deleteRow(table, id, successMessage) {
  const { error } = await supabase.from(table).delete().eq('id', id).eq('household_id', state.household.id);
  if (error) throw error;
  if (successMessage) notify(successMessage);
  await loadHouseholdData(); renderAll();
}

function bindEvents() {
  $$('.auth-tab').forEach(b => b.addEventListener('click', () => showAuthTab(b.dataset.authTab)));
  $('#login-form').addEventListener('submit', event => {
    event.preventDefault();
    withSubmit(event.currentTarget, async fd => {
      const { error } = await supabase.auth.signInWithPassword({ email: String(fd.get('email')).trim(), password: String(fd.get('password')) });
      if (error) throw error;
      setMessage('#auth-message', 'Signed in. Loading your household…');
    }, error => setMessage('#auth-message', friendlyError(error), true));
  });
  $('#signup-form').addEventListener('submit', event => {
    event.preventDefault();
    const form = event.currentTarget;
    withSubmit(form, async fd => {
      const { data, error } = await supabase.auth.signUp({
        email: String(fd.get('email')).trim(), password: String(fd.get('password')),
        options: { data: { display_name: String(fd.get('name')).trim() } }
      });
      if (error) throw error;
      if (data.session) setMessage('#auth-message', 'Account created. You can now set up or join a household.');
      else setMessage('#auth-message', 'Account created. Check your email to confirm your address, then sign in.');
      form.reset();
    }, error => setMessage('#auth-message', friendlyError(error), true));
  });
  $('#create-household-form').addEventListener('submit', event => {
    event.preventDefault();
    withSubmit(event.currentTarget, async fd => {
      const { data, error } = await supabase.rpc('create_household', { p_name: String(fd.get('household')).trim(), p_display_name: String(fd.get('displayName')).trim() });
      if (error) throw error;
      notify('Household created. Invite your flatmates with the code in Settings.');
      await handleSession(state.session);
    }, error => setMessage('#setup-message', friendlyError(error), true));
  });
  $('#join-household-form').addEventListener('submit', event => {
    event.preventDefault();
    withSubmit(event.currentTarget, async fd => {
      const { data, error } = await supabase.rpc('join_household', { p_invite_code: String(fd.get('code')).trim().toUpperCase(), p_display_name: String(fd.get('displayName')).trim() });
      if (error) throw error;
      notify('You joined the household. Welcome!');
      await handleSession(state.session);
    }, error => setMessage('#setup-message', friendlyError(error), true));
  });
  $('#setup-signout').addEventListener('click', signOut);
  $('#signout-button').addEventListener('click', signOut);
  $('#profile-button').addEventListener('click', () => switchView('settings'));
  $$('[data-view]').forEach(button => button.addEventListener('click', () => switchView(button.dataset.view)));
  $('#chore-filters').addEventListener('click', event => {
    const button = event.target.closest('[data-filter]'); if (!button) return;
    state.choreFilter = button.dataset.filter; renderChores();
  });
  $('#chore-form').addEventListener('submit', event => {
    event.preventDefault(); const form = event.currentTarget; withSubmit(form, async fd => {
      const row = { household_id: state.household.id, title: String(fd.get('title')).trim(), assignee_id: fd.get('assignee'), due_date: fd.get('due') || null, frequency: fd.get('frequency'), created_by: state.user.id };
      await insertRow('chores', row, 'Chore added to the shared list.'); form.reset(); form.querySelector('[name=due]').value = isoToday;
    });
  });
  $('#cleaning-form').addEventListener('submit', event => {
    event.preventDefault(); const form = event.currentTarget; withSubmit(form, async fd => {
      const row = { household_id: state.household.id, title: String(fd.get('title')).trim(), assignee_id: fd.get('assignee'), due_date: fd.get('due') || null, frequency: fd.get('frequency'), icon: '🧹', created_by: state.user.id };
      await insertRow('cleaning_tasks', row, 'Cleaning duty added to the rota.'); form.reset(); form.querySelector('[name=due]').value = isoToday;
    });
  });
  $('#grocery-form').addEventListener('submit', event => {
    event.preventDefault(); const form = event.currentTarget; withSubmit(form, async fd => {
      const row = { household_id: state.household.id, name: String(fd.get('name')).trim(), quantity: String(fd.get('quantity') || '').trim(), category: fd.get('category'), added_by: state.user.id };
      await insertRow('groceries', row, 'Added to the shared grocery list.'); form.reset();
    });
  });
  $('#expense-form').addEventListener('submit', event => {
    event.preventDefault(); const form = event.currentTarget; withSubmit(form, async fd => {
      const amount = Number(fd.get('amount')); if (!(amount > 0)) throw new Error('Enter an expense amount greater than zero.');
      const paidBy = fd.get('paidBy');
      const row = { household_id: state.household.id, description: String(fd.get('description')).trim(), amount, paid_by: paidBy === 'household' ? null : paidBy, category: fd.get('category'), expense_date: fd.get('date'), created_by: state.user.id };
      await insertRow('expenses', row, 'Expense recorded.'); form.reset(); form.querySelector('[name=date]').value = isoToday; form.querySelector('[name=paidBy]').value = state.user.id;
    });
  });
  $('#contribution-form').addEventListener('submit', event => {
    event.preventDefault(); const form = event.currentTarget; withSubmit(form, async fd => {
      const amount = Number(fd.get('amount')); if (!(amount > 0)) throw new Error('Enter a contribution amount greater than zero.');
      const row = { household_id: state.household.id, member_id: fd.get('member'), amount, contribution_date: fd.get('date'), note: String(fd.get('note') || '').trim() || null, recorded_by: state.user.id };
      await insertRow('contributions', row, 'Household contribution recorded.'); form.reset(); form.querySelector('[name=date]').value = isoToday;
    });
  });
  $('#money-month').addEventListener('change', async event => {
    if (!event.target.value) return;
    state.moneyMonth = event.target.value;
    await loadHouseholdData(); renderAll();
  });
  $('#profile-form').addEventListener('submit', event => {
    event.preventDefault(); withSubmit(event.currentTarget, async fd => {
      const displayName = String(fd.get('displayName')).trim(); if (!displayName) throw new Error('Enter a display name.');
      const { error } = await supabase.from('household_members').update({ display_name: displayName }).eq('household_id', state.household.id).eq('user_id', state.user.id);
      if (error) throw error;
      await loadHouseholdData(); renderAll(); notify('Your display name has been updated.');
    });
  });
  $('#copy-invite-button').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(state.household.invite_code); notify('Invite code copied.'); }
    catch { notify(`Your invite code is ${state.household.invite_code}`); }
  });
  $('#clear-bought-button').addEventListener('click', async () => {
    const bought = state.groceries.filter(g => g.is_bought);
    if (!bought.length) return notify('There are no bought items to clear.');
    if (!window.confirm(`Remove ${bought.length} bought item${bought.length === 1 ? '' : 's'} from the list?`)) return;
    const { error } = await supabase.from('groceries').delete().eq('household_id', state.household.id).eq('is_bought', true);
    if (error) return notify(friendlyError(error), true);
    await loadHouseholdData(); renderAll(); notify('Bought items cleared.');
  });
  document.addEventListener('click', handleActions);
  $('#notifications-button').addEventListener('click', () => $('#notifications-popover').classList.toggle('hidden'));
  document.addEventListener('click', event => {
    if (!event.target.closest('#notifications-button, #notifications-popover')) $('#notifications-popover').classList.add('hidden');
  });
  $('#mark-all-read').addEventListener('click', markAllRead);
  $('#notifications-list').addEventListener('click', async event => {
    const row = event.target.closest('[data-notification-id]'); if (!row) return;
    const { error } = await supabase.from('notifications').update({ is_read: true }).eq('id', row.dataset.notificationId).eq('user_id', state.user.id);
    if (error) notify(friendlyError(error), true); else { await loadHouseholdData(); renderNotifications(); }
  });
  $('#enable-alerts-button').addEventListener('click', enableBrowserAlerts);
  $('#confirm-dialog').addEventListener('click', event => { if (event.target === event.currentTarget) event.currentTarget.close(); });
}

async function handleActions(event) {
  const button = event.target.closest('[data-action]');
  if (!button || !state.household) return;
  const { action, kind, id } = button.dataset;
  try {
    if (action === 'toggle' && (kind === 'chores' || kind === 'cleaning')) {
      const row = state[kind].find(x => x.id === id); if (!row) return;
      await updateRow(kind === 'chores' ? 'chores' : 'cleaning_tasks', id, { is_done: !row.is_done, completed_at: !row.is_done ? new Date().toISOString() : null }, !row.is_done ? 'Marked as complete.' : 'Task moved back to to-do.');
    } else if (action === 'delete' && (kind === 'chores' || kind === 'cleaning')) {
      if (!window.confirm('Delete this task for everyone in the household?')) return;
      await deleteRow(kind === 'chores' ? 'chores' : 'cleaning_tasks', id, 'Task deleted.');
    } else if (action === 'grocery-toggle') {
      const row = state.groceries.find(x => x.id === id); if (!row) return;
      await updateRow('groceries', id, { is_bought: !row.is_bought, bought_by: !row.is_bought ? state.user.id : null }, !row.is_bought ? 'Marked as bought.' : 'Moved back to the shopping list.');
    } else if (action === 'grocery-delete') {
      if (!window.confirm('Remove this item from the shared grocery list?')) return;
      await deleteRow('groceries', id, 'Grocery item removed.');
    } else if (action === 'expense-delete') {
      if (!window.confirm('Delete this expense record?')) return;
      await deleteRow('expenses', id, 'Expense deleted.');
    } else if (action === 'contribution-delete') {
      if (!window.confirm('Delete this contribution record?')) return;
      await deleteRow('contributions', id, 'Contribution deleted.');
    }
  } catch (error) { notify(friendlyError(error), true); }
}

async function markAllRead() {
  const unreadIds = state.notifications.filter(n => !n.is_read).map(n => n.id);
  if (!unreadIds.length) return;
  const { error } = await supabase.from('notifications').update({ is_read: true }).in('id', unreadIds).eq('user_id', state.user.id);
  if (error) return notify(friendlyError(error), true);
  await loadHouseholdData(); renderNotifications();
}

async function enableBrowserAlerts() {
  if (!('Notification' in window)) return notify('This browser does not support desktop notifications.', true);
  const permission = await Notification.requestPermission();
  if (permission === 'granted') {
    localStorage.setItem('flatmateHub.desktopAlerts', 'yes');
    notify('Desktop alerts are enabled while Flatmate Hub is open.');
  } else {
    localStorage.removeItem('flatmateHub.desktopAlerts');
    notify('Desktop notification permission was not granted.', true);
  }
}

async function signOut() {
  if (!supabase) return;
  const { error } = await supabase.auth.signOut();
  if (error) notify(friendlyError(error), true);
  else { resetHouseholdState(); showScreen('auth'); showAuthTab('login'); }
}

function switchView(view) {
  const known = ['overview', 'chores', 'groceries', 'cleaning', 'money', 'settings'];
  const target = known.includes(view) ? view : 'overview';
  $$('.view').forEach(el => el.classList.toggle('active', el.id === `view-${target}`));
  $$('.nav-link, .mobile-nav button').forEach(el => el.classList.toggle('active', el.dataset.view === target));
  $('#breadcrumb-title').textContent = ({overview:'Overview',chores:'Chores',groceries:'Groceries',cleaning:'Cleaning rota',money:'Household money',settings:'Settings'})[target];
  if (target === 'money') renderMoney();
  if (target === 'settings') renderAll();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

boot().catch(error => {
  console.error(error);
  showScreen('auth');
  setMessage('#auth-message', friendlyError(error), true);
});

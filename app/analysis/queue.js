import { readJsonLines } from '../shared/json-lines.mjs';
import { bindBackLink, bindThemeToggle, element, get, isTyping, plural, readFlag, settingKeys, shownDatasets } from '../shared/preferences.mjs';
import { shownQuote } from '../shared/text.mjs';
import { formatTime } from '../shared/trace.mjs';
import { bindReviewKey, changeQueue, nextSuggestion, requestAnnotations, submitNoteOnEnter, withReviewKey } from './notes.js';

const picker = get('queue-dataset');
const status = get('queue-status');
const list = get('queue-list');
const clear = get('queue-clear');
const undo = get('queue-undo');
const groupFilter = get('queue-group');
const acceptGroup = get('queue-accept-group');
const groupAI = get('queue-group-ai');
const stopGroup = get('queue-stop-group');
const query = new URLSearchParams(location.search);
const drafts = new Map();
const acceptAction = '[data-action="accept"]';
const dismissAction = '[data-action="dismiss"]';
let items = [];
let groups = [];
let group = query.get('group') ?? 'all';
let selected;
let dismissed = [];
let busy = false;
let hasKey = false;
let groupRun;

bindThemeToggle(get('theme-toggle'));
bindBackLink();
const visible = shownDatasets().filter(({ id }) => id !== 'recordings');
picker.append(...visible.map(({ id, name }) => new Option(name, id, false, id === query.get('dataset'))));

const itemGroup = item => item.group ?? 'ungrouped';
const shownItems = () => group === 'all' ? items : items.filter(item => itemGroup(item) === group);
const findRow = id => [...list.children].find(row => row.dataset.id === id);

function remember() {
  const params = new URLSearchParams({ dataset: picker.value });
  if (group !== 'all') params.set('group', group);
  history.replaceState(null, '', '?' + params);
}

function selectRow(id) {
  selected = id;
  for (const row of list.children) {
    if (row.dataset.id === id) row.setAttribute('aria-current', 'true');
    else row.removeAttribute('aria-current');
  }
}

function button(label, action, click) {
  const node = element('button', 'header-link', label);
  node.type = 'button';
  node.dataset.action = action;
  node.addEventListener('click', click);
  return node;
}

const dismissButton = item => withReviewKey(button('Dismiss', 'dismiss', () => void act('dismiss', [item.id])), 'D');

function toggleEdit(item, editing) {
  if (busy) return;
  if (editing) drafts.set(item.id, item.text);
  else drafts.delete(item.id);
  const replacement = row(item);
  findRow(item.id).replaceWith(replacement);
  selectRow(item.id);
  replacement.querySelector(editing ? 'textarea' : '[data-action="edit"]').focus();
}

function editor(item) {
  const form = element('form', 'queue-editor');
  const input = element('textarea');
  Object.assign(input, { value: drafts.get(item.id), rows: 3, maxLength: 2000, required: true });
  input.setAttribute('aria-label', 'Edit suggested note');
  const submit = withReviewKey(element('button', 'header-link', 'Accept edit'), 'A');
  submit.type = 'submit';
  submit.dataset.action = 'accept';
  submit.disabled = !input.value.trim();
  const cancel = button('Cancel', 'cancel', () => toggleEdit(item, false));
  const dismiss = dismissButton(item);
  const actions = element('div', 'queue-actions');
  actions.append(dismiss, cancel, submit);
  form.append(input, actions);
  submitNoteOnEnter(input);
  input.addEventListener('input', () => {
    drafts.set(item.id, input.value);
    submit.disabled = !input.value.trim();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || !input.value.trim()) return;
    input.readOnly = submit.disabled = cancel.disabled = dismiss.disabled = true;
    await act('accept', [item.id], { edits: { [item.id]: input.value.trim() } });
    input.readOnly = submit.disabled = cancel.disabled = dismiss.disabled = false;
  });
  return form;
}

function row(item) {
  const node = element('li');
  node.dataset.id = item.id;
  node.tabIndex = -1;
  const body = element('div');
  const link = element('a', '', item.trace + (item.atMs == null ? '' : ' · ' + formatTime(item.atMs)));
  link.href = '/analysis/?' + new URLSearchParams({ session: item.traceId, note: item.id });
  const meta = element('div', 'queue-item-meta');
  const theme = groups.find(group => group.id === item.group);
  meta.append(link);
  if (theme) meta.append(element('span', 'queue-item-group', theme.name));
  const quote = item.highlight?.quote ?? item.quote;
  body.append(meta, ...(quote ? [element('q', '', shownQuote(quote))] : []));
  node.append(body);
  if (drafts.has(item.id)) {
    node.append(editor(item));
  } else {
    body.append(element('p', '', item.text));
    const actions = element('div', 'queue-actions');
    actions.append(
      withReviewKey(button('Accept', 'accept', () => void act('accept', [item.id])), 'A'),
      button('Edit', 'edit', () => toggleEdit(item, true)),
      dismissButton(item),
    );
    node.append(actions);
  }
  return node;
}

function showGroups(shown) {
  const counted = Map.groupBy(items, itemGroup);
  const option = (id, name, count) => new Option(`${name} (${count})`, id, false, id === group);
  groupFilter.replaceChildren(
    option('all', 'All suggestions', items.length),
    option('ungrouped', 'Ungrouped', counted.get('ungrouped')?.length ?? 0),
    ...groups.map(({ id, name }) => option(id, name, counted.get(id)?.length ?? 0)),
  );
  groupFilter.hidden = !groups.length;
  acceptGroup.hidden = group === 'all' || group === 'ungrouped' || !shown.length;
  acceptGroup.textContent = `Accept group (${shown.length})`;
}

function updateActions() {
  groupAI.disabled = busy || !hasKey || !items.length;
  groupAI.title = hasKey ? 'Group pending suggestions for review' : 'Add an OpenAI key to group suggestions';
  picker.disabled = groupFilter.disabled = acceptGroup.disabled = clear.disabled = undo.disabled = busy;
  stopGroup.hidden = !groupRun;
}

function showStatus(message, failed = false) {
  status.textContent = message;
  status.toggleAttribute('data-error', failed);
}

function show(queue, acceptedId) {
  const active = document.activeElement;
  const focused = active?.closest('#queue-list li')?.dataset.id;
  const before = shownItems();
  const index = Math.max(before.findIndex(item => item.id === selected), 0);
  items = queue.items;
  groups = queue.groups ?? [];
  hasKey = queue.hasKey;
  if (!groups.length || (group !== 'all' && group !== 'ungrouped' && !groups.some(entry => entry.id === group))) group = 'all';
  const shown = shownItems();
  const next = acceptedId ? nextSuggestion(before, acceptedId, shown)
    : shown.find(item => item.id === selected) ?? shown[Math.min(index, shown.length - 1)];
  for (const id of drafts.keys()) {
    if (!items.some(item => item.id === id)) drafts.delete(id);
  }
  remember();
  showGroups(shown);
  list.replaceChildren(...shown.map(row));
  selectRow(next?.id);
  const empty = get('queue-empty');
  empty.hidden = Boolean(shown.length);
  empty.textContent = group === 'all' ? 'No suggested notes.' : 'No suggested notes in this group.';
  get('queue-count').textContent = plural(shown.length, 'suggested note');
  clear.hidden = !shown.length;
  clear.textContent = group === 'all' ? 'Clear all' : 'Clear shown';
  undo.hidden = !dismissed.length;
  updateActions();
  const toolbarFocus = groupFilter.hidden ? groupAI : groupFilter;
  if (acceptedId) {
    const row = findRow(selected);
    (row?.querySelector(acceptAction + ':enabled') ?? row?.querySelector('textarea') ?? toolbarFocus).focus();
  } else if (focused) {
    const row = findRow(focused) ?? findRow(selected);
    const selector = active.dataset.action ? `[data-action="${active.dataset.action}"]` : active.matches('textarea') ? 'textarea' : 'a';
    (row?.querySelector(selector) ?? row ?? (dismissed.length ? undo : toolbarFocus)).focus({ preventScroll: true });
  } else if (active === clear || active === acceptGroup && acceptGroup.hidden) {
    (dismissed.length ? undo : toolbarFocus).focus({ preventScroll: true });
  } else if (active === undo) {
    (findRow(selected)?.querySelector(acceptAction) ?? toolbarFocus).focus({ preventScroll: true });
  }
}

async function run(request, acceptedId) {
  if (busy) return false;
  busy = true;
  updateActions();
  showStatus('');
  let queue;
  let succeeded = false;
  try {
    queue = await request();
    succeeded = true;
  } catch (error) {
    queue = error.current;
    const stopped = groupRun?.signal.aborted;
    if (groupRun && (stopped || error.status === 409)) queue = await requestAnnotations('/queue/' + picker.value).catch(() => queue);
    showStatus(stopped ? 'Grouping stopped.' : error.message, !stopped);
  } finally {
    busy = false;
    updateActions();
  }
  if (queue) show(queue, succeeded ? acceptedId : undefined);
  return succeeded;
}

const act = (action, ids, options) => run(async () => {
  const queue = await changeQueue(picker.value, { action, ids, ...options });
  dismissed = action === 'dismiss' ? ids : [];
  return queue;
}, action === 'accept' ? ids[0] : undefined);

function load() {
  dismissed = [];
  return run(() => requestAnnotations('/queue/' + picker.value));
}

async function requestGroups(signal) {
  showStatus('Categorizing suggestions…');
  const response = await fetch('/api/annotations/queue/' + picker.value, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ action: 'group-ai', ultrafast: readFlag(settingKeys.ultrafast) }),
  });
  if (!response.ok) {
    const { error } = await response.json();
    throw Object.assign(new Error(error), { status: response.status });
  }
  for await (const event of readJsonLines(response.body)) {
    if (event.type === 'progress') showStatus(event.message);
    if (event.type === 'result') return event.data;
    if (event.type === 'error') throw Object.assign(new Error(event.message), { status: event.status });
  }
  throw new Error('Grouping ended without a result. Try again.');
}

clear.addEventListener('click', () => void act('dismiss', shownItems().map(item => item.id)));
undo.addEventListener('click', () => void act('restore', dismissed));
groupAI.addEventListener('click', async () => {
  if (busy) return;
  groupRun = new AbortController();
  const success = await run(() => requestGroups(groupRun.signal));
  groupRun = undefined;
  updateActions();
  if (success) showStatus('Grouped into ' + plural(groups.length, 'theme') + '.');
  groupAI.focus({ preventScroll: true });
});
stopGroup.addEventListener('click', () => groupRun?.abort());
acceptGroup.addEventListener('click', () => {
  const shown = shownItems();
  const edits = Object.fromEntries(shown.filter(item => drafts.has(item.id)).map(item => [item.id, drafts.get(item.id)]));
  void act('accept', shown.map(item => item.id), { group, edits });
});

for (const type of ['focusin', 'pointerdown']) {
  list.addEventListener(type, event => {
    const row = event.target.closest('#queue-list li');
    if (row) selectRow(row.dataset.id);
  });
}

document.addEventListener('keydown', event => {
  const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
  if (!step || busy || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || isTyping(event.target)) return;
  const shown = shownItems();
  const index = shown.findIndex(item => item.id === selected);
  const row = findRow(shown[Math.min(shown.length - 1, Math.max(0, index + step))]?.id);
  if (!row) return;
  event.preventDefault();
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: 'nearest' });
});

function rowAction(selector, target) {
  if (busy) return;
  const row = target.closest?.('#queue-list li') ?? findRow(selected);
  return row?.querySelector(selector);
}

bindReviewKey('a', target => rowAction(acceptAction, target));
bindReviewKey('d', target => rowAction(dismissAction, target));
groupFilter.addEventListener('change', () => {
  group = groupFilter.value;
  show({ items, groups, hasKey });
});
picker.addEventListener('change', () => {
  group = 'all';
  selected = undefined;
  void load();
});
window.addEventListener('pageshow', event => { if (event.persisted) void load(); });
void load();

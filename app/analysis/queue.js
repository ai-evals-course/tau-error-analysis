import { bindBackLink, bindThemeToggle, element, get, plural, shownDatasets } from '../shared/preferences.mjs';
import { shownQuote } from '../shared/text.mjs';
import { formatTime } from '../shared/trace.mjs';
import { changeQueue, requestAnnotations } from './notes.js';

const picker = get('queue-dataset');
const status = get('queue-status');
const list = get('queue-list');
const clear = get('queue-clear');
const undo = get('queue-undo');
const wanted = new URLSearchParams(location.search).get('dataset');
let items = [];
let dismissed = [];
let busy = false;

bindThemeToggle(get('theme-toggle'));
bindBackLink();
const visible = shownDatasets().filter(({ id }) => id !== 'recordings');
picker.append(...visible.map(({ id, name }) => new Option(name, id, false, id === wanted)));

function button(label, action, item) {
  const node = element('button', 'header-link', label);
  node.type = 'button';
  node.dataset.action = action;
  node.addEventListener('click', () => void act(action, [item.id]));
  return node;
}

function row(item) {
  const node = element('li');
  const body = element('div');
  const link = element('a', '', item.trace + (item.atMs == null ? '' : ' · ' + formatTime(item.atMs)));
  link.href = '/analysis/?' + new URLSearchParams({ session: item.traceId, note: item.id });
  const quote = item.highlight?.quote ?? item.quote;
  body.append(link, ...(quote ? [element('q', '', shownQuote(quote))] : []), element('p', '', item.text));
  node.append(body, button('Accept', 'accept', item), button('Dismiss', 'dismiss', item));
  return node;
}

function show(queue) {
  // A redraw drops keyboard focus, so put it on the button now in the same place.
  const active = document.activeElement;
  const focused = [...list.querySelectorAll('button')].indexOf(active);
  items = queue.items;
  list.replaceChildren(...items.map(row));
  get('queue-empty').hidden = Boolean(items.length);
  get('queue-count').textContent = plural(items.length, 'suggested note');
  clear.hidden = !items.length;
  undo.hidden = !dismissed.length;
  const buttons = list.querySelectorAll('button');
  if (focused >= 0) {
    (buttons[Math.min(focused, buttons.length - 2 + (focused % 2))] ?? (dismissed.length ? undo : picker)).focus({ preventScroll: true });
  } else if (active === clear) {
    (dismissed.length ? undo : picker).focus({ preventScroll: true });
  } else if (active === undo) {
    (buttons[0] ?? picker).focus({ preventScroll: true });
  }
}

async function run(request) {
  if (busy) return;
  busy = true;
  status.textContent = '';
  try {
    show(await request());
  } catch (error) {
    if (error.current) show(error.current);
    status.textContent = error.message;
  } finally {
    busy = false;
  }
}

const act = (action, ids) => run(async () => {
  const queue = await changeQueue(picker.value, { action, ids });
  dismissed = action === 'dismiss' ? ids : [];
  return queue;
});
const load = () => {
  dismissed = [];
  return run(() => requestAnnotations('/queue/' + picker.value));
};

clear.addEventListener('click', () => void act('dismiss', items.map(item => item.id)));
undo.addEventListener('click', () => void act('restore', dismissed));
picker.addEventListener('change', () => {
  history.replaceState(null, '', '?' + new URLSearchParams({ dataset: picker.value }));
  void load();
});
window.addEventListener('pageshow', event => { if (event.persisted) void load(); });
void load();

import { readJsonLines } from '../shared/json-lines.mjs';
import { bindThemeToggle, element, get, plural, readFlag, settingKeys, shownDatasets } from '../shared/preferences.mjs';
import { shownQuote } from '../shared/text.mjs';
import { formatTime } from '../shared/trace.mjs';
import { codeKey, notFailure } from './instructions.mjs';
import { treemap } from './treemap.mjs';

const picker = get('codes-dataset');
const status = get('codes-status');
const moved = get('coded-status');
const codeNew = get('code-new');
const inferAgain = get('infer-again');
const undo = get('undo-run');
const stop = get('stop-run');
const map = get('treemap');
const mapLabel = element('span');
mapLabel.id = 'treemap-tooltip';
mapLabel.setAttribute('aria-hidden', 'true');
const list = get('code-list');
const sortCodes = get('sort-codes');
const notesList = get('coded-notes');
const query = new URLSearchParams(location.search);

let data;
let selected = query.get('code') ?? 'all';
let ascending = false;
let busy = false;
let run;
let nameEdit;
let blurSave;
let pointerSettled;

// A click moves focus on pointerdown. Keep its target in place until the click has run.
window.addEventListener('pointerdown', event => {
  const input = document.activeElement;
  if (!input?.matches('.code-rename input') || input === event.target || event.target === picker) return;
  const press = new AbortController();
  pointerSettled = new Promise(resolve => {
    const finish = () => {
      press.abort();
      pointerSettled = undefined;
      setTimeout(resolve, 0);
    };
    for (const type of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(type, finish, { signal: press.signal });
  });
}, true);

bindThemeToggle(get('theme-toggle'));
picker.append(...shownDatasets().map(({ id, name }) => new Option(name, id, false, id === query.get('dataset'))));

function showStatus(message, error = false) {
  status.textContent = message;
  status.hidden = !message;
  status.toggleAttribute('data-error', error);
}

function remember() {
  const params = new URLSearchParams({ dataset: picker.value });
  if (selected !== 'all') params.set('code', selected);
  history.replaceState(null, '', '/analysis/codes?' + params);
}

function groups() {
  const notes = data.notes.filter(note => !note.duplicateOf);
  const byCode = Map.groupBy(notes, note => note.code ?? 'none');
  const group = (id, name, notes = []) => ({ id, name, notes, conversations: new Set(notes.map(note => note.traceId)).size });
  const codes = data.codes.map(({ id, name }) => group(id, name, byCode.get(id)))
    .sort((a, b) => b.conversations - a.conversations || b.notes.length - a.notes.length || a.name.localeCompare(b.name));
  return { all: group('all', 'All notes', notes), none: group('none', 'Uncategorized', byCode.get('none')), codes };
}

// Only the list scrolls, so the page stays put.
function showChosen() {
  const box = list.getBoundingClientRect();
  const row = list.querySelector('[data-selected]').getBoundingClientRect();
  list.scrollTop += Math.min(row.top - box.top, Math.max(0, row.bottom - box.bottom));
}

function select(id, show = false) {
  nameEdit = undefined;
  selected = id === selected ? 'all' : id;
  remember();
  render();
  if (show) get('coded-title').scrollIntoView({ block: 'nearest' });
}

function hideMapLabel() { mapLabel.hidden = true; }

function showMapLabel(name, x, y) {
  mapLabel.textContent = name;
  mapLabel.hidden = false;
  const { width, height } = mapLabel.getBoundingClientRect();
  const { clientWidth, clientHeight } = document.documentElement;
  const gap = 8;
  const top = y + height + 2 * gap <= clientHeight ? y + gap : y - height - gap;
  mapLabel.style.left = Math.max(gap, Math.min(x + gap, clientWidth - width - gap)) + 'px';
  mapLabel.style.top = Math.max(gap, top) + 'px';
}

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') hideMapLabel();
});

function drawMap(codes) {
  hideMapLabel();
  const { width, height } = map.getBoundingClientRect();
  const coded = codes.filter(code => code.conversations);
  const filled = coded.filter(code => codeKey(code.name) !== codeKey(notFailure));
  get('treemap-caption').hidden = !filled.length;
  if (!width || !filled.length) {
    const empty = element('p', 'treemap-empty');
    if (run) empty.append('The AI is categorizing your notes…');
    else if (coded.length) empty.append('No note describes a failure yet.');
    else if (data.notes.length) empty.append('No note has a category yet. Let the AI categorize them, or pick a category on a note below.');
    else {
      const read = element('a', '', 'read traces');
      read.href = '/analysis/?' + new URLSearchParams({ dataset: picker.value });
      empty.append('A category names a kind of failure, such as “Unexplained transfer”. Write notes while you ', read, ', then group them here.');
    }
    map.replaceChildren(empty);
    return;
  }
  const tiles = treemap(filled.map(code => code.conversations), width, height);
  map.replaceChildren(...filled.map((code, index) => {
    const { x, y, width, height } = tiles[index];
    const tile = element('button', 'tile');
    tile.type = 'button';
    tile.setAttribute('aria-label', code.name + ': ' + plural(code.conversations, 'conversation') + ', ' + plural(code.notes.length, 'note'));
    tile.setAttribute('aria-pressed', String(code.id === selected));
    tile.dataset.code = code.id;
    Object.assign(tile.style, { left: x + 'px', top: y + 'px', width: Math.max(0, width - 2) + 'px', height: Math.max(0, height - 2) + 'px' });
    tile.append(element('span', 'tile-count', String(code.conversations)));
    if (width > 60 && height > 44) tile.append(element('span', 'tile-name', code.name));
    tile.addEventListener('pointerenter', event => {
      if (event.pointerType !== 'touch') showMapLabel(code.name, event.clientX, event.clientY);
    });
    tile.addEventListener('pointerleave', hideMapLabel);
    tile.addEventListener('focus', () => {
      if (!tile.matches(':focus-visible')) return;
      const { left, top, height } = tile.getBoundingClientRect();
      showMapLabel(code.name, left, top + Math.min(24, height));
    });
    tile.addEventListener('blur', hideMapLabel);
    tile.addEventListener('click', () => select(code.id, true));
    return tile;
  }), mapLabel);
}

async function editCodeName(id, name, into) {
  if (blurSave) await blurSave;
  if (busy) return;
  selected = id;
  nameEdit = { id, name, into };
  remember();
  render();
  const input = list.querySelector('.code-name-edit input');
  input.focus({ preventScroll: true });
  input.select();
}

function renderAfterBlur() {
  const { code, renameCode } = document.activeElement.dataset;
  render();
  const focus = code ? '[data-code="' + code + '"]' : renameCode && '[data-rename-code="' + renameCode + '"]';
  if (focus) list.querySelector(focus)?.focus({ preventScroll: true });
}

function codeNameEditor(id, original) {
  const draft = nameEdit;
  const form = element('form', 'code-name-edit');
  const input = element('input');
  Object.assign(input, { value: draft.name, maxLength: 64, required: true, autocomplete: 'off' });
  input.setAttribute('aria-label', draft.into ? 'Merged category name' : 'Category name');
  const close = () => {
    nameEdit = undefined;
    render();
    list.querySelector('[data-selected] .code-pencil').focus({ preventScroll: true });
  };
  input.disabled = busy;
  form.append(input);
  const save = draft.into ? element('button', '', 'Merge categories') : null;
  const update = () => {
    draft.name = input.value;
    if (save) save.disabled = busy || !input.value.trim();
  };
  update();
  input.addEventListener('input', update);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (busy || !draft.name.trim()) return;
    if (draft.into) void change({ action: 'merge', code: id, name: draft.name, into: draft.into }, draft.into);
    else if (draft.name.trim() === original) close();
    else void change({ action: 'rename', code: id, name: draft.name });
  });
  form.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    close();
  });
  if (save) {
    const cancel = element('button', '', 'Cancel');
    cancel.type = 'button';
    cancel.disabled = busy;
    cancel.addEventListener('click', close);
    form.append(save, cancel);
  } else {
    form.classList.add('code-rename');
    const hint = element('span', '', 'Enter to save · Esc to discard');
    hint.id = 'code-rename-hint';
    input.setAttribute('aria-describedby', hint.id);
    form.append(hint);
    input.addEventListener('blur', async () => {
      if (busy || !input.isConnected || nameEdit !== draft) return;
      const afterPress = pointerSettled;
      const name = draft.name.trim();
      if (!name || name === original) {
        await afterPress;
        if (nameEdit === draft && document.activeElement !== input) {
          nameEdit = undefined;
          renderAfterBlur();
        }
        return;
      }
      blurSave = change({ action: 'rename', code: id, name }, id, { afterPress })
        .finally(() => { blurSave = undefined; });
    });
  }
  return form;
}

function codeRow({ id, name, notes, conversations }, others) {
  const row = element('li');
  row.toggleAttribute('data-selected', id === selected);
  if (id === selected && nameEdit?.id === id) {
    row.append(codeNameEditor(id, name));
    return row;
  }
  const entry = element('div', 'code-entry');
  const button = element('button', 'code-row');
  button.type = 'button';
  button.dataset.code = id;
  button.setAttribute('aria-pressed', String(id === selected));
  button.setAttribute('aria-label', name + ', ' + plural(conversations, 'conversation'));
  button.append(element('span', 'code-name', name), element('span', 'code-count', String(conversations)));
  button.addEventListener('click', () => {
    select(id);
    list.querySelector('[data-code="' + id + '"]').focus({ preventScroll: true });
  });
  entry.append(button);
  if (others) {
    const pencil = element('button', 'code-pencil');
    pencil.type = 'button';
    pencil.disabled = busy;
    pencil.dataset.renameCode = id;
    pencil.title = 'Rename category';
    pencil.setAttribute('aria-label', 'Rename ' + name);
    pencil.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5 4 4M4 20l4.5-1 12-12-3.5-3.5-12 12L4 20Z"/></svg>';
    pencil.addEventListener('click', () => void editCodeName(id, name));
    entry.append(pencil);
  }
  row.append(entry);
  if (others && id === selected) row.append(codeTools(id, name, notes, others));
  return row;
}

function renderCodeList(none, codes) {
  const direction = ascending ? 1 : -1;
  const ordered = [none, ...codes].sort((a, b) => direction * (a.conversations - b.conversations) || a.name.localeCompare(b.name));
  list.replaceChildren(...ordered.map(code => codeRow(code, code === none ? undefined : codes.filter(other => other !== code))));
  sortCodes.lastElementChild.textContent = ascending ? '↑' : '↓';
  sortCodes.setAttribute('aria-label', `Conversations, sorted ${ascending ? 'lowest' : 'highest'} first`);
  sortCodes.title = `Sort conversations ${ascending ? 'highest' : 'lowest'} first`;
  if (selected !== 'all') showChosen();
}

// The second press confirms. Leaving the button starts over.
function pressTwice(button, question, act) {
  const label = button.textContent;
  button.type = 'button';
  button.addEventListener('click', () => {
    if (question && button.textContent === label) button.textContent = question;
    else act();
  });
  button.addEventListener('blur', () => { button.textContent = label; });
}

function codeTools(id, name, notes, others) {
  const tools = element('div', 'code-tools');
  if (others.length) {
    const merge = element('form', 'merge-code');
    const into = element('select');
    into.setAttribute('aria-label', 'Merge ' + name + ' into');
    into.append(new Option('Merge into…', ''), ...others.map(code => new Option(code.name, code.id)));
    const button = element('button', '', 'Merge');
    button.disabled = true;
    into.addEventListener('change', () => {
      button.disabled = !into.value;
    });
    merge.addEventListener('submit', event => {
      event.preventDefault();
      if (into.value) void editCodeName(id, into.selectedOptions[0].text, into.value);
    });
    merge.append(into, button);
    tools.append(merge);
  }

  const remove = element('button', 'delete-code', 'Delete');
  pressTwice(remove, notes.length && 'Delete and uncategorize ' + plural(notes.length, 'note') + '?',
    () => void change({ action: 'delete', code: id }, 'none'));
  tools.append(remove);
  return tools;
}

function noteRow(note, codes) {
  const row = element('li');
  const body = element('div', 'coded-note');
  const link = element(note.trace ? 'a' : 'div', 'note-link');
  if (note.trace) link.href = '/analysis/?' + new URLSearchParams({ session: note.traceId, note: note.id });
  if (note.highlight) link.append(element('q', '', shownQuote(note.highlight.quote)));
  link.append(element('span', 'note-text', note.text));
  if (note.source === 'suggested') link.append(element('span', 'suggested-tag', 'Suggested'));
  const missing = picker.value === 'recordings' ? 'Recording deleted' : 'Trace not downloaded';
  const source = [note.trace ?? missing, note.atMs == null ? '' : formatTime(note.atMs),
    note.duplicateCount ? plural(note.duplicateCount + 1, 'overlapping note') : ''];
  link.append(element('span', 'note-source', source.filter(Boolean).join(' · ')));
  body.append(link);

  const place = element('div', 'note-place');
  const picked = element('select');
  picked.dataset.note = note.id;
  picked.setAttribute('aria-label', 'Category for: ' + note.text.slice(0, 80));
  picked.append(new Option('Uncategorized', ''), ...codes.map(code => new Option(code.name, code.id)), new Option('New category…', 'new'));
  picked.value = note.code ?? '';
  const target = { action: 'place', trace: note.traceId, note: note.id };
  picked.addEventListener('change', () => {
    if (picked.value !== 'new') return void change({ ...target, code: picked.value || null });
    const form = element('form');
    const input = element('input');
    Object.assign(input, { maxLength: 64, required: true, autocomplete: 'off', placeholder: 'New category' });
    input.setAttribute('aria-label', 'New category for this note');
    form.append(input, element('button', '', 'Add'));
    form.addEventListener('submit', event => {
      event.preventDefault();
      void change({ ...target, name: input.value });
    });
    form.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      picked.value = note.code ?? '';
      form.replaceWith(picked);
      picked.focus();
    });
    picked.replaceWith(form);
    input.focus();
  });
  place.append(picked, element('span', 'placed-by', note.by ? 'Placed by ' + (note.by === 'you' ? 'you' : 'AI') : ''));
  row.append(body, place);
  return row;
}

function render() {
  const { all, none, codes } = groups();
  const current = [all, none, ...codes].find(({ id }) => id === selected) ?? all;
  selected = current.id;
  if (nameEdit?.id !== selected) nameEdit = undefined;
  moved.textContent = '';
  get('codes-layout').hidden = false;
  get('read-traces').href = '/analysis/?' + new URLSearchParams({ dataset: picker.value });
  get('edit-prompt').href = '/analysis/settings?' + new URLSearchParams({ dataset: picker.value }) + '#categorize-prompt';
  get('codes-progress').textContent = all.notes.length - none.notes.length + ' of ' + plural(all.notes.length, 'note') + ' categorized';

  const hasAi = all.notes.some(note => note.by === 'ai');
  const redo = all.notes.filter(note => note.by !== 'you').length;
  codeNew.textContent = 'Categorize ' + (none.notes.length ? plural(none.notes.length, 'note') : 'notes') + ' with AI';
  codeNew.disabled = busy || !data.hasKey || !none.notes.length;
  inferAgain.textContent = 'Redo the categories' + (hasAi ? ' (' + plural(redo, 'note') + ')' : '');
  inferAgain.disabled = busy || !data.hasKey || !hasAi;
  undo.hidden = !data.canUndo || busy;
  stop.hidden = !run;

  drawMap(codes);
  renderCodeList(none, codes);
  get('coded-title').textContent = current.name;
  get('coded-empty').textContent = { all: 'No notes yet.', none: 'Every note has a category.' }[current.id] ?? 'No note is in this category.';
  get('coded-empty').hidden = current.notes.length > 0;
  const byName = codes.toSorted((a, b) => a.name.localeCompare(b.name));
  notesList.replaceChildren(...current.notes.map(note => noteRow(note, byName)));
  picker.disabled = busy;
  for (const control of get('codes-layout').querySelectorAll('.code-tools *, #new-code *, .note-place select')) {
    if (busy) control.disabled = true;
  }
  if (!busy) {
    for (const control of get('codes-layout').querySelectorAll('#new-code *')) control.disabled = false;
  }
}

async function request(body, signal, keepalive = false) {
  const response = await fetch('/api/annotations/codes/' + picker.value, body && {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, revision: data.revision }), signal, keepalive,
  });
  let failure = { status: response.status, message: 'The run ended without an answer.' };
  if (response.ok && response.headers.get('Content-Type').startsWith('application/x-ndjson')) {
    for await (const event of readJsonLines(response.body)) {
      if (event.type === 'progress') showStatus(event.message);
      else if (event.type === 'result') return event.data;
      else failure = event;
    }
  } else {
    const result = await response.json();
    if (response.ok) return result;
    failure.message = result.error;
  }
  throw Object.assign(new Error(failure.message), { status: failure.status });
}

async function change(body, next = selected, onBlur) {
  if (!onBlur && blurSave) await blurSave;
  if (busy) return;
  const dataset = picker.value;
  const draft = nameEdit;
  busy = true;
  if (body.action === 'infer') run = new AbortController();
  if (!onBlur) {
    showStatus(run ? 'Starting…' : '');
    render();
  }
  let message = '';
  let failed = false;
  try {
    data = await request(body, run?.signal, Boolean(onBlur));
    if (!onBlur) selected = next;
    if (nameEdit === draft) nameEdit = undefined;
    if (data.added) message = 'Added to the Categorize notes prompt in Settings: ' + data.added;
    else if (body.action === 'infer') message = 'Done. You can undo this run until you change a category or move a note.';
  } catch (error) {
    failed = !run?.signal.aborted;
    message = failed ? error.message : 'Stopped. Nothing changed.';
    if (dataset === picker.value && (!failed || [404, 409].includes(error.status))) data = await request().catch(() => data);
  } finally {
    if (onBlur) await onBlur.afterPress;
    busy = false;
    run = undefined;
    if (dataset === picker.value) {
      remember();
      if (onBlur && !failed) renderAfterBlur();
      else {
        render();
        if (document.activeElement === document.body) {
          (notesList.querySelector('[data-note="' + body.note + '"]') ?? list.querySelector('.code-name-edit input, [aria-pressed="true"]') ?? sortCodes).focus({ preventScroll: true });
        }
      }
      showStatus(message, failed);
      const placed = body.action === 'place' && !failed && data.notes.find(note => note.id === body.note);
      if (placed) moved.textContent = 'Moved to ' + (data.codes.find(({ id }) => id === placed.code)?.name ?? 'Uncategorized') + '.';
    }
  }
}

async function load() {
  try {
    data = await request();
    render();
    remember();
    showStatus(data.hasKey ? '' : 'To let the AI categorize notes, put your OpenAI key in .local/.env.local as OPENAI_API_KEY=your_key, then reload this page.');
  } catch (error) {
    showStatus(error.message, true);
  }
}

picker.addEventListener('change', async () => {
  if (blurSave) await blurSave;
  selected = 'all';
  void load();
});
sortCodes.addEventListener('click', () => {
  ascending = !ascending;
  const { none, codes } = groups();
  renderCodeList(none, codes);
});
const ultrafast = () => readFlag(settingKeys.ultrafast);
codeNew.addEventListener('click', () => void change({ action: 'infer', ultrafast: ultrafast() }, selected === 'none' ? 'all' : selected));
inferAgain.addEventListener('click', () => void change({ action: 'infer', again: true, ultrafast: ultrafast() }));
undo.addEventListener('click', () => void change({ action: 'undo' }));
stop.addEventListener('click', () => run?.abort());
get('new-code').addEventListener('submit', event => {
  event.preventDefault();
  const name = get('new-code-name').value;
  void change({ action: 'create', name }).then(() => {
    if (status.hasAttribute('data-error')) return;
    get('new-code-name').value = '';
    get('new-code-name').focus();
  });
});
new ResizeObserver(() => { if (data) drawMap(groups().codes); }).observe(map);
window.addEventListener('pageshow', event => { if (event.persisted) void load(); });
await load();

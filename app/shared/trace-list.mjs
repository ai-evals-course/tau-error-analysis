import { element, get, isTyping, plural } from './preferences.mjs';
import { datasets } from './trace.mjs';

// Shared trace sidebar. [ and ] move between traces.
export function createTraceList({ names, narrowAt, urlFor, onSelect, onDataset, onDelete, filters, enabled = () => true }) {
  const sidebar = get('trace-sidebar');
  const toggle = get('sidebar-toggle');
  const nav = get('trace-nav');
  const picker = get('trace-dataset');
  const status = get('trace-status');
  const items = get('trace-items');
  const deleteAll = get('delete-all-captures');
  const tools = sidebar.querySelector('.sidebar-tools');
  if (tools?.childElementCount === 1) tools.append(picker.parentElement);
  const narrow = matchMedia('(max-width: ' + narrowAt + 'px)');
  let traces = [];
  let selected;
  let locked = false;
  picker.append(...datasets.filter(({ id }) => names.includes(id)).map(({ id, name }) => new Option(name, id)));
  picker.value = names[0];
  if (names.length === 1) {
    picker.hidden = true;
    picker.before(element('span', 'trace-dataset-label', picker.options[0].text));
  }

  const inDataset = () => traces.filter(trace => trace.dataset === picker.value);
  const visible = () => inDataset().filter(trace => !filters || filters.matches(trace));

  function open(show) {
    document.body.classList.toggle('sidebar-open', show);
    toggle.setAttribute('aria-expanded', String(show));
    toggle.setAttribute('aria-label', show ? 'Hide traces' : 'Show traces');
    nav.hidden = !show;
    if (show) items.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' });
  }
  function fit() {
    document.body.classList.toggle('sidebar-drawer', narrow.matches);
    open(!narrow.matches);
  }
  fit();
  narrow.addEventListener('change', fit);
  toggle.addEventListener('click', () => open(nav.hidden));
  function closeOutside(target) {
    if (narrow.matches && !nav.hidden && target && !sidebar.contains(target)) open(false);
  }
  document.addEventListener('pointerdown', event => closeOutside(event.target));
  sidebar.addEventListener('focusout', event => closeOutside(event.relatedTarget));

  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || !enabled()) return;
    if (event.key === 'Escape' && !nav.hidden && !document.querySelector(':popover-open') && (narrow.matches || sidebar.contains(event.target))) {
      event.preventDefault();
      open(false);
      toggle.focus();
    } else if ('[]'.includes(event.key) && !isTyping(event.target) && !locked) {
      event.preventDefault();
      move(event.key === ']' ? 1 : -1);
    }
  });

  function row(trace) {
    const item = element('li');
    const link = element('a');
    link.href = urlFor(trace.id);
    link.dataset.id = trace.id;
    const line = element('span', 'trace-line');
    line.append(element('span', 'trace-title', trace.title), element('span', 'trace-detail', trace.detail ?? ''));
    link.append(line);
    if (trace.opening) link.append(element('span', 'trace-opening', trace.opening));
    const notes = trace.noteCount ? plural(trace.noteCount, 'note') : '';
    const mark = [trace.reviewed && '✓ Reviewed', notes].filter(Boolean).join(' · ');
    if (mark) link.append(element('span', 'trace-mark', mark));
    if (trace.suggestedCount) link.append(element('span', 'trace-suggested', trace.suggestedCount + ' suggested'));
    link.addEventListener('click', event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      if (locked) return;
      if (narrow.matches) open(false);
      onSelect(trace.id);
    });
    item.append(link);
    if (onDelete && trace.dataset === 'recordings') {
      const remove = element('button', 'delete-capture');
      remove.type = 'button';
      remove.title = 'Delete this recording';
      remove.setAttribute('aria-label', 'Delete recording from ' + trace.title);
      remove.append(deleteAll.querySelector('svg').cloneNode(true));
      remove.addEventListener('click', () => onDelete(trace.id, trace.title));
      item.append(remove);
    }
    return item;
  }

  function markSelected(scroll = false) {
    for (const link of items.querySelectorAll('a')) {
      if (link.dataset.id === selected) link.setAttribute('aria-current', 'true');
      else link.removeAttribute('aria-current');
    }
    if (scroll && !nav.hidden) items.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' });
  }

  function setStatus(message) {
    status.textContent = message ?? (inDataset().length ? '' : picker.value === 'recordings'
      ? 'No recordings yet.' : 'This dataset hasn’t been downloaded.');
  }

  function lock(value) {
    locked = value;
    picker.disabled = locked;
    deleteAll.hidden = !onDelete || picker.value !== 'recordings';
    deleteAll.disabled = locked || !items.childElementCount;
    for (const button of items.querySelectorAll('button')) button.disabled = locked;
    for (const link of items.querySelectorAll('a')) {
      link.setAttribute('aria-disabled', String(locked));
      link.tabIndex = locked ? -1 : 0;
    }
  }

  function render(scroll = false) {
    const { scrollTop } = items;
    filters?.show(inDataset());
    items.replaceChildren(...visible().map(row));
    items.scrollTop = scrollTop;
    setStatus();
    markSelected(scroll);
    lock(locked);
  }

  // The trace before or after the open one, which the filters may have just hidden.
  function neighbor(step) {
    const all = inDataset();
    const index = all.findIndex(trace => trace.id === selected);
    const shown = new Set(visible());
    return (step < 0 ? all.slice(0, Math.max(index, 0)).reverse() : all.slice(index + 1)).find(trace => shown.has(trace));
  }

  function move(step) {
    const next = neighbor(step);
    if (next) onSelect(next.id);
  }

  picker.addEventListener('change', () => {
    render();
    onDataset?.(picker.value, visible());
  });
  if (onDelete) deleteAll.addEventListener('click', () => onDelete());

  return {
    lock, move, neighbor, render, setStatus, visible,
    close() { if (narrow.matches) open(false); },
    get dataset() { return picker.value; },
    find: id => traces.find(trace => trace.id === id),
    show(list) {
      traces = list.filter(trace => names.includes(trace.dataset));
      const current = traces.find(trace => trace.id === selected);
      if (current) picker.value = current.dataset;
      render();
    },
    select(id) {
      const changed = id !== selected;
      selected = id;
      const dataset = traces.find(trace => trace.id === id)?.dataset;
      if (dataset && dataset !== picker.value) {
        picker.value = dataset;
        render(changed);
      } else {
        markSelected(changed);
      }
    },
    update(id, changes) {
      const trace = traces.find(trace => trace.id === id);
      if (!trace) return;
      Object.assign(trace, changes);
      const link = [...items.querySelectorAll('a')].find(link => link.dataset.id === id);
      link?.parentElement.replaceWith(row(trace));
      markSelected();
    },
  };
}

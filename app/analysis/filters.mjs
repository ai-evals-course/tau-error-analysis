import { element, get, plural, readFlag, settingKeys } from '../shared/preferences.mjs';

// The filters above the list of traces. Each checkbox is named after the trace field it needs.
export function createFilters(onChange) {
  const root = get('trace-filters');
  const queueRow = get('queue-filter-row');
  const failed = root.querySelector('[name="failed"]');
  failed.parentElement.hidden = !readFlag(settingKeys.benchmarkFailed);
  const allBoxes = [...root.querySelectorAll('[type="checkbox"]')].filter(box => !box.parentElement.hidden);
  const activeBoxes = () => allBoxes.filter(box => !box.closest('[hidden]'));
  const turns = get('turns-filter');
  const [from, to] = turns.querySelectorAll('[type="range"]');
  const [count, reset] = get('filter-count').children;
  let dataset;
  get('trace-status').before(root);

  const checked = (trace, except) => activeBoxes().every(box => box === except || !box.checked || trace[box.name]);
  const inRange = value => value >= from.valueAsNumber && value <= to.valueAsNumber;
  const matches = trace => root.hidden || (checked(trace) && inRange(trace.turns));

  function clear() {
    from.value = from.min;
    to.value = to.max;
  }

  function drawSlider(place) {
    const slider = get('turns-slider');
    slider.style.setProperty('--from', place(from.value) * 100 + '%');
    slider.style.setProperty('--to', place(to.value) * 100 + '%');
    // When both handles are at the far right, only the left one can move.
    from.style.zIndex = place(from.value) > 0.5 ? 1 : 0;
    [from, to].forEach((input, index) => {
      get('turns-labels').children[index].textContent = input.value + ' turns';
      input.setAttribute('aria-valuetext', input.value + ' turns');
    });
  }

  function drawChart(list, min, max, place) {
    const at = (className, position, text) => {
      const node = element('span', className, text);
      node.style.setProperty('--at', position);
      return node;
    };
    const totals = Array(max - min + 1).fill(0);
    for (const trace of list) totals[trace.turns - min] += 1;
    const peak = Math.max(...totals, 1);
    const step = [1, 2, 5, 10].find(step => peak / step < 4);
    const lines = Array.from({ length: Math.floor(peak / step) }, (_, index) => at('turns-line', (index + 1) * step / peak, (index + 1) * step));
    const bars = totals.map((total, index) => {
      const bar = at('turns-bar', place(min + index));
      bar.style.setProperty('--width', 100 / (max - min) + '%');
      bar.style.setProperty('--height', total / peak);
      bar.toggleAttribute('data-in', inRange(min + index));
      bar.title = min + index + ' turns: ' + plural(total, 'conversation');
      return bar;
    });
    get('turns-bars').replaceChildren(...lines, ...bars);
    const gap = max - min > 20 ? 10 : 5;
    get('turns-ticks').replaceChildren(...totals.map((_, index) => min + index).filter(value => value % gap === 0)
      .map(value => at('', place(value), value)));
  }

  // Your own recordings have none of the fields, so they have no filters.
  function show(list) {
    root.hidden = !list.some(trace => trace.turns);
    if (root.hidden) return;
    const values = list.map(trace => trace.turns);
    const [min, max] = [Math.min(...values), Math.max(...values)];
    if (dataset !== list[0].dataset) {
      dataset = list[0].dataset;
      for (const input of [from, to]) Object.assign(input, { min, max });
      clear();
    }
    queueRow.hidden = !list.some(trace => trace.suggestedCount);
    if (queueRow.hidden) queueRow.querySelector('input').checked = false;
    get('open-queue').href = '/analysis/queue?' + new URLSearchParams({ dataset });
    const boxes = activeBoxes();
    const place = value => (value - min) / (max - min);
    for (const box of boxes) {
      const hits = list.filter(trace => inRange(trace.turns) && checked(trace, box) && trace[box.name]).length;
      const host = box.closest('#queue-filter-row') ?? box.parentElement;
      host.querySelector('.filter-hits').textContent = hits;
      box.parentElement.toggleAttribute('data-empty', !hits && !box.checked);
    }
    drawSlider(place);
    drawChart(list.filter(trace => checked(trace)), min, max, place);
    const active = boxes.some(box => box.checked) || from.value !== from.min || to.value !== to.max;
    const shown = list.filter(matches).length;
    reset.hidden = !active;
    count.textContent = active ? `${shown} of ${list.length}` : plural(list.length, 'conversation');
  }

  root.addEventListener('input', ({ target }) => {
    if (target === from) from.value = Math.min(from.value, to.value);
    if (target === to) to.value = Math.max(from.value, to.value);
    onChange();
  });
  reset.addEventListener('click', () => {
    for (const box of allBoxes) box.checked = false;
    clear();
    onChange();
  });

  // The chart shows while the slider has focus, so let go when the pointer is done with it.
  const close = () => { if (turns.contains(document.activeElement)) document.activeElement.blur(); };
  turns.addEventListener('pointerleave', ({ buttons }) => { if (!buttons) close(); });
  document.addEventListener('pointerup', ({ clientX, clientY }) => {
    if (!turns.contains(document.elementFromPoint(clientX, clientY))) close();
  });
  turns.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    close();
  });

  return { matches, show };
}

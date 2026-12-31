import { traceJson } from './redact.mjs';
import { createEventTimeline, formatTime } from './trace.mjs';

export function renderJson(pre, value, prefix = '', scope) {
  const code = document.createElement('code');

  function token(type, text, state) {
    const span = document.createElement('span');
    span.className = `json-${type}`;
    if (state) span.classList.add(`json-${state}`);
    span.textContent = text;
    return span;
  }
  function write(target, value, path, depth) {
    if (value === null || typeof value !== 'object') {
      const parts = typeof value === 'string' && scope?.splitString?.(path, value);
      if (parts) {
        target.append(token('string', '"'));
        for (const { text, state } of parts) {
          if (text) target.append(token('string', JSON.stringify(text).slice(1, -1), state));
        }
        target.append(token('string', '"'));
      } else {
        const type = typeof value === 'string' ? 'string' : typeof value === 'number' ? 'number' : 'literal';
        target.append(token(type, JSON.stringify(value), scope?.fieldState?.(path)));
      }
      return;
    }
    const array = Array.isArray(value);
    const [open, close] = array ? ['[', ']'] : ['{', '}'];
    const entries = Object.entries(value);
    target.append(open);
    for (const [index, [key, child]] of entries.entries()) {
      const childPath = path ? `${path}.${key}` : key;
      target.append(index ? ',\n' : '\n', '  '.repeat(depth + 1));
      if (!array) {
        const heading = token('key', JSON.stringify(key), scope?.fieldState?.(childPath));
        target.append(heading, ': ');
        scope?.onKey?.(childPath, heading, child);
      }
      write(target, child, childPath, depth + 1);
    }
    if (entries.length) target.append('\n', '  '.repeat(depth));
    target.append(close);
  }

  write(code, JSON.parse(JSON.stringify(value)), '', 0);
  pre.classList.add('json-code');
  pre.replaceChildren(prefix, code);
}

const textEvents = new Map([
  ['session.input_transcript.delta', 'Transcript in'],
  ['session.output_transcript.delta', 'Transcript out'],
  ['response.output_text.delta', 'Backend text'],
]);

const lifecycleEvents = new Map([
  ['session.started', 'Session started'],
  ['session.instructions.append', 'Instructions sent'],
  ['session.instructions.appended', 'Instructions applied'],
  ['session.delegation.created', 'Delegation requested'],
  ['session.usage.updated', 'Usage updated'],
  ['session.close', 'Session close requested'],
  ['session.closed', 'Session closed'],
  ['response.created', 'Backend response created'],
  ['response.in_progress', 'Backend response in progress'],
  ['response.completed', 'Backend response completed'],
  ['response.web_search_call.in_progress', 'Web search started'],
  ['response.web_search_call.searching', 'Searching the web'],
  ['response.web_search_call.completed', 'Web search completed'],
]);

function describe(payload) {
  const message = payload.type === 'response.event' && typeof payload.event?.type === 'string' ? payload.event : payload;
  const item = message.item;
  const type = typeof message.type === 'string' && message.type ? message.type : 'Unknown';
  const itemType = typeof item?.type === 'string' ? item.type : '';
  let kind = '';
  if (/_call_output$|_approval_response$|^tool_search_output$/.test(itemType)) kind = 'Tool result';
  else if (/_call$|_approval_request$/.test(itemType) || /_call_(arguments|input)\.done$/.test(type)) kind = 'Tool call';
  const textLabel = textEvents.get(type);
  const value = textLabel && typeof message.delta === 'string' ? message.delta.replace(/\s+/g, ' ').trim() : '';
  const status = type === 'backend.sideband'
    ? ({ connected: 'Sideband connected', disconnected: 'Sideband disconnected', unavailable: 'Sideband unavailable' }[payload.state] ?? 'Sideband status')
    : lifecycleEvents.get(type);
  const tool = kind && (item?.name || message.name || payload.tool || (itemType === 'web_search_call' ? 'Web search' : itemType));
  const name = textLabel || status || (tool ? `${kind} · ${tool}` : kind || type);
  return { type, name, value };
}

export function createTrafficLog(root) {
  const list = root.querySelector('#traffic-events');
  const scroll = root.querySelector('#traffic-scroll');
  const columns = scroll.querySelector('.event-columns');
  const empty = root.querySelector('#traffic-empty');
  const count = root.querySelector('#event-count');
  const filter = root.querySelector('#event-type-filter');
  const types = new Map();
  const entries = [];
  let visibleEntries = entries;
  let eventTime = createEventTimeline();
  let cursor;
  let playbackMs;
  let playbackTurn;

  function eventIndex(items, ms, afterEqual = false) {
    let low = 0;
    let high = items.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const time = items[mid].time;
      if (time < ms || (afterEqual && time === ms)) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  function closestEvent(ms, track) {
    if (!Number.isFinite(ms) || !visibleEntries.length) return;
    const i = eventIndex(visibleEntries, ms);
    const before = visibleEntries[i - 1];
    const after = visibleEntries[i];
    const time = (!after || (before && ms - before.time <= after.time - ms)) ? before.time : after.time;
    const first = eventIndex(visibleEntries, time);
    if (track) {
      // Prefer the selected speaker when multiple events share a timestamp.
      for (let j = first; visibleEntries[j]?.time === time; j++) {
        if (visibleEntries[j].track === track) return visibleEntries[j];
      }
    }
    return visibleEntries[first];
  }

  function reveal() {
    if (!cursor || !scroll.clientHeight) return;
    const box = cursor.summary.getBoundingClientRect();
    const viewport = scroll.getBoundingClientRect();
    const top = viewport.top + columns.offsetHeight;
    if (box.top < top) scroll.scrollTop += box.top - top - 4;
    else if (box.bottom > viewport.bottom) scroll.scrollTop += box.bottom - viewport.bottom + 4;
  }

  function sync(ms, turn, follow, seeked = false) {
    playbackMs = ms;
    playbackTurn = turn;
    const next = closestEvent(ms, turn?.track);
    if (next === cursor && !seeked) return;
    cursor?.summary.removeAttribute('aria-current');
    next?.summary.setAttribute('aria-current', 'true');
    cursor = next;
    if (follow || seeked) reveal();
  }

  function update() {
    const total = list.childElementCount;
    count.textContent = filter.value ? `${types.get(filter.value)} of ${total} events`
      : `${total} event${total === 1 ? '' : 's'}`;
    filter.hidden = !total;
    scroll.hidden = !total;
    empty.hidden = Boolean(total);
  }

  function registerType(type) {
    if (!types.has(type)) {
      const before = [...filter.options].slice(1).find(option => option.value.localeCompare(type) > 0);
      filter.add(new Option(type, type), before ?? null);
    }
    types.set(type, (types.get(type) ?? 0) + 1);
  }

  filter.addEventListener('change', () => {
    for (const item of list.children) item.hidden = Boolean(filter.value && item.dataset.eventType !== filter.value);
    visibleEntries = filter.value ? entries.filter(({ item }) => !item.hidden) : entries;
    scroll.scrollTop = 0;
    update();
    sync(playbackMs, playbackTurn, true, true);
  });

  return {
    sync,
    reveal,
    add(payload, elapsed, direction, followLatest = false) {
      const atBottom = followLatest && scroll.clientHeight &&
        scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 12;
      const message = JSON.parse(traceJson(payload));
      const { type, name, value } = describe(message);
      registerType(type);
      const { track, startMs: time } = eventTime(message, elapsed);
      const item = document.createElement('li');
      item.dataset.eventType = type;
      item.hidden = Boolean(filter.value && type !== filter.value);
      const disclosure = document.createElement('details');
      const summary = document.createElement('summary');
      const meta = document.createElement('span');
      meta.className = 'event-meta';
      meta.title = direction === 'backend' ? 'App server backend' : direction === 'sent' ? 'Browser to OpenAI' : 'OpenAI to browser';
      if (time !== elapsed) meta.title += ` · received at ${formatTime(elapsed)}`;
      const timestamp = document.createElement('span');
      timestamp.className = 'event-timestamp';
      timestamp.textContent = formatTime(time);
      const arrow = document.createElement('span');
      arrow.className = 'event-direction';
      arrow.textContent = direction === 'backend' ? '↔' : direction === 'sent' ? '→' : '←';
      meta.append(timestamp, arrow);
      const label = document.createElement('span');
      label.className = 'event-type';
      label.title = type;
      if (name === type) {
        const parts = type.split(/(?<=[._])/);
        label.append(parts[0]);
        for (const part of parts.slice(1)) label.append(document.createElement('wbr'), part);
      } else {
        label.textContent = name;
      }
      const detail = document.createElement('span');
      detail.className = 'event-delta';
      detail.textContent = value;
      summary.append(meta, label, detail);
      disclosure.append(summary);
      disclosure.addEventListener('toggle', () => {
        if (!disclosure.open || disclosure.querySelector('pre')) return;
        const contents = document.createElement('pre');
        contents.tabIndex = 0;
        renderJson(contents, message);
        disclosure.append(contents);
      });
      item.append(disclosure);
      if (Number.isFinite(time)) {
        const index = eventIndex(entries, time, true);
        const entry = { time, track, item, summary };
        list.insertBefore(item, entries[index]?.item ?? null);
        entries.splice(index, 0, entry);
        if (visibleEntries !== entries && !item.hidden) {
          visibleEntries.splice(eventIndex(visibleEntries, time, true), 0, entry);
        }
      } else {
        list.append(item);
      }
      update();
      if (atBottom && !item.hidden) scroll.scrollTop = scroll.scrollHeight;
    },
    reset() {
      list.replaceChildren();
      entries.length = 0;
      visibleEntries = entries;
      types.clear();
      filter.length = 1;
      filter.value = '';
      eventTime = createEventTimeline();
      cursor = undefined;
      playbackMs = playbackTurn = undefined;
      update();
    },
  };
}

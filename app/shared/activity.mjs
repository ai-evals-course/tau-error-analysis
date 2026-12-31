import { formatTime } from './trace.mjs';
import { traceJson } from './redact.mjs';
import { formatValue, renderToolData } from './text.mjs';
import { renderJson } from './traffic.mjs';
import { parseMarkdown, renderMarkdown } from './markdown.mjs';

const toolTypes = new Map([
  ['function_call', 'Local tool'],
  ['custom_tool_call', 'Custom tool'],
  ['web_search_call', 'Web search'],
  ['file_search_call', 'File search'],
  ['code_interpreter_call', 'Code interpreter'],
  ['mcp_call', 'MCP tool'],
]);
const toolOutputs = new Set(['function_call_output', 'custom_tool_call_output']);
const responseStates = new Map([
  ['response.created', 'In progress'],
  ['response.in_progress', 'In progress'],
  ['response.completed', 'Completed'],
  ['response.incomplete', 'Incomplete'],
  ['response.failed', 'Failed'],
  ['response.cancelled', 'Canceled'],
]);
const failedStates = new Set(['Incomplete', 'Failed', 'Canceled']);
const minCaptionWidth = 72;
// Tools are often called a second apart, so their dots are packed closer than delegations.
const targetSize = event => event.kind === 'tool' ? 12 : 24;

function formatDuration(ms) {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function responseEvent(payload) {
  return payload.type === 'response.event' ? payload.event : payload;
}

function parseToolValue(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function classify(payload) {
  const event = responseEvent(payload);
  const type = event?.type;
  const item = event?.item;
  if (type === 'session.delegation.created') return { action: 'start', kind: 'delegation', name: 'Delegation' };
  if (payload.type === 'response.event' && responseStates.has(type)) {
    const state = responseStates.get(type);
    const issue = failedStates.has(state);
    return { action: 'response', state, ...(issue && { kind: 'issue', name: `Backend response · ${state}` }) };
  }
  if (['response.output_item.added', 'response.output_item.done'].includes(type) && toolTypes.has(item?.type)) {
    const local = ['function_call', 'custom_tool_call'].includes(item.type);
    const added = type.endsWith('.added');
    const state = added ? 'In progress'
      : ({ failed: 'Failed', incomplete: 'Incomplete', cancelled: 'Canceled' }[item.status] ?? (local ? 'Awaiting result' : 'Completed'));
    // Without an identifier there is no way to pair the added and done events safely.
    if (added && !item.id && !item.call_id) return;
    const phase = added ? (local ? 'Requested' : 'Started') : state === 'Awaiting result' ? 'Arguments ready' : state;
    return { action: 'tool', kind: 'tool', name: item.name || toolTypes.get(item.type), state, phase, local, item };
  }
  if (type?.startsWith('response.web_search_call.')) {
    const phase = ({ in_progress: 'Started', searching: 'Searching', completed: 'Completed', failed: 'Failed' })[type.split('.').at(-1)];
    if (phase && event.item_id) {
      const state = ['Started', 'Searching'].includes(phase) ? 'In progress' : phase;
      return { action: 'tool', kind: 'tool', name: 'Web search', state, phase, item: { id: event.item_id, type: 'web_search_call' } };
    }
  }
  if (type === 'response.item.create' && toolOutputs.has(item?.type)) {
    const failed = Boolean(parseToolValue(item.output)?.error);
    return { action: 'output', kind: failed ? 'issue' : 'result', name: 'Tool result', state: failed ? 'Error sent' : 'Result sent', item };
  }
  if (type === 'response.output_text.done' && event.text) {
    return { kind: 'result', name: 'Backend reply', text: event.text, key: event.item_id && `reply:${event.item_id}:${event.content_index ?? 0}` };
  }
  if (type === 'backend.web_search.results') {
    return payload.error
      ? { kind: 'issue', name: 'Search results unavailable', text: payload.error }
      : { kind: 'result', name: 'Search results captured', key: payload.response_id && `search:${payload.response_id}` };
  }
  if (type === 'session.commentary.append' && payload.delegation_id) {
    return { kind: 'result', name: 'Client update sent', text: payload.content };
  }
  if (type === 'error' || type === 'backend.error' || (type === 'backend.sideband' && payload.message)) {
    return { kind: 'issue', name: type === 'error' ? 'Session error' : 'Backend error', text: payload.message ?? payload.error?.message };
  }
}

const toolStateOrder = new Map([
  ['In progress', 0], ['Awaiting result', 1], ['Completed', 2],
  ['Failed', 2], ['Incomplete', 2], ['Canceled', 2], ['Result sent', 3], ['Error sent', 3],
]);

export function createActivityLog() {
  const groups = new Map();
  const tools = new Map();
  const outputs = new Map();
  const seen = new Set();
  let order = 0;

  function add(payload, time) {
    if (!Number.isFinite(time) || time < 0) return;
    const activity = classify(payload);
    if (!activity || (payload.event_id && seen.has(payload.event_id))) return;
    if (payload.event_id) seen.add(payload.event_id);
    const delegationId = payload.delegation?.id ?? payload.delegation_id;
    const callKey = activity.item?.call_id && `call:${activity.item.call_id}`;
    const itemKey = activity.item?.id && `item:${activity.item.id}`;
    const toolEntry = tools.get(callKey) ?? tools.get(itemKey);
    if (activity.action === 'output' && callKey && outputs.has(callKey)) return;
    const group = groups.get(delegationId) ?? toolEntry?.group ?? { entries: [], keys: new Set(), time };
    if (delegationId) groups.set(delegationId, group);
    if (activity.key && group.keys.has(activity.key)) return;
    if (activity.key) group.keys.add(activity.key);
    const entry = {
      time, order: ++order, payload, kind: activity.kind, name: activity.name, state: activity.state, text: activity.text, group,
    };

    switch (activity.action) {
      case 'start': {
        if (!group.start) {
          group.start = entry;
        } else if (time < group.start.time) {
          group.start.time = time;
          group.start.payload = payload;
        }
        break;
      }
      case 'response': {
        if (time >= (group.response?.time ?? -1)) group.response = entry;
        if (entry.kind) group.entries.push(entry);
        break;
      }
      case 'tool': {
        const observed = toolEntry ?? entry;
        if (!toolEntry) {
          observed.phases = new Map();
          group.entries.push(observed);
        }
        if (callKey) tools.set(callKey, observed);
        if (itemKey) tools.set(itemKey, observed);
        observed.time = Math.min(observed.time, time);
        observed.phases.set(activity.phase, Math.min(observed.phases.get(activity.phase) ?? time, time));
        if (entry.state === 'In progress') observed.startedAt = Math.min(observed.startedAt ?? time, time);
        else if (entry.state !== 'Awaiting result') observed.finishedAt = Math.min(observed.finishedAt ?? time, time);
        if (activity.local) observed.local = true;
        if ((toolStateOrder.get(entry.state) ?? 0) >= (toolStateOrder.get(observed.state) ?? 0)) {
          observed.state = entry.state;
        }
        const currentEvent = responseEvent(payload);
        const previousEvent = responseEvent(observed.payload);
        if (currentEvent?.item) {
          // Keep the full item when sparse progress and completion events also arrive.
          if (!previousEvent?.item || previousEvent.type !== 'response.output_item.done') {
            observed.payload = payload;
            observed.name = entry.name;
          }
        } else if (!previousEvent?.item) {
          observed.payload = payload;
        }
        const output = outputs.get(callKey);
        if (output) observed.state = output.state;
        break;
      }
      case 'output': {
        if (callKey) outputs.set(callKey, entry);
        if (toolEntry) {
          toolEntry.state = entry.state;
          entry.name = `Tool result · ${toolEntry.name}`;
        } else if (payload.tool) {
          entry.name = `Tool result · ${payload.tool}`;
        }
        group.entries.push(entry);
        break;
      }
      default:
        group.entries.push(entry);
    }
    if (group.start || group.entries.length) {
      group.time = group.start?.time ?? Math.min(...group.entries.map(item => item.time));
      return group;
    }
  }

  return {
    add,
    reset() {
      groups.clear();
      tools.clear();
      outputs.clear();
      seen.clear();
      order = 0;
    },
  };
}

export function activityState(group, finished) {
  const response = group.response;
  if (response && response.state !== 'In progress' && response.state !== 'Completed') return response.state;
  const localTools = group.entries.filter(entry => entry.local);
  const waiting = localTools.some(entry => ['In progress', 'Awaiting result'].includes(entry.state));
  const continuing = group.entries.some(entry => entry.payload.type === 'response.item.create' && (
    !response || entry.time > response.time || (entry.time === response.time && entry.order > response.order)
  ));
  if (response?.state === 'Completed' && !waiting && !continuing) return 'Completed';
  if (group.entries.some(entry => entry.payload.type === 'session.commentary.append')) return 'Update sent';
  if (finished) {
    if (group.entries.some(entry => responseEvent(entry.payload)?.type === 'response.output_text.done')) return 'Reply recorded';
    return continuing ? 'No reply recorded' : 'No result recorded';
  }
  if (waiting) return 'Waiting for tool';
  return response || group.entries.length ? 'In progress' : 'Requested';
}

function toolResultParts(payload) {
  const event = responseEvent(payload);
  if (event?.type === 'response.item.create' && toolOutputs.has(event.item?.type) && event.item.call_id) {
    return [{ key: `call:${event.item.call_id}`, output: parseToolValue(event.item.output) }];
  }
  if (payload.type !== 'backend.web_search.results' || !Array.isArray(payload.results)) return [];
  return payload.results.map(result => {
    const { id, query, queries, sources, results } = result ?? {};
    const input = query || queries?.length ? { ...(query && { query }), ...(queries?.length && { queries }) } : undefined;
    return {
      key: id && `item:${id}`,
      input,
      output: sources != null || results != null ? { sources, results } : undefined,
    };
  });
}

function toolOutcome(output) {
  for (const [field, singular, plural] of [['matches', 'match', 'matches'], ['sources', 'source', 'sources'], ['results', 'result', 'results']]) {
    const items = output?.[field];
    if (Array.isArray(items)) return `${items.length} ${items.length === 1 ? singular : plural}`;
  }
}

// The transcript pairs tool calls and results by ID. The raw log retains both events.
export function toolRows(entries, finished = false) {
  const tools = new Map();
  const byKey = new Map();
  const paired = new Map();
  for (const entry of entries) {
    if (entry.kind !== 'tool') continue;
    const { item, item_id } = responseEvent(entry.payload);
    const id = item?.id ?? item_id;
    const key = item?.call_id ? `call:${item.call_id}` : id && `item:${id}`;
    if (key) byKey.set(key, entry);
    const name = entry.name === 'search_catalog' ? 'Search catalog' : entry.name;
    tools.set(entry, {
      name,
      input: parseToolValue(item?.arguments) ?? item?.input ?? item?.action,
      output: item?.output ?? item?.results,
    });
  }
  for (const entry of entries) {
    const parts = toolResultParts(entry.payload);
    const owners = parts.map(part => byKey.get(part.key));
    for (const [index, owner] of owners.entries()) {
      if (!owner) continue;
      const tool = tools.get(owner);
      const { input, output } = parts[index];
      if (input) tool.input = { ...tool.input, ...input };
      tool.output = output ?? tool.output;
      tool.result = entry;
    }
    if (owners.length && owners.every(Boolean)) paired.set(entry, owners);
  }
  for (const [entry, tool] of tools) {
    tool.preview = toolPreview(tool.input);
    const endMs = (entry.local ? tool.result?.time : undefined) ?? entry.finishedAt;
    const elapsed = endMs - entry.startedAt;
    if (Number.isFinite(elapsed) && elapsed >= 0) tool.duration = elapsed;
    tool.error = Boolean(tool.output?.error) || failedStates.has(entry.state) || entry.state === 'Error sent';
    const pending = !tool.result && !tool.error && ['In progress', 'Awaiting result'].includes(entry.state);
    tool.outcome = failedStates.has(entry.state) ? entry.state
      : tool.error ? 'Failed' : toolOutcome(tool.output) ?? (finished && pending ? 'End not recorded' : entry.state);
    tool.phases = [...entry.phases];
    if (tool.result) tool.phases.push([entry.local ? tool.result.state : 'Results captured', tool.result.time]);
    tool.phases.sort((a, b) => a[1] - b[1]);
  }
  return { tools, paired };
}

function toolPreview(input) {
  if (input == null) return '';
  const { query, queries, category, max_price: maxPrice } = input;
  const hasText = value => typeof value === 'string' && value.trim();
  const search = hasText(query) ? query : Array.isArray(queries) ? queries.find(hasText) : undefined;
  const preview = search ?? (hasText(category) ? `${category}${Number.isFinite(maxPrice) ? ` up to $${maxPrice}` : ''}` : input);
  if (typeof preview === 'object' && !Object.keys(preview).length) return '';
  return previewText(preview);
}

function previewText(value) {
  const json = traceJson(value);
  return (typeof value === 'string' ? JSON.parse(json) : json).replace(/\s+/g, ' ').trim();
}

export function activityTimeline(group, finished, { tools } = toolRows(group.entries, finished)) {
  const points = [...tools].map(([entry, tool]) => ({
    entry, name: tool.name, kind: 'tool', error: tool.error,
    state: tool.error ? tool.outcome : undefined, startMs: entry.startedAt ?? entry.time,
  }));
  if (!group.start) return { points };
  const startMs = group.start.time;
  const state = activityState(group, finished);
  const error = failedStates.has(state);
  const terminal = state === 'Completed' || error;
  const endMs = terminal && group.response?.time >= startMs ? group.response.time : undefined;
  // Search results can be fetched after the delegation has finished.
  const observedEndMs = endMs ?? Math.max(startMs, group.response?.time ?? startMs, ...group.entries
    .filter(entry => entry.payload.type !== 'backend.web_search.results')
    .flatMap(entry => [entry.time, ...(entry.phases?.values() ?? [])]));
  return { delegation: {
    entry: group.start, name: 'Delegation', kind: 'delegation', error, startMs, endMs, observedEndMs,
    state: finished && endMs === undefined && state !== 'Update sent' ? 'End not recorded' : state,
    pending: !finished && endMs === undefined && state !== 'Update sent',
  }, points };
}

export function layoutActivitySpans(entries, span, width, liveAt) {
  if (!(span > 0 && width > 0)) return [];
  const rows = [];
  const slots = [];
  const pixel = time => Math.min(width, Math.max(0, time / span * width));
  for (const event of [...entries].sort((a, b) => a.startMs - b.startMs)) {
    const endMs = event.endMs ?? Math.max(event.observedEndMs ?? event.startMs, (event.pending ? liveAt : undefined) ?? event.startMs);
    const start = pixel(event.startMs);
    const length = Math.max(0, pixel(endMs) - start);
    // The click target is wider than a short line. The colored line stays at the recorded endpoints.
    const size = Math.min(width, Math.max(targetSize(event), length));
    const left = Math.max(0, Math.min(width - size, start - (size - length) / 2));
    const slot = { event, start, length, left, right: left + size, size };
    const middle = last => (last.start + last.length + start) / 2;
    // Dots never share space. Delegations share a row unless their times overlap or a target would get too small.
    const available = rows.map(lane => lane.at(-1)).findIndex(last => last.right <= left || (event.kind !== 'tool' &&
      last.start + last.length <= start && Math.min(middle(last) - last.left, slot.right - middle(last)) >= 4));
    slot.row = available === -1 ? rows.length : available;
    const lane = rows[slot.row] ??= [];
    const previous = lane.at(-1);
    if (previous?.right > left) {
      // Two close targets meet halfway between their lines.
      previous.right = slot.left = middle(previous);
      for (const item of [previous, slot]) item.size = item.right - item.left;
    }
    lane.push(slot);
    slots.push(slot);
  }
  // A tool shows its name on hover, so only the others need room for one.
  for (const lane of rows) {
    for (const [index, slot] of lane.entries()) {
      if (slot.event.kind === 'tool') continue;
      const previous = lane[index - 1];
      const next = lane[index + 1];
      const before = (previous ? (slot.left - previous.right) / 2 : slot.left) - 5;
      const after = (next ? (next.left - slot.right) / 2 : width - slot.right) - 5;
      slot.captionSide = after < minCaptionWidth && before >= minCaptionWidth ? 'before' : 'after';
      slot.captionWidth = Math.max(0, Math.min(180, slot.captionSide === 'before' ? before : after));
    }
  }
  return slots;
}

export function layoutActivityTimeline(timelines, span, width, liveAt) {
  const nested = new Map(timelines.filter(item => item.delegation).map(item => [item.delegation, item.points]));
  // Give overlapping delegations separate rows, with their tool points below each one.
  const bands = [];
  for (const slot of layoutActivitySpans(nested.keys(), span, width, liveAt)) {
    (bands[slot.row] ??= []).push(slot);
  }
  let top = 0;
  const slots = [];
  function append(items) {
    const placed = items.map(item => ({ ...item, top: top + item.row * targetSize(item.event), height: targetSize(item.event) }));
    slots.push(...placed);
    top = Math.max(top, ...placed.map(slot => slot.top + slot.height));
  }
  for (const band of bands) {
    append(band.map(item => ({ ...item, row: 0 })));
    append(layoutActivitySpans(band.flatMap(item => nested.get(item.event)), span, width));
  }
  append(layoutActivitySpans(timelines.filter(item => !item.delegation).flatMap(item => item.points), span, width));
  return slots;
}

export function createActivityView(root, { place, select }) {
  const log = createActivityLog();
  const plot = root.querySelector('.activity-plot');
  const scroll = root.querySelector('.activity-scroll');
  const spans = root.querySelector('.activity-spans');
  const groups = new Map();
  const pending = new Set();
  const cards = new Map();
  const buttons = new Map();
  let selected;
  let summaries = {};
  let finished = false;
  let span = 0;
  let edge = 0;
  let width = 0;
  let liveAt;

  function cardFor(entry) {
    return cards.get(entry) ?? groups.get(entry?.group);
  }

  function choose({ entry, startMs }) {
    cardFor(selected)?.row.removeAttribute('data-timeline-selection');
    selected = entry;
    const group = groups.get(entry.group);
    const card = cardFor(entry);
    group.details.open = true;
    card.details.open = true;
    card.row.setAttribute('data-timeline-selection', '');
    renderBody(card);
    select(startMs, card.row);
    placeSpans();
  }

  // Puts a tool's name beside its dot, on whichever side keeps it inside the lane.
  function placeName({ button, caption }) {
    const { offsetLeft: left, offsetWidth: size } = button;
    const name = caption.offsetWidth;
    const after = left + size + 3;
    const before = left - name - 3;
    const x = after + name <= width ? after : before >= 0 ? before : Math.max(0, width - name);
    caption.style.left = `${x - left}px`;
  }

  function placeSpans() {
    if (root.hidden) return;
    const timelines = [...groups.values()].map(card => card.timeline);
    const slots = layoutActivityTimeline(timelines, span, width, liveAt);
    spans.style.height = `${Math.max(24, ...slots.map(slot => slot.top + slot.height))}px`;
    spans.style.width = `${width}px`;
    scroll.tabIndex = scroll.scrollHeight > scroll.clientHeight ? 0 : -1;
    const retained = new Set();
    for (const [index, slot] of slots.entries()) {
      const { event } = slot;
      let mark = buttons.get(event.entry);
      if (!mark) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'activity-span';
        const caption = document.createElement('span');
        caption.className = 'activity-caption';
        caption.setAttribute('aria-hidden', 'true');
        button.append(caption);
        mark = { button, caption };
        button.addEventListener('click', () => choose(mark.event));
        if (event.kind === 'tool') {
          for (const type of ['pointerenter', 'focus']) button.addEventListener(type, () => placeName(mark));
        }
        buttons.set(event.entry, mark);
      }
      retained.add(event.entry);
      mark.event = event;
      const { button, caption } = mark;
      button.dataset.kind = event.kind;
      button.toggleAttribute('data-error', event.error);
      button.toggleAttribute('data-point', !slot.length);
      button.toggleAttribute('data-open-ended', event.kind === 'delegation' && event.endMs === undefined);
      button.style.left = `${slot.left}px`;
      button.style.width = `${slot.size}px`;
      button.style.top = `${slot.top}px`;
      button.style.height = `${slot.height}px`;
      button.style.setProperty('--line-start', `${slot.start - slot.left}px`);
      button.style.setProperty('--line-width', `${slot.length}px`);
      const duration = event.endMs !== undefined ? formatDuration(event.endMs - event.startMs) : '';
      const tool = event.kind === 'tool';
      caption.hidden = !tool && slot.captionWidth < minCaptionWidth;
      if (tool) {
        const text = [event.name, event.state].filter(Boolean).join(' · ');
        if (caption.textContent !== text) caption.textContent = text;
      } else if (!caption.hidden) {
        caption.dataset.side = slot.captionSide;
        caption.style.maxWidth = `${slot.captionWidth}px`;
        const text = duration && slot.captionWidth >= 112 ? `${event.name} · ${duration}` : event.name;
        if (caption.textContent !== text) caption.textContent = text;
      }
      const start = formatTime(event.startMs);
      const time = event.endMs === undefined ? `at ${start}` : `from ${start} to ${formatTime(event.endMs)}`;
      const label = [`${event.name} ${time}`, duration, event.state].filter(Boolean).join(' · ');
      button.setAttribute('aria-label', label);
      // The browser's own tooltip would repeat a tool's name.
      if (!tool) button.title = label;
      button.setAttribute('aria-pressed', String(event.entry === selected));
      if (spans.children[index] !== button) spans.insertBefore(button, spans.children[index] ?? null);
    }
    for (const [entry, { button }] of buttons) {
      if (retained.has(entry)) continue;
      button.remove();
      buttons.delete(entry);
    }
  }

  function makeCard() {
    const row = document.createElement('li');
    row.className = 'backend-turn';
    row.innerHTML = `<details><summary>
      <span class="backend-summary-label">
        <span><span class="backend-title"></span> <span class="activity-state"></span></span>
        <span class="activity-preview" hidden></span>
      </span>
      <time class="transcript-time"></time>
      <span class="tool-summary" hidden></span>
    </summary><div class="activity-payload"></div></details>`;
    const details = row.firstElementChild;
    const body = row.querySelector('.activity-payload');
    const card = { row, details, body, title: row.querySelector('.backend-title'), state: row.querySelector('.activity-state'),
      preview: row.querySelector('.activity-preview'), summary: row.querySelector('.tool-summary'), time: row.querySelector('time') };
    details.addEventListener('toggle', () => renderBody(card));
    return card;
  }

  function payloadBlock(value, readable = false) {
    const pre = document.createElement('pre');
    pre.tabIndex = 0;
    const redacted = JSON.parse(traceJson(value));
    if (readable) {
      pre.className = 'tool-data';
      pre.append(renderToolData(formatValue(redacted)));
    } else {
      renderJson(pre, redacted);
    }
    return pre;
  }

  function renderBody(card) {
    const { entry, tool } = card;
    if (!card.details.open || !entry) return;
    const phases = tool && JSON.stringify(tool.phases);
    if (card.rendered === entry.payload && card.renderedResult === tool?.result?.payload && card.renderedPhases === phases) return;
    card.rendered = entry.payload;
    card.renderedResult = tool?.result?.payload;
    card.renderedPhases = phases;
    if (tool) {
      const heading = document.createElement('h4');
      heading.textContent = 'Lifecycle';
      const lifecycle = document.createElement('ol');
      lifecycle.className = 'tool-lifecycle';
      for (const [phase, elapsed] of tool.phases) {
        const item = document.createElement('li');
        const time = document.createElement('time');
        time.textContent = formatTime(elapsed);
        time.dateTime = `PT${elapsed / 1000}S`;
        item.append(phase, time);
        lifecycle.append(item);
      }
      card.body.replaceChildren(heading, lifecycle);
      for (const [label, value] of [['Input', tool.input], ['Output', tool.output]]) {
        if (value === undefined) continue;
        const heading = document.createElement('h4');
        heading.textContent = label;
        card.body.append(heading, payloadBlock(value, true));
      }
    } else if (entry.text) {
      const text = JSON.parse(traceJson(entry.text));
      if (entry.kind === 'issue') {
        const paragraph = document.createElement('p');
        paragraph.textContent = text;
        card.body.replaceChildren(paragraph);
      } else {
        const parsed = parseMarkdown(text);
        // A table cannot sit inside a paragraph.
        const body = document.createElement(parsed.blocks.some(block => block.type === 'table') ? 'div' : 'p');
        body.className = 'backend-text';
        body.append(renderMarkdown(parsed));
        card.body.replaceChildren(body);
      }
    } else {
      card.body.replaceChildren(payloadBlock(entry.payload));
    }
  }

  function renderCard(card, name, state, time, entry, tool) {
    card.entry = entry;
    card.tool = tool;
    card.row.toggleAttribute('data-tool', Boolean(tool));
    card.state.toggleAttribute('data-error', Boolean(tool?.error));
    card.title.textContent = tool?.name ?? name;
    card.state.textContent = tool?.outcome ?? state ?? '';
    const preview = tool?.preview ?? (typeof entry?.text === 'string' ? previewText(entry.text) : '');
    card.preview.hidden = !preview;
    card.preview.textContent = preview;
    card.preview.title = tool?.preview ?? '';
    const duration = tool?.duration;
    card.time.textContent = duration === undefined ? formatTime(time) : formatDuration(duration);
    card.time.title = duration === undefined ? '' : `Started at ${formatTime(time)}`;
    card.time.dateTime = `PT${(duration ?? time) / 1000}S`;
    renderBody(card);
  }

  function renderGroup(group) {
    let card = groups.get(group);
    if (!card) {
      card = makeCard();
      groups.set(group, card);
    }
    if (Number(card.row.dataset.start) !== group.time) place(card.row, group.time);
    const rows = toolRows(group.entries, finished);
    const { tools, paired } = rows;
    card.timeline = activityTimeline(group, finished, rows);
    const grouped = group.start || group.entries.length > 1 || group.response;
    const marker = grouped ? group.start : group.entries[0];
    card.row.toggleAttribute('data-timeline-selection', Boolean(marker && marker === selected));
    if (!grouped) {
      const entry = group.entries[0];
      cards.set(entry, card);
      renderCard(card, entry.name, entry.state, entry.time, entry, tools.get(entry));
      return;
    }
    const name = group.start ? `Delegation · ${tools.size} ${tools.size === 1 ? 'tool' : 'tools'}` : 'Backend activity';
    card.row.toggleAttribute('data-has-tools', tools.size > 0);
    const delegationId = group.start?.payload?.delegation?.id ?? group.start?.payload?.delegation_id;
    const note = delegationId && summaries[delegationId] || '';
    card.summary.textContent = note;
    card.summary.hidden = !note;
    if (card.entry) {
      card.body.replaceChildren();
      card.rendered = undefined;
    }
    const state = activityState(group, finished);
    renderCard(card, name, state === 'Completed' ? '' : state, group.time);
    if (!card.children) {
      card.children = document.createElement('ol');
      card.children.className = 'activity-children';
      card.details.append(card.children);
    }
    const visible = group.entries.filter(entry => !paired.has(entry)).sort((a, b) => a.time - b.time);
    for (const [index, entry] of visible.entries()) {
      let child = cards.get(entry);
      if (!child || child === card) {
        child = makeCard();
        cards.set(entry, child);
      }
      renderCard(child, entry.name, entry.state, entry.time, entry, tools.get(entry));
      child.row.toggleAttribute('data-timeline-selection', entry === selected);
      if (card.children.children[index] !== child.row) card.children.insertBefore(child.row, card.children.children[index] ?? null);
    }
    for (const [result, [owner]] of paired) {
      const previous = cards.get(result);
      if (!previous) continue;
      const target = cards.get(owner);
      if (previous.details.open) target.details.open = true;
      if (previous !== card) {
        if (previous.row.contains(document.activeElement)) target.details.firstElementChild.focus({ preventScroll: true });
        previous.row.remove();
      }
      cards.delete(result);
    }
  }

  new ResizeObserver(([size]) => {
    width = size.contentRect.width;
    placeSpans();
  }).observe(plot);

  return {
    add(payload, time, { defer = false } = {}) {
      const group = log.add(payload, time);
      // Hide a delegation until it calls a tool. Many only ask the backend what to say.
      if (!group || (group.start && !group.entries.some(entry => entry.kind === 'tool'))) return edge;
      edge = Math.max(edge, time);
      if (defer) { pending.add(group); return edge; }
      renderGroup(group);
      if (group.start || groups.get(group).timeline.points.length) root.hidden = false;
      placeSpans();
      return edge;
    },
    clock(nextSpan, nextLiveAt) {
      if (span === nextSpan && liveAt === nextLiveAt) return;
      span = nextSpan;
      liveAt = nextLiveAt;
      placeSpans();
    },
    finish() {
      finished = true;
      for (const group of new Set([...groups.keys(), ...pending])) {
        renderGroup(group);
        if (group.start || groups.get(group).timeline.points.length) root.hidden = false;
      }
      pending.clear();
      placeSpans();
    },
    reset(nextSummaries = {}) {
      log.reset();
      summaries = nextSummaries ?? {};
      groups.clear();
      pending.clear();
      cards.clear();
      buttons.clear();
      spans.replaceChildren();
      scroll.scrollTop = 0;
      selected = liveAt = undefined;
      edge = span = 0;
      finished = false;
      root.hidden = true;
    },
  };
}

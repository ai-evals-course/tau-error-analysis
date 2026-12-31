import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { activityState, activityTimeline, createActivityLog, layoutActivitySpans, layoutActivityTimeline, toolRows } from './activity.mjs';
import { datasetFolder } from './dataset.mjs';

const delegation = (id, target = 'responses') => ({
  type: 'session.delegation.created', delegation: { id, target },
});
const response = (id, type, fields = {}) => ({
  type: 'response.event', delegation_id: id, event: { type, ...fields },
});
const output = (id, callId, result = { matches: [] }) => ({
  type: 'response.item.create', delegation_id: id, tool: 'search_catalog',
  item: { type: 'function_call_output', call_id: callId, output: JSON.stringify(result) },
});

test('recorded delegation timestamps and hosted tool milestones share one group', () => {
  const log = createActivityLog();
  const group = log.add({ ...delegation('d1'), offset_ms: 1100 }, 1400);
  assert.equal(group.start.time, 1400);
  assert.equal(activityState(group, false), 'Requested');
  assert.equal(log.add(response('d1', 'response.created'), 1404), group);
  assert.equal(activityState(group, false), 'In progress');

  log.add(response('d1', 'response.web_search_call.in_progress', { item_id: 'search1' }), 1600);
  log.add(response('d1', 'response.output_item.added', {
    item: { id: 'search1', type: 'web_search_call', status: 'in_progress' },
  }), 1599);
  log.add(response('d1', 'response.web_search_call.searching', { item_id: 'search1' }), 1700);
  log.add(response('d1', 'response.web_search_call.completed', { item_id: 'search1' }), 2000);
  const fullTool = response('d1', 'response.output_item.done', {
    item: { id: 'search1', type: 'web_search_call', status: 'completed', action: { query: 'fixture' } },
  });
  log.add(fullTool, 2001);
  log.add(response('d1', 'response.web_search_call.searching', { item_id: 'search1' }), 2002);
  assert.equal(group.entries.length, 1);
  assert.equal(group.entries[0].time, 1599);
  assert.equal(group.entries[0].state, 'Completed');
  assert.equal(group.entries[0].payload, fullTool);
  const tool = toolRows(group.entries).tools.get(group.entries[0]);
  assert.deepEqual(tool.phases, [['Started', 1599], ['Searching', 1700], ['Completed', 2000]]);

  log.add(response('d1', 'response.output_text.done', { item_id: 'message', text: 'Found it.' }), 2200);
  log.add(response('d1', 'response.completed'), 2300);
  log.add({ type: 'backend.web_search.results', delegation_id: 'd1', response_id: 'r1', results: [] }, 2400);
  assert.deepEqual(group.entries.map(entry => entry.name), ['Web search', 'Backend reply', 'Search results captured']);
  assert.deepEqual(group.entries.map(entry => entry.time), [1599, 2200, 2400]);
  assert.equal(activityState(group, true), 'Completed');
});

test('local tool results can arrive before the browser receives the tool call', () => {
  const log = createActivityLog();
  const group = log.add(delegation('d1'), 1000);
  log.add(response('d1', 'response.created'), 1050);
  const result = output('d1', 'call1');
  log.add(result, 1600);
  log.add(response('d1', 'response.output_item.added', {
    item: { type: 'function_call', id: 'item', call_id: 'call1', name: 'search_catalog' },
  }), 1200);
  const input = { category: 'jacket', max_price: 54 };
  log.add(response('d1', 'response.output_item.done', {
    item: { type: 'function_call', id: 'item', call_id: 'call1', name: 'search_catalog', arguments: JSON.stringify(input) },
  }), 1500);
  log.add(response('d1', 'response.completed'), 1550);
  assert.equal(group.entries.length, 2);
  const call = group.entries.find(entry => entry.kind === 'tool');
  assert.equal(call.state, 'Result sent');
  const rows = toolRows(group.entries);
  assert.deepEqual(rows.paired.get(group.entries[0]), [call]);
  assert.deepEqual(rows.tools.get(call), {
    name: 'Search catalog', input, preview: 'jacket up to $54', output: { matches: [] }, result: group.entries[0],
    duration: 400, error: false, outcome: '0 matches',
    phases: [['Requested', 1200], ['Arguments ready', 1500], ['Result sent', 1600]],
  });
  assert.equal(log.add(result, 1601), undefined);
  assert.equal(activityState(group, false), 'In progress');
  const partial = activityTimeline(group, false);
  assert.equal(partial.delegation.endMs, undefined);
  assert.equal(partial.delegation.observedEndMs, 1600);
  assert.equal(partial.delegation.pending, true);
  assert.deepEqual(partial.points.map(e => [e.startMs, e.endMs]), [[1200, undefined]]);
  log.add(response('d1', 'response.created'), 1700);
  log.add(response('d1', 'response.output_text.done', { text: 'No matches.' }), 1800);
  log.add(response('d1', 'response.completed'), 1850);
  assert.equal(activityState(group, true), 'Completed');
  assert.equal(activityTimeline(group, true).delegation.endMs, 1850);
});

test('a tool-only response stays open until the app returns a result and the backend finishes', () => {
  const log = createActivityLog();
  const group = log.add(delegation('d1'), 1000);
  log.add(response('d1', 'response.output_item.done', {
    item: { type: 'function_call', call_id: 'call1', name: 'search_catalog' },
  }), 1200);
  log.add(response('d1', 'response.completed'), 1300);
  assert.equal(activityState(group, false), 'Waiting for tool');
  assert.equal(activityState(group, true), 'No result recorded');
  log.add(output('d1', 'call1', { error: 'Fixture error' }), 1400);
  assert.equal(group.entries[0].state, 'Error sent');
  assert.equal(group.entries[1].kind, 'issue');
  const tool = toolRows(group.entries).tools.get(group.entries[0]);
  assert.equal(tool.error, true);
  assert.equal(tool.outcome, 'Failed');
  assert.equal(tool.duration, undefined);
  assert.deepEqual(tool.phases, [['Arguments ready', 1200], ['Error sent', 1400]]);
  assert.equal(activityState(group, true), 'No reply recorded');
  log.add(response('d1', 'response.failed', { response: { error: { message: 'Fixture failure' } } }), 1550);
  log.add(response('d1', 'response.in_progress'), 1500);
  assert.equal(activityState(group, true), 'Failed');
  const complete = activityTimeline(group, true);
  assert.equal(complete.delegation.endMs, 1550);
  assert.equal(complete.delegation.error, true);
  assert.equal(complete.points[0].error, true);
});

test('an aggregated web search result gives each tool its own output and original duration', () => {
  const log = createActivityLog();
  const group = log.add(delegation('d1'), 100);
  for (const [index, id] of ['search-a', 'search-b'].entries()) {
    const start = 120 + index * 40;
    log.add(response('d1', 'response.web_search_call.searching', { item_id: id }), start);
    log.add(response('d1', 'response.output_item.done', {
      item: { id, type: 'web_search_call', action: { query: id } },
    }), start + 30);
  }
  log.add({ type: 'backend.web_search.results', delegation_id: 'd1', results: [
    { id: 'search-a', sources: [{ url: 'https://example.com/' }] },
    { id: 'search-b', sources: [] },
  ] }, 800);
  log.add(response('d1', 'response.output_text.done', { text: 'Done.' }), 200);
  log.add(response('d1', 'response.completed'), 210);
  const [first, second, result] = group.entries;
  const rows = toolRows(group.entries);
  assert.deepEqual(rows.paired.get(result), [first, second]);
  assert.equal(rows.tools.get(first).outcome, '1 source');
  assert.equal(rows.tools.get(second).outcome, '0 sources');
  assert.equal(rows.tools.get(first).duration, 30);
  assert.equal(rows.tools.get(second).duration, 30);
  assert.deepEqual(rows.tools.get(first).input, { query: 'search-a' });
  assert.deepEqual([rows.tools.get(first).preview, rows.tools.get(second).preview], ['search-a', 'search-b']);
  assert.deepEqual(rows.tools.get(first).phases, [['Searching', 120], ['Completed', 150], ['Results captured', 800]]);
  assert.deepEqual(rows.tools.get(second).phases, [['Searching', 160], ['Completed', 190], ['Results captured', 800]]);
  const { delegation: range, points } = activityTimeline(group, true);
  assert.deepEqual([range.name, range.startMs, range.endMs], ['Delegation', 100, 210]);
  assert.deepEqual(points.map(e => [e.name, e.preview, e.startMs, e.endMs]), [
    ['Web search', undefined, 120, undefined], ['Web search', undefined, 160, undefined],
  ]);
});

test('a partial result remains visible when one of its calls is absent in the capture', () => {
  const log = createActivityLog();
  const group = log.add(delegation('d1'), 100);
  log.add(response('d1', 'response.output_item.done', {
    item: { id: 'search-a', type: 'web_search_call', action: { type: 'search' } },
  }), 150);
  log.add({ type: 'backend.web_search.results', delegation_id: 'd1', results: [
    { id: 'search-a', queries: ['lookup\n term'], sources: [] },
    { id: 'search-missing', sources: [] },
  ] }, 800);
  const rows = toolRows(group.entries);
  assert.equal(rows.paired.size, 0);
  const tool = rows.tools.get(group.entries[0]);
  assert.equal(tool.outcome, '0 sources');
  assert.deepEqual(tool.input, { type: 'search', queries: ['lookup\n term'] });
  assert.equal(tool.preview, 'lookup term');
  assert.equal(tool.duration, undefined);
});

test('tool previews show structured arguments with credentials redacted', () => {
  const log = createActivityLog();
  const group = log.add(response('d1', 'response.output_item.done', {
    item: { type: 'function_call', call_id: 'call1', name: 'lookup', arguments: '{"id":22,"api_key":"test-credential"}' },
  }), 100);
  assert.equal(toolRows(group.entries).tools.get(group.entries[0]).preview, '{"id":22,"api_key":"[redacted]"}');
  assert.equal(activityTimeline(group, true).delegation, undefined);
});

test('overlapping delegations stay separate and duplicate messages do not create extra markers', () => {
  const log = createActivityLog();
  const a = log.add(delegation('a', 'client'), 100);
  const b = log.add(delegation('b'), 200);
  const reply = { ...response('b', 'response.output_text.done', { item_id: 'msg', text: 'Done.' }), event_id: 'reply-event' };
  assert.equal(log.add(reply, 220), b);
  assert.equal(log.add(reply, 225), undefined);
  assert.equal(log.add({ ...reply, event_id: 'retry' }, 226), undefined);
  assert.equal(a.entries.length, 0);
  assert.equal(b.entries.length, 1);
  assert.equal(activityState(a, true), 'No result recorded');
  log.add({ type: 'session.commentary.append', delegation_id: 'a', content: 'Lookup unavailable.' }, 300);
  assert.equal(activityState(a, true), 'Update sent');
  assert.deepEqual(activityTimeline(a, true).points, []);
  assert.deepEqual(activityTimeline(b, true).points, []);
});

test('partial captures and unrelated state do not invent a delegation or drop a known issue', () => {
  const log = createActivityLog();
  assert.equal(log.add({ type: 'session.started' }, 1), undefined);
  assert.equal(log.add({ type: 'backend.sideband', state: 'connected' }, 2), undefined);
  assert.equal(log.add(response('partial', 'response.output_text.delta', { delta: 'fixture' }), 3), undefined);
  assert.equal(log.add(response('partial', 'response.created'), 5), undefined);
  assert.equal(log.add(delegation('missing-time'), undefined), undefined);
  const group = log.add(response('partial', 'response.incomplete'), 9);
  assert.equal(group.start, undefined);
  assert.equal(group.time, 9);
  assert.equal(group.entries[0].kind, 'issue');
  assert.equal(activityState(group, true), 'Incomplete');
  const disconnection = log.add({ type: 'backend.sideband', state: 'disconnected', message: 'Backend disconnected.' }, 10);
  assert.equal(disconnection.entries[0].name, 'Backend error');
  assert.notEqual(disconnection, group);
});

test('span layout preserves exact endpoints and fits nonoverlapping click targets', () => {
  const entries = [[0, 5000], [1000, 1750], [1001, 1800], [1002, 1100], [4500, 5000], [5000, undefined]]
    .map(([startMs, endMs]) => ({ startMs, endMs }));
  assert.deepEqual(layoutActivitySpans(entries, 5000, 0), []);
  for (const width of [110, 250, 900, 2000]) {
    const slots = layoutActivitySpans(entries, 5000, width);
    assert.deepEqual(slots.map(slot => slot.event), entries);
    for (const { start, length, event, left, right, size } of slots) {
      assert.equal(start, event.startMs / 5000 * width);
      assert.equal(length, (event.endMs ?? event.startMs) / 5000 * width - start);
      assert.ok(left >= 0 && right <= width + .001 && size >= 4);
      assert.ok(left <= start && right >= start + length - .001, 'The line left its click target');
    }
    for (const row of new Set(slots.map(slot => slot.row))) {
      const lane = slots.filter(slot => slot.row === row);
      assert.ok(lane.every((slot, index) => index === 0 || lane[index - 1].right <= slot.left));
    }
  }
});

test('delegations share a row and meet halfway, unless their times overlap or a target gets too small', () => {
  // 1000 px for 5 seconds is 1 px for every 5 ms.
  const rows = (...times) => layoutActivitySpans(times.map(([startMs, endMs]) => ({ kind: 'delegation', startMs, endMs })), 5000, 1000)
    .map(slot => [slot.row, slot.left, slot.right]);
  assert.deepEqual(rows([1000, 1010], [1040, 1050]), [[0, 189, 205], [0, 205, 221]]);
  assert.deepEqual(rows([1000, 1050], [1040, 1090]).map(([row]) => row), [0, 1]);
  assert.deepEqual(rows([1000, 2000], [2000, 2000], [2000, 2000]).map(([row]) => row), [0, 0, 1]);
});

test('close tool dots sit side by side, and only delegations reserve room for a label', () => {
  const at = (kind, ...times) => times.map(startMs => ({ kind, startMs }));
  // 900 px for 5 seconds puts these 13.5 px apart.
  const times = Array.from({ length: 15 }, (_, index) => 2000 + index * 75);
  const tools = layoutActivitySpans(at('tool', ...times), 5000, 900);
  assert.ok(tools.every(slot => slot.row === 0 && slot.size === 12 && slot.captionWidth === undefined));
  const [first, last] = layoutActivitySpans(at('delegation', 2000, 4900), 5000, 900);
  assert.deepEqual([first.captionSide, first.captionWidth, last.captionSide], ['after', 180, 'before']);
});

test('a live delegation grows around fixed tool points and shows the observed extent if unfinished', () => {
  const log = createActivityLog();
  const group = log.add(delegation('d1'), 900);
  assert.equal(activityTimeline(group, true).delegation.observedEndMs, 900);
  log.add(response('d1', 'response.web_search_call.in_progress', { item_id: 'search-live' }), 1000);
  const now = liveAt => layoutActivityTimeline([activityTimeline(group, false)], 5000, 1000, liveAt);
  assert.equal(now(1300)[0].length, 80);
  const [live, point] = now(2000);
  assert.equal(live.length, 220);
  assert.deepEqual([point.top, point.start, point.length], [24, 200, 0]);
  const [saved, savedPoint] = layoutActivityTimeline([activityTimeline(group, true)], 5000, 1000);
  assert.equal(saved.length, 20);
  assert.equal(saved.event.endMs, undefined);
  assert.equal(saved.event.state, 'End not recorded');
  assert.equal(savedPoint.start, point.start);
});

test('overlapping delegation spans keep their own points below them', () => {
  const makeBand = (name, startMs, endMs, toolAt) => ({
    delegation: { name, startMs, endMs }, points: [{ name: `${name} tool`, kind: 'tool', startMs: toolAt }],
  });
  const bands = [makeBand('A', 1000, 3000, 2200), makeBand('B', 2000, 4000, 2300), makeBand('C', 4200, 4900, 4400)];
  assert.deepEqual(layoutActivityTimeline(bands, 5000, 1000).map(slot => [slot.event.name, slot.top]), [
    ['A', 0], ['C', 0], ['A tool', 24], ['C tool', 24], ['B', 36], ['B tool', 60],
  ]);
});

test('response and tool result order remains correct when capture timestamps share a millisecond', () => {
  const log = createActivityLog();
  const group = log.add(delegation('d1'), 1);
  log.add(response('d1', 'response.completed'), 10);
  log.add(output('d1', 'call1'), 10);
  assert.equal(activityState(group, true), 'No reply recorded');
  log.add(response('d1', 'response.created'), 10);
  log.add(response('d1', 'response.output_text.done', { text: 'Fixture reply.' }), 10);
  assert.equal(activityState(group, true), 'Reply recorded');
  log.add(response('d1', 'response.completed'), 10);
  assert.equal(activityState(group, true), 'Completed');
});

const voice = join(datasetFolder(), 'voice');
test('the Events lane shows everything in every real call', { skip: !existsSync(voice) }, () => {
  const rows = (...path) => readFileSync(join(voice, ...path), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  for (const { id, seconds } of rows('metadata.jsonl')) {
    const log = createActivityLog();
    const groups = new Set(rows(id, id + '-events.jsonl').filter(row => row.payload).map(row => log.add(row.payload, row.elapsedMs)));
    const timelines = [...groups].filter(Boolean).map(group => activityTimeline(group, true)).filter(({ points }) => points.length);
    for (const width of [216, 425, 585]) {
      const bottoms = layoutActivityTimeline(timelines, seconds * 1000, width).map(slot => slot.top + slot.height);
      assert(Math.max(...bottoms) <= 132, `Call ${id} needs scrolling at ${width}px`); // .activity-scroll is 140px with 8px of padding.
    }
  }
});

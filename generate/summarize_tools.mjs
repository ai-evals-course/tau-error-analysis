#!/usr/bin/env node
// Generate 1-2 sentence contextual summaries for every tool card in text and voice traces.
// Usage:
//   node generate/summarize_tools.mjs --kind text [--limit N] [--ids id1,id2] [--model MODEL]
//   node generate/summarize_tools.mjs --kind voice [--limit N] [--ids id1,id2] [--model MODEL]

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createActivityLog, toolRows } from '../app/shared/activity.mjs';
import { datasetFolder } from '../app/shared/dataset.mjs';
import { getKey } from '../app/shared/storage.mjs';
import { captureNames, parseCaptureRows } from '../app/shared/trace.mjs';
import { cleanMessages } from '../app/shared/traces.mjs';
import { ask, runPool } from './openai.mjs';

const { values } = parseArgs({
  options: {
    kind: { type: 'string', default: 'text' },
    limit: { type: 'string', default: '' },
    ids: { type: 'string', default: '' },
    model: { type: 'string', default: 'gpt-6.1-terra' },
    effort: { type: 'string', default: 'medium' },
    concurrency: { type: 'string', default: '12' },
  },
});

const outPath = new URL('../app/shared/tool-summaries.json', import.meta.url);

const instructions = `You are writing short tool-card summaries for an AI error-analysis viewer.
Each tool card is collapsed by default, and your summary is shown on the collapsed card so a reader immediately has the key facts from the tool outputs without opening raw data.

For each tool_group_key in the trace, write a contextual 1 to 2 sentence summary of what the tools looked up or changed:
- Surface the facts from the tool outputs that relate to what the customer asked for: whether the requested item or options are in stock or out of stock, available alternatives and prices, order status (pending, delivered, cancelled), cabin/baggage/insurance, flight status, or empty searches (0 flights).
- For actions (exchange, return, cancel, modify, update, book, transfer), state what was submitted, key amounts or payment methods, and whether it succeeded or returned an error.
- For tool errors, retries, missing accounts, or corrupted return values, report the exact returned facts neutrally.
- If something looks like a problem, include it as a plain fact. Examples are a lookup that used a different name or email than the customer gave, a wrong item ID, a result that contradicts the customer, or stock the agent did not check. Do not guess at causes, and do not praise or scold the agent.
- Never mention empty/null fields like "null status" or speculate about policy.
- For voice traces, summarize only what the tool calls returned or changed (do not repeat the agent's spoken reply).

Writing rules:
- 1 to 2 plain, complete sentences (target 120 to 220 characters, never more than 2 sentences).
- Active voice with a natural subject (the lookup, the agent, the order, the exchange). Avoid passive voice and avoid "The tool".
- Simple everyday words and plain verbs (is, are, has, found, returned, checked, updated, cancelled, submitted).
- Straight quotes only. No em dashes, en dashes, semicolons, reveal colons, bullets, or Markdown.
- Write number ranges with "to" (such as "$237 to $269").
- No filler or slop words (crucial, notably, successfully, seamlessly, ensuring, highlighting, proceeded to).

Return one row per tool_group_key in the trace, with the exact same key string.`;

const compactOutput = raw => {
  if (raw == null) return '';
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  return text.length > 16_000 ? text.slice(0, 16_000) + '… [truncated]' : text;
};

async function loadTextTraces() {
  const dir = datasetFolder();
  const traces = [];
  for (const [dataset, file] of [['retail-text', 'retail.json'], ['airline-text', 'airline.json']]) {
    const { simulations } = JSON.parse(await readFile(join(dir, 'text', file), 'utf8'));
    for (const sim of simulations) {
      const messages = cleanMessages(sim.messages);
      const timeline = [];
      const keys = [];
      for (let i = 0; i < messages.length;) {
        if (messages[i].toolCalls?.length) {
          const key = String(i);
          keys.push(key);
          const steps = [];
          while (i < messages.length && messages[i].toolCalls?.length) {
            const calls = messages[i].toolCalls;
            i += 1;
            const results = [];
            while (i < messages.length && messages[i].role === 'tool') {
              results.push({ error: Boolean(messages[i].error), output: compactOutput(messages[i].content) });
              i += 1;
            }
            steps.push({ calls, results });
          }
          timeline.push({ type: 'tool_group', tool_group_key: key, steps });
        } else {
          timeline.push({ type: 'message', role: messages[i].role, text: messages[i].content });
          i += 1;
        }
      }
      if (keys.length) traces.push({ id: sim.id, dataset, task: Number(sim.task_id), keys, timeline });
    }
  }
  return traces;
}

async function loadVoiceTraces() {
  const dir = datasetFolder();
  const rows = (await readFile(join(dir, 'voice/metadata.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const traces = [];
  for (const row of rows) {
    const { trace, events } = captureNames(row.id);
    const log = createActivityLog();
    const seen = new Set();
    const items = [];
    for (const file of [trace, events]) {
      const raw = await readFile(join(dir, 'voice', row.id, file), 'utf8').catch(() => '');
      for (const ev of parseCaptureRows(raw)) {
        if (ev.event === 'transcript.segment' && ev.text) {
          items.push({ time: ev.startMs ?? 0, item: { type: 'message', role: ev.track === 'Microphone' ? 'customer' : 'agent', text: ev.text } });
        } else if (ev.event === 'data_channel.received' || ev.event === 'data_channel.sent') {
          const group = log.add(ev.payload, ev.elapsedMs);
          if (group) seen.add(group);
        }
      }
    }
    const keys = [];
    for (const group of seen) {
      const { tools } = toolRows(group.entries, true);
      const key = tools.size && (group.start?.payload?.delegation?.id ?? group.start?.payload?.delegation_id);
      if (!key) continue;
      keys.push(key);
      const calls = [...tools.values()].map(t => ({ name: t.name, input: t.input, error: Boolean(t.error), output: compactOutput(t.output) }));
      const reply = group.entries.filter(e => e.text).map(e => e.text).join('\n');
      items.push({ time: group.time, item: { type: 'tool_group', tool_group_key: key, calls, backend_reply: reply || undefined } });
    }
    items.sort((a, b) => a.time - b.time);
    if (keys.length) traces.push({ id: row.id, dataset: 'retail-voice', task: row.task, keys, timeline: items.map(x => x.item) });
  }
  return traces;
}

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['rows'],
  properties: {
    rows: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'summary'],
        properties: { key: { type: 'string' }, summary: { type: 'string' } },
      },
    },
  },
};

const key = await getKey();
if (!key) throw new Error('Missing OPENAI_API_KEY in env or .local/.env.local.');

let store = {};
try { store = JSON.parse(await readFile(outPath, 'utf8')); } catch {}

let traces = values.kind === 'voice' ? await loadVoiceTraces() : await loadTextTraces();
if (values.ids) {
  const wanted = new Set(values.ids.split(',').map(s => s.trim()).filter(Boolean));
  traces = traces.filter(t => wanted.has(t.id));
}
if (values.limit) traces = traces.slice(0, Number(values.limit));

console.error(`Summarizing ${traces.length} ${values.kind} traces with ${values.model}...`);
let done = 0;
await runPool(traces, Number(values.concurrency), async trace => {
  const payload = { dataset: trace.dataset, task: trace.task, expected_keys: trace.keys, timeline: trace.timeline };
  let parsed;
  for (let tries = 0; tries < 2; tries++) {
    parsed = await ask({ key, model: values.model, effort: values.effort, instructions, input: JSON.stringify(payload), schema });
    const byKey = new Map(parsed.rows.map(r => [r.key, r.summary?.trim()]));
    if (trace.keys.every(k => byKey.get(k))) break;
    if (tries === 1) throw new Error(`Missing keys for ${trace.id}`);
  }
  store[trace.id] = Object.fromEntries(
    parsed.rows.filter(r => trace.keys.includes(r.key)).map(r => [r.key, r.summary.trim().replace(/\s+/g, ' ')]),
  );
  if (++done % 15 === 0 || done === traces.length) console.error(`  ${done}/${traces.length} complete`);
});

const sorted = Object.fromEntries(
  Object.keys(store).sort().map(id => [
    id,
    Object.fromEntries(Object.keys(store[id]).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map(k => [k, store[id][k]])),
  ]),
);
await writeFile(outPath, JSON.stringify(sorted, null, 2) + '\n');

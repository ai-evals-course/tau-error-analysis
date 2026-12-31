import { createHash, randomUUID } from 'node:crypto';
import { json, readJson } from '../shared/http.mjs';
import { getEnv, getKey, rejectedKey } from '../shared/storage.mjs';
import { datasets } from '../shared/trace.mjs';
import { findTrace, listDatasetTraces } from '../shared/traces.mjs';
import { defaultModel, requestJson } from './infer-codes.mjs';
import { defaultSuggestPrompt, proposeForTrace } from './propose.mjs';
import { listReviews, loadReview, queueAnnotationOperation, readStoredJson, writeStoredJson } from './store.mjs';

const fileFor = dataset => 'queue-' + dataset + '.json';
const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 16);
const plain = text => text.trim().replace(/\s+/g, ' ').toLowerCase();
// The same suggestion on the same trace keeps its ID across searches.
const itemId = (traceId, text) => hash(traceId + '\n' + plain(text));
// The same words on another conversation are a new note, so the key holds the note's ID too.
const noteKey = note => note.id + '\n' + plain(note.text);
const runs = new Map();

// scanned holds the notes and prompt each trace was last checked against. lastNotes and lastPrompt hold what the last complete search used.
const readQueue = async dataset => ({ items: [], dismissed: [], scanned: {}, lastNotes: [], lastPrompt: hash(defaultSuggestPrompt), ...await readStoredJson(fileFor(dataset), {}) });
const writeQueue = async (dataset, state) => writeStoredJson(fileFor(dataset), state, await getKey());

// Accepted suggestions are notes too, but only the student's own notes teach the model.
const ownNotes = (reviews, dataset) => reviews.filter(review => review.dataset === dataset)
  .flatMap(review => review.notes.filter(note => note.source !== 'suggested'));
// Suggest notes works once per new note: an edited note counts, a deleted or accepted one doesn't.
// After the prompt changes, no note has been searched with it yet.
const countNew = (notes, { lastNotes, lastPrompt }, prompt) => notes.filter(note => lastPrompt !== hash(prompt) || !lastNotes.includes(noteKey(note))).length;

const promptFile = 'prompts.json';
const maxPrompt = 8000;
const readPrompt = async () => (await readStoredJson(promptFile, {})).suggest ?? defaultSuggestPrompt;

// Drop suggestions on a trace that match a saved note or the suggestion the student just edited.
export function reconcileTraceProposals(dataset, traceId, notes, resolvedProposalId) {
  return queueAnnotationOperation(async () => {
    const [state, reviews] = await Promise.all([readQueue(dataset), listReviews()]);
    const done = new Set([resolvedProposalId, ...notes.map(note => itemId(traceId, note.text))]);
    // With none of the student's notes left, nothing supports the suggestions.
    const items = ownNotes(reviews, dataset).length ? state.items.filter(item => !done.has(item.id)) : [];
    if (items.length < state.items.length) await writeQueue(dataset, { ...state, items });
  });
}

// Check each unreviewed trace that hasn't been checked against the current notes. Returns a message when nothing starts.
async function startScan(dataset, ultrafast) {
  if (runs.get(dataset)?.active) return;
  const run = { active: true, scanned: 0, failed: 0, total: 0 };
  runs.set(dataset, run);
  let started = false;
  try {
    const [key, traces, reviews, state, prompt] = await Promise.all([getKey(), listDatasetTraces(dataset), listReviews(), readQueue(dataset), readPrompt()]);
    const userNotes = ownNotes(reviews, dataset);
    if (!key) return 'Add an OpenAI key first. See the README.';
    if (!countNew(userNotes, state, prompt)) return 'Write another note to search again.';
    const lastNotes = userNotes.map(noteKey).sort();
    const lastPrompt = hash(prompt);
    const notesKey = hash(lastNotes.join('\n') + '\n' + prompt);
    const byTrace = new Map(reviews.map(review => [review.traceId, review]));
    const todo = traces.filter(trace => !byTrace.get(trace.id)?.reviewed && state.scanned[trace.id] !== notesKey);
    if (!todo.length) return 'Every conversation is Reviewed or already checked against these notes.';
    run.total = todo.length;
    started = true;
    const model = (await getEnv('OPENAI_MODEL')) || defaultModel;
    const ask = request => requestJson({ key, model, ultrafast, ...request });
    void scan({ dataset, run, todo, userNotes, lastNotes, lastPrompt, prompt, notesKey, byTrace, dismissed: state.dismissed, ask }).catch(error => {
      // Results that couldn't be saved count as failed, so the page offers a retry.
      Object.assign(run, { failed: run.total, error: error.message });
      console.error('Suggest notes failed: ' + error.message);
    }).finally(() => { run.active = false; });
  } finally {
    if (!started) run.active = false;
  }
}

async function scan({ dataset, run, todo, userNotes, lastNotes, lastPrompt, prompt, notesKey, byTrace, dismissed, ask }) {
  const found = new Map();
  const dismissedByTrace = Map.groupBy(dismissed, item => item.traceId);
  const waiting = todo.values();
  await Promise.all(Array.from({ length: 12 }, async () => {
    for (const trace of waiting) {
      try {
        const items = await proposeForTrace({
          trace, userNotes, ask, prompt, existingOnTrace: byTrace.get(trace.id)?.notes, dismissed: dismissedByTrace.get(trace.id) ?? [],
        });
        found.set(trace.id, items.map(item => ({ id: itemId(trace.id, item.text), traceId: trace.id, ...item })));
      } catch (error) {
        // Every other call would fail the same way, so stop.
        if (error.message === rejectedKey) throw error;
        // A failed trace keeps its old suggestions and stays unchecked, so the next search tries it again.
        run.failed += 1;
        run.error ??= error.message;
      }
      run.scanned += 1;
    }
  }));
  await queueAnnotationOperation(async () => {
    const [state, reviews] = await Promise.all([readQueue(dataset), listReviews()]);
    const skip = new Set([
      ...reviews.flatMap(review => review.notes.map(note => itemId(review.traceId, note.text))),
      ...state.dismissed.map(item => item.id),
    ]);
    const items = [...state.items.filter(item => !found.has(item.traceId)), ...[...found.values()].flat()]
      .filter(item => !skip.has(item.id) && skip.add(item.id));
    const scanned = { ...state.scanned, ...Object.fromEntries([...found.keys()].map(id => [id, notesKey])) };
    // After a failure the button stays on, so the student can retry the traces that failed.
    await writeQueue(dataset, { ...state, items, scanned, ...(!run.failed && { lastNotes, lastPrompt }) });
  });
}

async function queueView(dataset) {
  const [state, traces, reviews, key, prompt] = await Promise.all([readQueue(dataset), listDatasetTraces(dataset), listReviews(), getKey(), readPrompt()]);
  const order = new Map(traces.map((trace, index) => [trace.id, index]));
  const notes = ownNotes(reviews, dataset);
  return {
    // Matching suggestions sit together, in trace order.
    items: state.items.filter(item => order.has(item.traceId))
      .map(item => ({ ...item, trace: traces[order.get(item.traceId)].title }))
      .sort((a, b) => plain(a.text).localeCompare(plain(b.text)) || order.get(a.traceId) - order.get(b.traceId)),
    run: runs.get(dataset),
    hasKey: Boolean(key),
    notes: notes.length,
    newNotes: countNew(notes, state, prompt),
  };
}

async function accept(items) {
  const key = await getKey();
  for (const [traceId, group] of Map.groupBy(items, item => item.traceId)) {
    const [trace, review] = await Promise.all([findTrace(traceId), loadReview(traceId)]);
    if (!trace) continue;
    const added = group.map(({ text, atMs, highlight }) => ({ id: randomUUID(), atMs, text, source: 'suggested', ...(highlight && { highlight }) }));
    await writeStoredJson(traceId + '.json', {
      ...review, dataset: trace.dataset, revision: review.revision + 1, notes: [...review.notes, ...added],
    }, key);
  }
}

async function applyQueueAction(dataset, { action, ids, ultrafast }) {
  if (action === 'scan') return { status: 200, message: await startScan(dataset, ultrafast !== false) };
  if (!['accept', 'dismiss', 'restore'].includes(action) || !Array.isArray(ids) || !ids.length) {
    return { status: 400, error: 'Choose one or more suggestions.' };
  }
  return queueAnnotationOperation(async () => {
    const state = await readQueue(dataset);
    const [from, to] = action === 'restore' ? ['dismissed', 'items'] : ['items', 'dismissed'];
    const targets = new Set(ids);
    const selected = state[from].filter(item => targets.has(item.id));
    // A search or another tab changed the list since this page loaded it.
    if (selected.length !== targets.size) return { status: 409, error: 'These suggestions changed. The list is up to date now.' };
    if (action === 'accept') await accept(selected);
    else state[to].push(...selected);
    state[from] = state[from].filter(item => !targets.has(item.id));
    await writeQueue(dataset, state);
    return { status: 200 };
  });
}

export async function serveQueue(request, response, dataset) {
  if (!datasets.some(({ id }) => id === dataset) || dataset === 'recordings') return json(response, 404, { error: 'Dataset not found.' });
  if (request.method === 'GET') return json(response, 200, await queueView(dataset));
  if (request.method !== 'POST') return json(response, 405, { error: 'Method not allowed.' });
  const { body, error, status } = await readJson(request, 256 * 1024);
  if (error) return json(response, status, { error });
  const { status: code, ...result } = await applyQueueAction(dataset, body ?? {});
  const view = await queueView(dataset);
  json(response, code, code === 409 ? { ...result, current: view } : { ...result, ...view });
}

export async function servePrompt(request, response) {
  const view = async () => {
    const prompt = await readPrompt();
    return { prompt, edited: prompt !== defaultSuggestPrompt };
  };
  if (request.method === 'GET') return json(response, 200, await view());
  if (request.method !== 'PUT') return json(response, 405, { error: 'Method not allowed.' });
  const { body, error, status } = await readJson(request, 64 * 1024);
  if (error) return json(response, status, { error });
  const text = typeof body?.prompt === 'string' ? body.prompt.trim() : body?.prompt;
  if (text !== null && (typeof text !== 'string' || !text || text.length > maxPrompt)) {
    return json(response, 400, { error: 'Write a prompt under ' + maxPrompt + ' characters, or reset it.' });
  }
  const key = await getKey();
  await queueAnnotationOperation(() => writeStoredJson(promptFile, { suggest: text === defaultSuggestPrompt ? null : text }, key));
  json(response, 200, await view());
}

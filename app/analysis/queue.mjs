import { createHash, randomUUID } from 'node:crypto';
import { json, readJson, startJsonLines } from '../shared/http.mjs';
import { getEnv, getKey, rejectedKey } from '../shared/storage.mjs';
import { datasets } from '../shared/trace.mjs';
import { findTrace, listDatasetTraces } from '../shared/traces.mjs';
import { codeModel, defaultModel, inferCodes, requestJson } from './infer-codes.mjs';
import { codeKey } from './instructions.mjs';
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
const grouping = new Set();
const groupingInstructions = 'Group the proposed notes by their shared issue so a reviewer can accept similar suggestions together. ' +
  'Use short, specific group names. Put paraphrases of the same problem together and keep different problems apart. ' +
  'Give every suggestion a named theme, including unique issues. Avoid labels such as Other and Ungrouped.';

// scanned holds the notes and prompt each trace was last checked against. lastNotes and lastPrompt hold what the last complete search used.
const readQueue = async dataset => ({ items: [], groups: [], dismissed: [], scanned: {}, lastNotes: [], lastPrompt: hash(defaultSuggestPrompt), ...await readStoredJson(fileFor(dataset), {}) });
const writeQueue = async (dataset, state, signal) => writeStoredJson(fileFor(dataset), state, await getKey(), signal);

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
    const previous = new Map(state.items.map(item => [item.id, item]));
    const refreshed = [...found.values()].flat().map(item => {
      const { group, noteId } = previous.get(item.id) ?? {};
      return { ...item, group, noteId };
    });
    const items = [...state.items.filter(item => !found.has(item.traceId)), ...refreshed]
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
    groups: state.groups,
    // Matching suggestions sit together, in trace order.
    items: state.items.filter(item => order.has(item.traceId))
      .map(({ noteId, ...item }) => ({ ...item, trace: traces[order.get(item.traceId)].title }))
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
    const saved = new Set(review.notes.map(note => note.id));
    const added = group.filter(item => !saved.has(item.noteId))
      .map(({ noteId: id, text, atMs, highlight }) => ({ id, atMs, text, source: 'suggested', ...(highlight && { highlight }) }));
    if (!added.length) continue;
    await writeStoredJson(traceId + '.json', {
      ...review, dataset: trace.dataset, revision: review.revision + 1, notes: [...review.notes, ...added],
    }, key);
  }
}

function saveGroups(dataset, snapshot, themes, signal) {
  return queueAnnotationOperation(async () => {
    signal.throwIfAborted();
    const state = await readQueue(dataset);
    if (state.items.length !== snapshot.size || state.items.some(item => snapshot.get(item.id) !== item.text)) return false;
    const existing = new Map(state.groups.map(group => [codeKey(group.name), group]));
    const groups = new Map();
    for (const item of state.items) {
      const name = themes.get(plain(item.text));
      const key = codeKey(name);
      if (!groups.has(key)) groups.set(key, existing.get(key) ?? { id: randomUUID(), name });
      item.group = groups.get(key).id;
    }
    state.groups = [...groups.values()];
    const kept = new Set(state.groups.map(group => group.id));
    for (const item of state.dismissed) {
      if (!kept.has(item.group)) delete item.group;
    }
    await writeQueue(dataset, state, signal);
    return true;
  });
}

async function groupQueue(response, dataset, ultrafast) {
  if (response.destroyed) return;
  if (grouping.has(dataset)) return json(response, 409, { error: 'This queue is already being grouped.' });
  grouping.add(dataset);
  const controller = new AbortController();
  const { signal } = controller;
  response.once('close', () => controller.abort());
  try {
    const [{ items }, key, model] = await Promise.all([readQueue(dataset), getKey(), getEnv('OPENAI_MODEL')]);
    if (signal.aborted) return;
    if (!items.length) return json(response, 400, { error: 'There are no suggestions to group.' });
    if (!key) return json(response, 503, { error: 'Add an OpenAI key to group suggestions.' });
    const snapshot = new Map(items.map(item => [item.id, item.text]));
    const unique = new Map(items.map(item => [plain(item.text), item.text]));
    const send = startJsonLines(response);
    try {
      send({ type: 'progress', message: 'Categorizing suggestions…' });
      const labels = await inferCodes([...unique.values()], [], groupingInstructions,
        codeModel(key, signal, model, ultrafast !== false), () => signal.throwIfAborted());
      const themes = new Map([...unique.keys()].map((text, index) => [text, labels[index]]));
      if (!await saveGroups(dataset, snapshot, themes, signal)) {
        send({ type: 'error', status: 409, message: 'The suggestions changed while grouping. Try again.' });
      } else {
        const data = await queueView(dataset);
        if (!signal.aborted) send({ type: 'result', data });
      }
    } catch (error) {
      if (!signal.aborted) send({ type: 'error', message: error.message });
    } finally {
      response.end();
    }
  } finally {
    grouping.delete(dataset);
  }
}

async function applyQueueAction(dataset, { action, ids, ultrafast, edits = {}, group }) {
  if (action === 'scan') return { status: 200, message: await startScan(dataset, ultrafast !== false) };
  if (!['accept', 'dismiss', 'restore'].includes(action) || !Array.isArray(ids) || !ids.length) {
    return { status: 400, error: 'Choose one or more suggestions.' };
  }
  const targets = new Set(ids);
  if (!edits || typeof edits !== 'object' || Array.isArray(edits) || Object.entries(edits).some(([id, text]) =>
    action !== 'accept' || !targets.has(id) || typeof text !== 'string' || !text.trim() || text.length > 2000)) {
    return { status: 400, error: 'Write 1 to 2000 characters for each edited suggestion.' };
  }
  return queueAnnotationOperation(async () => {
    const state = await readQueue(dataset);
    const [from, to] = action === 'restore' ? ['dismissed', 'items'] : ['items', 'dismissed'];
    const selected = state[from].filter(item => targets.has(item.id));
    // A search or another tab changed the list since this page loaded it.
    if (selected.length !== targets.size) return { status: 409, error: 'These suggestions changed. The list is up to date now.' };
    if (action === 'accept') {
      if (group !== undefined) {
        const members = state.items.filter(item => item.group === group);
        if (!state.groups.some(entry => entry.id === group) || members.length !== targets.size || members.some(item => !targets.has(item.id))) {
          return { status: 409, error: 'This group changed. Review the updated suggestions and try again.' };
        }
      }
      // Keep note IDs through a retry if some notes saved before the queue was updated.
      const unstaged = selected.filter(item => !item.noteId);
      for (const item of unstaged) item.noteId = randomUUID();
      if (unstaged.length) await writeQueue(dataset, state);
      await accept(selected.map(item => Object.hasOwn(edits, item.id) ? { ...item, text: edits[item.id].trim() } : item));
    } else {
      state[to].push(...selected);
    }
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
  if (body?.action === 'group-ai') return groupQueue(response, dataset, body.ultrafast);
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

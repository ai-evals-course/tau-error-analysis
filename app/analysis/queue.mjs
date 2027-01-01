import { createHash, randomUUID } from 'node:crypto';
import { json, readJson, startJsonLines } from '../shared/http.mjs';
import { getEnv, getKey, rejectedKey } from '../shared/storage.mjs';
import { captureId, datasets } from '../shared/trace.mjs';
import { findTrace, listDatasetTraces } from '../shared/traces.mjs';
import { codeModel, inferCodes } from './infer-codes.mjs';
import { codeKey, reviewGroupInstructions } from './instructions.mjs';
import { decideSimilarFailure, defaultMatchCutoff, defaultModel, requestJson } from './openai.mjs';
import { defaultSimilarPrompt, defaultSuggestPrompt, proposeForTrace } from './propose.mjs';
import { listReviews, loadReview, queueAnnotationOperation, readStoredJson, writeStoredJson } from './store.mjs';

const fileFor = dataset => 'queue-' + dataset + '.json';
const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 16);
const plain = text => text.trim().replace(/\s+/g, ' ').toLowerCase();
const itemId = (traceId, text) => hash(traceId + '\n' + plain(text));
// The same words on another conversation are a new note, so the key holds the note's ID too.
const noteKey = note => note.id + '\n' + plain(note.text);
const runs = new Map();
const runKey = (dataset, source) => dataset + '/' + (source ?? '');
const activeRun = dataset => runs.values().find(run => run.active && run.dataset === dataset);
const grouping = new Set();

// scanned holds the notes and prompt each trace was last checked against. lastNotes and lastPrompt hold what the last complete search used.
const readQueue = async dataset => ({ items: [], groups: [], dismissed: [], scanned: {}, lastNotes: [], lastPrompt: hash(defaultSuggestPrompt), ...await readStoredJson(fileFor(dataset), {}) });
const writeQueue = async (dataset, state, signal) => writeStoredJson(fileFor(dataset), state, await getKey(), signal);

const shortGroupName = name => name.trim().split(/\s+/).slice(0, 3).join(' ').slice(0, 64);
const noteHashes = notes => new Map(notes.map(({ id, text }) => [id, hash(text)]));

const hasSimilarSource = item => Object.keys(item.sources ?? {}).length > 0;
// Existing queue records have no broad flag and belong to Suggest notes.
const isPending = item => item.broad !== false || hasSimilarSource(item);

function removeSource(item, source) {
  if (!item.sources?.[source]) return item;
  const sources = { ...item.sources };
  delete sources[source];
  return { ...item, sources };
}

function scopeQueue(state, source) {
  if (!source) return state;
  const groups = new Map();
  const items = [];
  for (const item of state.items) {
    const group = item.sources?.[source];
    if (!group) continue;
    groups.set(group.id, { id: group.id, name: shortGroupName(group.name) });
    items.push({ ...item, group: group.id });
  }
  return { groups: [...groups.values()].sort((a, b) => a.name.localeCompare(b.name)), items };
}

const ownNotes = (reviews, dataset) => reviews.filter(review => review.dataset === dataset)
  .flatMap(review => review.notes.filter(note => note.source !== 'suggested'));
// Suggest notes works once per new note: an edited note counts, a deleted or accepted one doesn't.
// After the prompt changes, no note has been searched with it yet.
const countNew = (notes, { lastNotes, lastPrompt }, prompt) => notes.filter(note => lastPrompt !== hash(prompt) || !lastNotes.includes(noteKey(note))).length;

const promptFile = 'prompts.json';
const maxPrompt = 8000;
const defaultPrompts = { suggest: defaultSuggestPrompt, similar: defaultSimilarPrompt };
async function readPromptSettings(kind = 'suggest') {
  const stored = await readStoredJson(promptFile, {});
  const prompt = stored[kind] ?? defaultPrompts[kind];
  const cutoff = kind === 'similar' ? stored.similarCutoff ?? defaultMatchCutoff : undefined;
  const edited = prompt !== defaultPrompts[kind] || (cutoff !== undefined && cutoff !== defaultMatchCutoff);
  return { prompt, cutoff, edited };
}

export function reconcileTraceProposals(dataset, traceId, resolvedProposalId) {
  return queueAnnotationOperation(async () => {
    const [state, reviews] = await Promise.all([readQueue(dataset), listReviews()]);
    const notes = reviews.find(review => review.traceId === traceId)?.notes ?? [];
    const done = new Set([resolvedProposalId, ...notes.map(note => itemId(traceId, note.text))]);
    const hasNotes = ownNotes(reviews, dataset).length;
    const hashes = noteHashes(notes);
    const reconcileSource = item => {
      const group = item.sources?.[traceId];
      return group && hashes.get(group.id) !== group.matchKey ? removeSource(item, traceId) : item;
    };
    const items = state.items.map(reconcileSource).filter(item => !done.has(item.id) && isPending(item) && (hasNotes || hasSimilarSource(item)));
    const dismissed = state.dismissed.map(reconcileSource);
    if (items.length !== state.items.length || items.some((item, index) => item !== state.items[index]) ||
      dismissed.some((item, index) => item !== state.dismissed[index])) await writeQueue(dataset, { ...state, items, dismissed });
  });
}

async function startScan(dataset, ultrafast, source) {
  if (activeRun(dataset)) return { status: 409, error: 'A suggestion search is already running for this dataset.' };
  const id = runKey(dataset, source);
  const previous = runs.get(id);
  const run = { dataset, source, active: true, scanned: 0, failed: 0, total: 0 };
  runs.set(id, run);
  let started = false;
  try {
    const [key, traces, reviews, state, { prompt, cutoff }] = await Promise.all([
      getKey(), listDatasetTraces(dataset), listReviews(), readQueue(dataset), readPromptSettings(source ? 'similar' : 'suggest'),
    ]);
    const byTrace = new Map(reviews.map(review => [review.traceId, review]));
    const userNotes = source ? byTrace.get(source)?.notes ?? [] : ownNotes(reviews, dataset);
    if (source && !traces.some(trace => trace.id === source)) return { status: 404, error: 'Source trace not found in this dataset.' };
    if (source && !userNotes.length) return { status: 400, error: 'Save a note on this trace before finding similar failures.' };
    if (!key) return source ? { status: 503, error: 'Add an OpenAI key to find similar failures.' }
      : { status: 200, message: 'Add an OpenAI key first. See the README.' };
    if (!source && !countNew(userNotes, state, prompt)) return { status: 200, message: 'Write another note to search again.' };
    const lastNotes = userNotes.map(noteKey).sort();
    const lastPrompt = hash(prompt);
    const notesKey = hash(lastNotes.join('\n') + '\n' + prompt + (source ? '\n' + cutoff : ''));
    const retrying = previous?.failed && previous.notesKey === notesKey ? previous.unchecked : undefined;
    const todo = traces.filter(trace => trace.id !== source && !byTrace.get(trace.id)?.reviewed &&
      (source ? !retrying || retrying.has(trace.id) : state.scanned[trace.id] !== notesKey));
    if (!todo.length) return { status: 200, message: source ? 'There are no unreviewed conversations to check.'
      : 'Every conversation is Reviewed or already checked against these notes.' };
    run.total = todo.length;
    if (source) Object.assign(run, { notesKey, unchecked: new Set(todo.map(trace => trace.id)) });
    const model = (await getEnv('OPENAI_MODEL')) || defaultModel;
    const ask = request => requestJson({ key, model, ultrafast, ...request });
    const decide = source ? request => decideSimilarFailure({ key, cutoff, ...request }) : undefined;
    started = true;
    const nameGroups = source && codeModel(key, undefined, model, ultrafast);
    void scan({ dataset, run, todo, userNotes, lastNotes, lastPrompt, prompt, notesKey, byTrace, dismissed: state.dismissed, ask, decide, nameGroups }).catch(error => {
      Object.assign(run, { failed: run.total, error: error.message });
      console.error('Suggest notes failed: ' + error.message);
    }).finally(() => { run.active = false; });
    return { status: 200 };
  } finally {
    if (!started) {
      if (previous) runs.set(id, previous);
      else runs.delete(id);
    }
  }
}

async function collectProposals({ run, todo, userNotes, prompt, byTrace, dismissed, ask, decide }) {
  const found = new Map();
  const dismissedByTrace = Map.groupBy(dismissed, item => item.traceId);
  const waiting = todo.values();
  await Promise.all(Array.from({ length: 12 }, async () => {
    for (const trace of waiting) {
      try {
        const items = await proposeForTrace({
          trace, userNotes, ask, decide, prompt, existingOnTrace: byTrace.get(trace.id)?.notes, dismissed: dismissedByTrace.get(trace.id) ?? [],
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
  return found;
}

async function scan({ dataset, lastNotes, lastPrompt, notesKey, nameGroups, ...options }) {
  const { run, userNotes } = options;
  const { source } = run;
  const found = await collectProposals(options);
  const matchedNotes = new Set(found.values().flatMap(items => items.map(item => item.sourceNote)));
  const anchors = source ? userNotes.filter(note => matchedNotes.has(note.id)) : [];
  const names = anchors.length ? await inferCodes(anchors.map(note => note.text), [], reviewGroupInstructions, nameGroups).catch(() => []) : [];
  const groups = new Map(anchors.map(({ id, text }, index) => [id, { id, name: shortGroupName(names[index] || text), matchKey: hash(text) }]));
  await queueAnnotationOperation(async () => {
    const [state, reviews] = await Promise.all([readQueue(dataset), listReviews()]);
    const skip = new Set([
      ...reviews.flatMap(review => review.notes.map(note => itemId(review.traceId, note.text))),
      ...state.dismissed.map(item => item.id),
    ]);
    const reviewed = new Set(reviews.filter(review => review.reviewed).map(review => review.traceId));
    const currentHashes = source && noteHashes(reviews.find(review => review.traceId === source)?.notes ?? []);
    const pending = new Map(state.items.map(item => [item.id, item]));
    for (const item of state.items) {
      if (found.has(item.traceId)) pending.set(item.id, source ? removeSource(item, source) : { ...item, broad: false });
    }
    const refreshed = new Set();
    for (const { sourceNote, ...item } of found.values().flatMap(items => items)) {
      if (skip.has(item.id) || reviewed.has(item.traceId) || refreshed.has(item.id)) continue;
      const seed = groups.get(sourceNote);
      if (source && (!seed || seed.matchKey !== currentHashes.get(sourceNote))) continue;
      const { group, noteId, sources, broad = pending.has(item.id) } = pending.get(item.id) ?? {};
      pending.set(item.id, { ...item, group, noteId,
        broad: source ? broad : true, sources: source ? { ...sources, [source]: seed } : sources,
      });
      refreshed.add(item.id);
    }
    const items = [...pending.values()].filter(item => !skip.has(item.id) && isPending(item));
    if (source) {
      await writeQueue(dataset, { ...state, items });
      for (const id of found.keys()) run.unchecked.delete(id);
      return;
    }
    const scanned = { ...state.scanned, ...Object.fromEntries([...found.keys()].map(id => [id, notesKey])) };
    // After a failure the button stays on, so the student can retry the traces that failed.
    await writeQueue(dataset, { ...state, items, scanned, ...(!run.failed && { lastNotes, lastPrompt }) });
  });
}

async function queueView(dataset, source) {
  // Read scan status first so a finished run is never paired with the previous queue.
  const currentRun = source ? runs.get(runKey(dataset, source)) : activeRun(dataset) ?? runs.get(runKey(dataset));
  const { active, scanned, failed, total, error } = currentRun ?? {};
  const [state, traces, reviews, key, { prompt }] = await Promise.all([readQueue(dataset), listDatasetTraces(dataset), listReviews(), getKey(), readPromptSettings()]);
  const order = new Map(traces.map((trace, index) => [trace.id, index]));
  const notes = ownNotes(reviews, dataset);
  const scoped = scopeQueue(state, source);
  return {
    groups: scoped.groups,
    ...(source && { source: traces[order.get(source)]?.title }),
    items: scoped.items.filter(item => order.has(item.traceId))
      .map(({ noteId, sources, broad, ...item }) => ({ ...item, trace: traces[order.get(item.traceId)].title }))
      .sort((a, b) => plain(a.text).localeCompare(plain(b.text)) || order.get(a.traceId) - order.get(b.traceId)),
    run: currentRun && { active, scanned, failed, total, error },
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
  if (activeRun(dataset)) return json(response, 409, { error: 'Wait for the search to finish before grouping suggestions.' });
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
      const labels = await inferCodes([...unique.values()], [], reviewGroupInstructions,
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

async function applyQueueAction(dataset, { action, ids, ultrafast, edits = {}, group }, source) {
  if (action === 'scan' || action === 'similar') return startScan(dataset, ultrafast !== false, source);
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
    if (selected.length !== targets.size || selected.some(item => source ? !item.sources?.[source] : !isPending(item))) {
      return { status: 409, error: 'These suggestions changed. The list is up to date now.' };
    }
    if (action === 'accept') {
      if (group !== undefined) {
        const scoped = scopeQueue(state, source);
        const members = scoped.items.filter(item => item.group === group);
        if (!scoped.groups.some(entry => entry.id === group) || members.length !== targets.size || members.some(item => !targets.has(item.id))) {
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
  const source = new URL(request.url, 'http://localhost').searchParams.get('similar') ?? undefined;
  if (source !== undefined && !captureId.test(source)) return json(response, 400, { error: 'Choose a source trace.' });
  if (request.method === 'GET') return json(response, 200, await queueView(dataset, source));
  if (request.method !== 'POST') return json(response, 405, { error: 'Method not allowed.' });
  const { body, error, status } = await readJson(request, 256 * 1024);
  if (error) return json(response, status, { error });
  const action = body?.action;
  if (action === 'similar' && !source) return json(response, 400, { error: 'Choose a source trace.' });
  if (source && ['scan', 'group-ai'].includes(action)) return json(response, 400, { error: 'Open All suggestions to use this action.' });
  if (action === 'group-ai') return groupQueue(response, dataset, body.ultrafast);
  const { status: code, ...result } = await applyQueueAction(dataset, body ?? {}, source);
  const view = await queueView(dataset, source);
  json(response, code, code === 409 ? { ...result, current: view } : { ...result, ...view });
}

export async function servePrompt(request, response, kind) {
  const fallback = defaultPrompts[kind];
  if (request.method === 'GET') return json(response, 200, await readPromptSettings(kind));
  if (request.method !== 'PUT') return json(response, 405, { error: 'Method not allowed.' });
  const { body, error, status } = await readJson(request, 64 * 1024);
  if (error) return json(response, status, { error });
  const text = typeof body?.prompt === 'string' ? body.prompt.trim() : body?.prompt;
  if (text !== null && (typeof text !== 'string' || !text || text.length > maxPrompt)) {
    return json(response, 400, { error: 'Write a prompt under ' + maxPrompt + ' characters, or reset it.' });
  }
  const cutoff = body?.cutoff;
  if (kind === 'similar' && cutoff !== undefined && (!Number.isInteger(cutoff) || cutoff < 0 || cutoff > 100)) {
    return json(response, 400, { error: 'Choose a match cutoff from 0% to 100%.' });
  }
  const key = await getKey();
  await queueAnnotationOperation(async () => {
    const stored = await readStoredJson(promptFile, {});
    if (kind === 'similar') stored.similarCutoff = cutoff ?? (text === null ? null : stored.similarCutoff);
    await writeStoredJson(promptFile, { ...stored, [kind]: text === fallback ? null : text }, key);
  });
  json(response, 200, await readPromptSettings(kind));
}

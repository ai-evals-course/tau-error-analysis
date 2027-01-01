import { createHash, randomUUID } from 'node:crypto';
import { json, readJson, startJsonLines } from '../shared/http.mjs';
import { traceJson } from '../shared/redact.mjs';
import { getEnv, getKey } from '../shared/storage.mjs';
import { captureId, datasets } from '../shared/trace.mjs';
import { listTraces } from '../shared/traces.mjs';
import { codeModel, consolidateNotes, inferCodes } from './infer-codes.mjs';
import { codeKey, codeName, defaultInstructions, updateInstructions } from './instructions.mjs';
import { listReviews, queueAnnotationOperation, readStoredJson, writeStoredJson } from './store.mjs';

const fileFor = dataset => 'codes-' + dataset + '.json';
const noteKey = note => note.traceId + '/' + note.id;
const running = new Set();
const maxInstructions = 8000;

export async function readAnalysis(dataset, preloaded) {
  const [state, reviews, traces] = await Promise.all([
    readStoredJson(fileFor(dataset), { revision: 0, instructions: null, codes: [], placements: {} }),
    preloaded?.reviews ?? listReviews(), preloaded?.traces ?? listTraces(),
  ]);
  const order = new Map(traces.map((trace, index) => [trace.id, { ...trace, index }]));
  const inDataset = reviews.filter(review => review.dataset === dataset)
    .map(review => ({ ...review, trace: order.get(review.traceId) }))
    .sort((a, b) => (a.trace?.index ?? Infinity) - (b.trace?.index ?? Infinity));
  return { state, reviews: inDataset };
}

const notesIn = reviews => reviews.flatMap(({ traceId, trace, notes }) =>
  notes.map(note => ({ ...note, traceId, trace: trace?.title ?? null })));
const noteStamp = ({ text, atMs, highlight }) => JSON.stringify([text, atMs, highlight]);
const duplicateStamp = (note, primary) => createHash('sha256').update(noteStamp(note)).update(noteStamp(primary)).digest('hex');

// An edited or deleted note makes its old duplicate link invalid.
function activeDuplicates(state, notes) {
  const byId = new Map(notes.map(note => [noteKey(note), note]));
  return new Map(Object.entries(state.duplicates ?? {}).filter(([id, { of, stamp }]) => {
    const note = byId.get(id);
    const primary = byId.get(of);
    return note && primary && duplicateStamp(note, primary) === stamp;
  }));
}

export function annotatedNotes({ state, reviews }) {
  const notes = notesIn(reviews);
  const duplicates = activeDuplicates(state, notes);
  const byPrimary = Map.groupBy(duplicates.values(), ({ of }) => of);
  return notes.map(note => {
    const id = noteKey(note);
    const duplicateOf = duplicates.get(id)?.of;
    const placement = state.placements[duplicateOf ?? id];
    const count = byPrimary.get(id)?.length;
    return { ...note, code: placement?.code ?? null, by: placement ? (duplicateOf ? 'ai' : placement.by) : null,
      ...(duplicateOf && { duplicateOf }), ...(count && { duplicateCount: count }) };
  });
}

function view({ state, reviews }, key) {
  return {
    revision: state.revision,
    instructions: state.instructions ?? defaultInstructions,
    edited: state.instructions !== null,
    codes: state.codes,
    notes: annotatedNotes({ state, reviews }),
    canUndo: Boolean(state.undo),
    hasKey: Boolean(key),
  };
}

const find = (codes, name) => codes.find(code => codeKey(code.name) === codeKey(name));

function applyInstructionRule(state, rule) {
  const current = state.instructions ?? defaultInstructions;
  const { text, added } = updateInstructions(current, rule);
  if (text !== current) state.instructions = text === defaultInstructions ? null : text;
  return added;
}

function change(state, input, notes, key) {
  const code = state.codes.find(code => code.id === input.code);
  const wrong = error => ({ status: 400, error });
  const readName = () => codeName(JSON.parse(traceJson(input.name ?? null, key)));
  const badName = 'Enter a name of 1 to 64 characters.';

  if (input.action === 'instructions') {
    if (input.text !== null && (typeof input.text !== 'string' || input.text.length > maxInstructions)) {
      return wrong('Keep the prompt under ' + maxInstructions + ' characters.');
    }
    const text = input.text?.trim();
    state.instructions = !text || text === defaultInstructions ? null : text;
    return {};
  }
  if (input.action === 'undo') {
    if (!state.undo) return wrong('There’s no run to undo.');
    Object.assign(state, state.undo);
    delete state.undo;
    return {};
  }

  // Everything below is a change made by hand, which ends the chance to undo the last run.
  delete state.undo;
  if (input.action === 'place') {
    const id = noteKey({ traceId: input.trace, id: input.note });
    if (!notes.has(id)) return { status: 404, error: 'This note is no longer there.' };
    let target = code;
    if (input.name !== undefined) {
      const name = readName();
      if (!name) return wrong(badName);
      target = find(state.codes, name);
      if (!target) {
        target = { id: randomUUID(), name, by: 'you' };
        state.codes.push(target);
        applyInstructionRule(state, { use: name });
      }
    } else if (input.code !== null && !code) {
      return wrong('Choose a category that exists.');
    }
    delete state.duplicates?.[id];
    if (target) state.placements[id] = { code: target.id, by: 'you' };
    else delete state.placements[id];
    return {};
  }
  if (input.action === 'create') {
    const name = readName();
    if (!name) return wrong(badName);
    if (find(state.codes, name)) return wrong('There’s already a category with that name.');
    state.codes.push({ id: randomUUID(), name, by: 'you' });
    applyInstructionRule(state, { use: name });
    return {};
  }
  if (!code) return wrong('Choose a category that exists.');
  if (input.action === 'rename') {
    const name = readName();
    if (!name) return wrong(badName);
    if (name === code.name) return {};
    if (![undefined, code].includes(find(state.codes, name))) return wrong('There’s already a category with that name. Merge them instead.');
    const added = applyInstructionRule(state, { use: name, replace: { from: code.name, to: name } });
    Object.assign(code, { name, by: 'you' });
    return { added };
  }
  const placed = Object.entries(state.placements).filter(([, placement]) => placement.code === code.id);
  if (input.action === 'merge') {
    const into = state.codes.find(other => other.id === input.into);
    if (!into || into === code) return wrong('Choose another category to merge into.');
    const name = input.name === undefined ? into.name : readName();
    if (!name) return wrong(badName);
    const existing = find(state.codes, name);
    if (existing && existing !== code && existing !== into) return wrong('There’s already a category with that name. Choose it as the merge target or use another name.');
    const renamed = name !== into.name && applyInstructionRule(state, { use: name, replace: { from: into.name, to: name } });
    for (const [, placement] of placed) placement.code = into.id;
    Object.assign(into, { name, by: 'you' });
    state.codes = state.codes.filter(other => other !== code);
    const merged = applyInstructionRule(state, { use: name, replace: { from: code.name, to: name } });
    return { added: [renamed, merged].filter(Boolean).join(' ') || undefined };
  }
  if (input.action === 'delete') {
    for (const [id] of placed) delete state.placements[id];
    state.codes = state.codes.filter(other => other !== code);
    return { added: applyInstructionRule(state, { avoid: code.name }) };
  }
  return wrong('Unknown change.');
}

const stale = { status: 409, error: 'The categories changed in another tab. Here are the latest ones.' };

function save(dataset, revision, mutate, signal) {
  return queueAnnotationOperation(async () => {
    signal?.throwIfAborted();
    const [analysis, key] = await Promise.all([readAnalysis(dataset), getKey()]);
    const { state } = analysis;
    if (revision !== undefined && state.revision !== revision) return stale;
    const notes = new Map(notesIn(analysis.reviews).map(note => [noteKey(note), note]));
    const { error, status, added } = mutate(state, notes, key);
    if (error) return { status, error };
    for (const id of Object.keys(state.placements)) if (!notes.has(id)) delete state.placements[id];
    state.revision++;
    analysis.state = await writeStoredJson(fileFor(dataset), state, key, signal);
    return { status: 200, data: { ...view(analysis, key), added } };
  });
}

// "Redo the categories" redoes the AI's own work. It keeps notes you placed, categories you made and categories holding your notes.
function needsCode(state, note, again) {
  const placement = state.placements[noteKey(note)];
  return !placement || (again && placement.by === 'ai');
}

function planRun({ state, reviews }, again) {
  const placed = Object.values(state.placements);
  const yours = new Set(placed.filter(({ by }) => by === 'you').map(({ code }) => code));
  const notes = notesIn(reviews);
  const duplicates = activeDuplicates(state, notes);
  return {
    codes: again ? state.codes.filter(code => code.by === 'you' || yours.has(code.id)) : state.codes,
    conversations: [...Map.groupBy(notes, note => note.traceId).values()].filter(group =>
      group.some(note => (again || !duplicates.has(noteKey(note))) && needsCode(state, note, again))),
  };
}

function chooseDuplicates(state, groups, again) {
  const duplicates = new Map();
  const placedBy = note => state.placements[noteKey(note)]?.by;
  for (const group of groups) {
    const manual = group.filter(note => placedBy(note) === 'you');
    if (manual.length > 1) continue;
    const primary = manual[0] ?? (!again ? group.find(note => placedBy(note)) : undefined) ??
      group.find(note => note.source !== 'suggested') ?? group[0];
    for (const note of group) {
      if (note !== primary) duplicates.set(noteKey(note), { of: noteKey(primary), stamp: duplicateStamp(note, primary) });
    }
  }
  return duplicates;
}

function applyRun(state, notes, { codes, candidates, targets, duplicates }, labels) {
  if (candidates.some(note => !notes.has(noteKey(note)) || noteStamp(notes.get(noteKey(note))) !== noteStamp(note))) {
    return { status: 409, error: 'A note changed during the run, so nothing was saved. Try again.' };
  }
  state.undo = { codes: state.codes, placements: state.placements, duplicates: state.duplicates ?? {} };
  state.codes = [...codes];
  state.placements = { ...state.placements };
  const updatedDuplicates = activeDuplicates(state, [...notes.values()]);
  for (const note of candidates) updatedDuplicates.delete(noteKey(note));
  for (const [id, duplicate] of duplicates) {
    updatedDuplicates.set(id, duplicate);
    delete state.placements[id];
  }
  state.duplicates = Object.fromEntries(updatedDuplicates);
  targets.forEach((note, index) => {
    let code = find(state.codes, labels[index]);
    if (!code) state.codes.push(code = { id: randomUUID(), name: labels[index], by: 'ai' });
    state.placements[noteKey(note)] = { code: code.id, by: 'ai' };
  });
  return {};
}

async function infer(response, dataset, { revision, again, ultrafast }) {
  if (response.destroyed) return;
  if (running.has(dataset)) return json(response, 409, { error: 'A run is already going.' });
  running.add(dataset);
  const controller = new AbortController();
  response.once('close', () => controller.abort());
  try {
    const [analysis, key, model] = await Promise.all([readAnalysis(dataset), getKey(), getEnv('OPENAI_MODEL')]);
    if (controller.signal.aborted) return;
    if (revision !== analysis.state.revision) return json(response, 409, { error: stale.error });
    const { codes, conversations } = planRun(analysis, Boolean(again));
    if (!conversations.length) return json(response, 200, view(analysis, key));
    if (!key) return json(response, 503, { error: 'Put your OpenAI key in .local/.env.local first.' });
    const send = startJsonLines(response);
    try {
      const ask = codeModel(key, controller.signal, model, ultrafast !== false);
      const report = message => {
        controller.signal.throwIfAborted();
        send({ type: 'progress', message });
      };
      const repeated = conversations.filter(group => group.length > 1);
      if (repeated.length) report('Consolidating overlapping notes…');
      const duplicates = chooseDuplicates(analysis.state, await consolidateNotes(repeated, ask), Boolean(again));
      const candidates = conversations.flat();
      const targets = candidates.filter(note => !duplicates.has(noteKey(note)) && needsCode(analysis.state, note, Boolean(again)));
      const labels = await inferCodes(targets.map(note => note.text), codes.map(code => code.name),
        analysis.state.instructions ?? defaultInstructions, ask, report);
      const result = await save(dataset, revision, (state, notes) => applyRun(state, notes,
        { codes, candidates, targets, duplicates }, labels), controller.signal);
      if (!controller.signal.aborted) send(result.status === 200
        ? { type: 'result', data: result.data }
        : { type: 'error', status: result.status, message: result.error });
    } catch (error) {
      if (!controller.signal.aborted) send({ type: 'error', message: error.message });
    } finally {
      response.end();
    }
  } finally {
    running.delete(dataset);
  }
}

export async function serveCodes(request, response, dataset) {
  if (!datasets.some(({ id }) => id === dataset)) return json(response, 404, { error: 'Dataset not found.' });
  if (request.method === 'GET') {
    const [analysis, key] = await Promise.all([queueAnnotationOperation(() => readAnalysis(dataset)), getKey()]);
    return json(response, 200, view(analysis, key));
  }
  const { body, error, status } = await readJson(request, 64 * 1024);
  if (error) return json(response, status, { error });
  const needsRevision = body?.action !== 'instructions';
  if ((needsRevision && (!Number.isSafeInteger(body?.revision) || body.revision < 0))
    || (body?.action === 'place' && ![body.trace, body.note].every(id => typeof id === 'string' && captureId.test(id)))) {
    return json(response, 400, { error: 'Unknown change.' });
  }
  if (body.action === 'infer') return infer(response, dataset, body);
  const result = await save(dataset, needsRevision ? body.revision : undefined, (state, notes, key) => change(state, body, notes, key));
  json(response, result.status, result.data ?? { error: result.error });
}

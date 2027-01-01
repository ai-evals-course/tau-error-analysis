import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { readJsonLines } from '../shared/json-lines.mjs';
import { startFixtureLab, tau } from '../test/lab.mjs';

const fixtureKey = 'fixture-only-key';

async function open(t, dataset = 'retail-text') {
  const lab = await startFixtureLab({ preload: new URL('../test/mock-model.mjs', import.meta.url).href });
  t.after(lab.close);
  const path = '/api/annotations/codes/' + dataset;
  const get = path => fetch(lab.origin + path, { signal: AbortSignal.timeout(5000) });
  const put = (path, body, signal = AbortSignal.timeout(5000)) => fetch(lab.origin + path, {
    method: 'PUT', headers: { Origin: lab.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  const state = async (from = path) => (await get(from)).json();
  const send = (body, signal) => put(path, body, signal);
  const id = (view, name) => view.codes.find(code => code.name === name).id;
  return {
    directory: lab.directory, get, state, send, id,
    addKey: () => writeFile(join(lab.directory, '.env.local'), 'OPENAI_API_KEY=' + fixtureKey + '\n'),
    release: () => writeFile(join(lab.directory, 'release-model'), ''),
    inputs: async () => (await readFile(join(lab.directory, 'model-inputs.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)),
    async write(trace, texts, previous) {
      const notes = texts.map((text, index) => ({ id: previous?.notes[index]?.id ?? randomUUID(), text }));
      const response = await put('/api/annotations/' + trace, { revision: previous?.revision ?? 0, reviewed: false, notes });
      assert.equal(response.status, 200);
      return response.json();
    },
    // One change made by hand. Codes are given by name.
    async change(action, { code, into, ...rest } = {}) {
      const view = await state();
      const named = name => typeof name === 'string' ? id(view, name) : name;
      const response = await send({ revision: view.revision, action, code: named(code), into: named(into), ...rest });
      const result = await response.json();
      assert.equal(response.status, 200, result.error);
      return result;
    },
    async infer(again = false) {
      const response = await send({ revision: (await state()).revision, action: 'infer', again });
      if (!response.headers.get('content-type').startsWith('application/x-ndjson')) return { status: response.status, ...await response.json() };
      const updates = await Array.fromAsync(readJsonLines(response.body));
      return { updates, ...updates.at(-1).data, error: updates.at(-1).message };
    },
  };
}
// { "note text": "Code by who" }
const placed = view => Object.fromEntries(view.notes.map(note =>
  [note.text, note.code && view.codes.find(code => code.id === note.code).name + ' by ' + note.by]));
const names = view => view.codes.map(code => code.name).sort();

test('a run codes notes in batches, merges codes and saves everything at once', async t => {
  const lab = await open(t);
  await lab.addKey();
  await lab.write(tau.retail, Array.from({ length: 20 }, (_, index) => 'Slow ' + index + ' {Early lookup}'));
  await lab.write(tau.refund, [...Array.from({ length: 6 }, (_, index) => 'Fast ' + index + ' {Early lookup too}' + fixtureKey), 'No {Not a failure}']);
  const result = await lab.infer();
  assert.deepEqual(result.updates.slice(0, -1).map(update => update.message),
    ['Consolidating overlapping notes…', 'Categorizing notes, batch 1 of 2…', 'Categorizing notes, batch 2 of 2…', 'Merging categories that mean the same thing…']);
  assert.deepEqual([result.revision, names(result), result.canUndo], [1, ['Early lookup', 'Not a failure'], true]);
  assert(result.codes.every(code => code.by === 'ai') && result.notes.every(note => note.code && note.by === 'ai'));
  const [consolidation, first, second, merge] = await lab.inputs();
  assert.deepEqual(consolidation.conversations.map(group => group.length), [20, 7]);
  assert.deepEqual([first.notes.length, second.notes.length], [25, 2]);
  assert(second.codes.includes('Early lookup'));
  assert.deepEqual(merge.proposed.sort(), ['Early lookup', 'Early lookup too', 'Not a failure']);
  assert([first, merge].every(input => input.instructions.includes('about 5 to 10 categories')), 'Both passes get the instructions');
  assert(!JSON.stringify([consolidation, first, second, merge]).includes(fixtureKey));

  const exported = (await (await lab.get('/api/annotations/export')).text()).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(exported.map(({ dataset, trace, notes }) => [dataset, trace, notes.length]), [['retail-text', 'Task 1', 20], ['retail-text', 'Task 2', 7]]);
  assert.deepEqual([exported[1].notes[6].code, exported[1].notes[6].codedBy], ['Not a failure', 'ai']);
  assert.deepEqual((await lab.state('/api/annotations/codes/airline-text')).notes, [], 'Each dataset has its own codes');
});

test('overlapping notes count once per conversation and keep their original text', async t => {
  const lab = await open(t);
  await lab.addKey();
  const first = 'No link to the return instructions. [same return] {Missing return link}';
  const repeat = 'Only promised an email with return instructions. [same return] {Email only}';
  const other = 'Did not explain the handoff. {Unexplained transfer}';
  const original = await lab.write(tau.retail, [first, repeat, other]);
  await lab.write(tau.refund, [first, other]);
  const view = await lab.infer();
  const [primary, duplicate, distinct, independent] = view.notes;
  assert.equal(primary.duplicateCount, 1);
  assert.equal(duplicate.duplicateOf, tau.retail + '/' + primary.id);
  assert.equal(duplicate.code, primary.code);
  assert(!distinct.duplicateOf && !independent.duplicateOf);
  assert.equal(independent.code, primary.code);
  const [, classify] = await lab.inputs();
  assert.deepEqual(classify.notes.map(note => note.text), [first, other, first, other]);
  assert.deepEqual(await lab.state('/api/annotations/' + tau.retail), original);
  const [exported] = (await (await lab.get('/api/annotations/export')).text()).trim().split('\n').map(JSON.parse);
  assert.deepEqual(exported.notes.map(note => note.text), [first, repeat, other]);
  assert.equal(exported.notes[1].code, 'Missing return link');

  const added = 'No direct return link was given. [same return] {Link missing}';
  const updated = await lab.write(tau.retail, [first, repeat, other, added], original);
  const inputsBefore = (await lab.inputs()).length;
  assert.equal((await lab.infer()).notes[0].duplicateCount, 2);
  assert.equal((await lab.inputs()).length, inputsBefore + 1, 'A duplicate of a categorized note only needs consolidation');
  const undone = await lab.change('undo');
  assert.equal(undone.notes[0].duplicateCount, 1);
  assert.equal(undone.notes.find(note => note.text === added).code, null);
  await lab.write(tau.retail, [first, 'Return was initiated on the wrong item.', other, added], updated);
  assert(!(await lab.state()).notes.some(note => note.duplicateOf), 'Editing a note invalidates its old grouping');
});

test('the second run keeps what you did and redoes the rest', async t => {
  const lab = await open(t);
  await lab.addKey();
  const one = await lab.write(tau.retail, ['a {Alpha}', 'b {Beta}', 'c {Gamma}', 'd {Delta}', 'e {Epsilon}', 'f {Zeta}']);
  const place = (index, target) => lab.change('place', { trace: tau.retail, note: one.notes[index].id, ...target });
  await lab.infer();

  let view = await lab.change('create', { name: 'Made by hand' });
  assert.equal(view.canUndo, false, 'A change by hand ends undo');
  view = await place(0, { code: 'Beta' });
  assert.deepEqual([placed(view)['a {Alpha}'], placed(view)['b {Beta}']], ['Beta by you', 'Beta by ai']);
  view = await lab.change('rename', { code: 'Gamma', name: 'Renamed' });
  assert.equal(view.added, 'Use "Renamed" instead of "Gamma".');
  assert.equal(placed(view)['c {Gamma}'], 'Renamed by ai', 'A rename doesn’t change who placed a note');
  const destination = lab.id(view, 'Epsilon');
  const collision = await lab.send({ revision: view.revision, action: 'merge', code: lab.id(view, 'Delta'), into: destination, name: 'beta' });
  assert.equal(collision.status, 400, 'A merge cannot take the name of a third category');
  view = await lab.change('merge', { code: 'Delta', into: 'Epsilon', name: 'Combined' });
  assert.equal(lab.id(view, 'Combined'), destination);
  assert.deepEqual([placed(view)['d {Delta}'], placed(view)['e {Epsilon}']], ['Combined by ai', 'Combined by ai']);
  view = await lab.change('delete', { code: 'Zeta' });
  assert.equal(view.added, 'Don\'t use the category "Zeta".');
  assert.equal(placed(view)['f {Zeta}'], null, 'A deleted code’s notes are not coded');
  assert.deepEqual(view.instructions.split('\n').slice(-4), [
    'Use "Renamed" instead of "Gamma".', 'Use "Combined" instead of "Epsilon".',
    'Use "Combined" instead of "Delta".', 'Don\'t use the category "Zeta".',
  ]);
  assert.equal(view.edited, true);

  // "Categorize notes with AI" only touches notes without a category.
  await lab.write(tau.refund, ['g {Eta}']);
  const before = placed(await lab.state());
  view = await lab.infer();
  assert.deepEqual(placed(view), { ...before, 'f {Zeta}': 'Zeta by ai', 'g {Eta}': 'Eta by ai' });
  assert.deepEqual((await lab.inputs()).at(-2).notes.map(note => note.text), ['f {Zeta}', 'g {Eta}']);

  // "Redo the categories" keeps your placement, your categories and Beta, which holds your note. Alpha, Zeta and Eta were the AI's.
  view = await lab.infer(true);
  const input = (await lab.inputs()).at(-2);
  assert.deepEqual(input.notes.map(note => note.text), ['b {Beta}', 'c {Gamma}', 'd {Delta}', 'e {Epsilon}', 'f {Zeta}', 'g {Eta}']);
  assert.deepEqual(input.codes.sort(), ['Beta', 'Combined', 'Made by hand', 'Renamed']);
  assert.deepEqual(names(view), ['Beta', 'Combined', 'Eta', 'Made by hand', 'Renamed', 'Zeta']);
  assert.equal(placed(view)['a {Alpha}'], 'Beta by you');
  assert.equal(placed(view)['c {Gamma}'], 'Renamed by ai', 'The AI got the line about the rename');

  // Setting a note back to "Uncategorized" lets the AI try it again.
  await place(0, { code: null });
  view = await lab.infer();
  assert.equal(placed(view)['a {Alpha}'], 'Alpha by ai');
});

test('undo brings back the codes from before the last run', async t => {
  const lab = await open(t);
  await lab.addKey();
  await lab.write(tau.retail, ['a {Alpha}', 'b {Beta}']);
  await lab.change('create', { name: 'Mine' });
  const before = await lab.state();
  await lab.infer();
  let view = await (await lab.send({ action: 'instructions', text: 'Only two codes.' })).json();
  assert.deepEqual([view.canUndo, view.instructions, view.edited], [true, 'Only two codes.', true]);
  view = await lab.change('undo');
  assert.deepEqual([view.codes, view.notes, view.canUndo], [before.codes, before.notes, false]);
  assert.equal(view.instructions, 'Only two codes.', 'Undo leaves the instructions alone');
  view = await lab.change('instructions', { text: null });
  assert.deepEqual([view.edited, /5 to 10/.test(view.instructions)], [false, true]);
  assert.equal((await lab.send({ revision: view.revision, action: 'undo' })).status, 400);
});

test('codes and notes can be edited by hand', async t => {
  const lab = await open(t);
  const saved = await lab.write(tau.retail, ['first', 'second']);
  const place = (index, target) => lab.change('place', { trace: tau.retail, note: saved.notes[index].id, ...target });
  let view = await place(0, { name: '  Skipped   check ' });
  assert.deepEqual([names(view), placed(view)], [['Skipped check'], { first: 'Skipped check by you', second: null }]);
  view = await place(1, { name: 'skipped CHECK' });
  assert.deepEqual([names(view), placed(view).second], [['Skipped check'], 'Skipped check by you']);

  // A line that argues against a name you use again goes away (ignoring case), and stale rules stay consistent.
  await lab.change('rename', { code: 'Skipped check', name: 'No check' });
  view = await lab.change('rename', { code: 'No check', name: 'Skipped check' });
  assert.deepEqual(view.instructions.split('\n').slice(-2), [
    'If a note doesn\'t describe a failure, use the category "Not a failure".', 'Use "Skipped check" instead of "No check".']);
  await lab.change('rename', { code: 'Skipped check', name: 'Missing check' });
  view = await lab.change('delete', { code: 'Missing check' });
  assert.doesNotMatch(view.instructions, /Use "Missing check"/);
  assert.match(view.instructions, /Don't use the category "Missing check"\./);
  view = await lab.change('create', { name: 'missing check' });
  assert.doesNotMatch(view.instructions, /Don't use/);
  assert.equal(view.edited, false, 'Clearing the last added rule restores default instructions');
  // Case-only rename does not add a self-replacement rule.
  view = await lab.change('rename', { code: 'missing check', name: 'Missing check' });
  assert.equal(view.added, undefined);
  assert.equal(view.edited, false);
  // Quotes in code names are stripped so generated rules stay unambiguous.
  view = await lab.change('create', { name: '"Quoted" code' });
  assert(names(view).includes('Quoted code'));
  await lab.change('delete', { code: 'Quoted code' });
  // Already-present rule does not report added or duplicate the line.
  await lab.change('instructions', { text: view.instructions + '\nDon\'t use the category "Missing check".' });
  view = await lab.change('delete', { code: 'Missing check' });
  assert.equal(view.added, undefined);
  assert.equal(view.instructions.match(/Don't use the category "Missing check"\./gi)?.length ?? 0, 1);
  // Re-renaming an avoided code clears the old avoid rule instead of leaving a contradiction.
  await lab.change('instructions', { text: 'Use plain words.\nDon\'t use the category "Old".\nUse "Other" instead of "Old".' });
  await lab.change('create', { name: 'Temp' });
  await lab.change('rename', { code: 'Temp', name: 'Old' });
  await lab.change('instructions', { text: 'Use plain words.\nDon\'t use the category "Old".\nUse "Other" instead of "Old".' });
  view = await lab.change('rename', { code: 'Old', name: 'Better' });
  assert.equal(view.instructions, 'Use plain words.\nUse "Better" instead of "Old".');
  view = await lab.change('create', { name: 'Skipped check' });

  const refused = async body => (await lab.send({ revision: view.revision, ...body })).status;
  const code = lab.id(view, 'Skipped check');
  assert.deepEqual(await Promise.all([
    refused({ action: 'create', name: 'SKIPPED check' }), refused({ action: 'create', name: 'x'.repeat(65) }),
    refused({ action: 'create', name: 'Uncategorized' }), refused({ action: 'merge', code, into: code }),
    refused({ action: 'rename', code: randomUUID(), name: 'New' }), refused({ action: 'place', trace: tau.retail, note: randomUUID(), code }),
    refused({ action: 'instructions', text: 'x'.repeat(8001) }), refused({ action: 'create', name: 'Late', revision: 0 }),
  ]), [400, 400, 400, 400, 400, 404, 400, 409]);
  assert.deepEqual(await lab.state(), view);
  assert.equal((await lab.get('/api/annotations/codes/nope')).status, 404);
});

test('OPENAI_MODEL overrides the default coding model and blank falls back', async t => {
  const lab = await open(t);
  await writeFile(join(lab.directory, '.env.local'), 'OPENAI_API_KEY=' + fixtureKey + '\nOPENAI_MODEL=gpt-custom-test\n');
  await lab.write(tau.retail, ['First {Alpha}']);
  await lab.infer();
  assert.equal((await lab.inputs()).at(-1).model, 'gpt-custom-test');
  await writeFile(join(lab.directory, '.env.local'), 'OPENAI_API_KEY=' + fixtureKey + '\nOPENAI_MODEL=   \n');
  await lab.infer(true);
  assert.equal((await lab.inputs()).at(-1).model, 'gpt-6.2-sol');
});

test('a run that fails changes nothing', async t => {
  const lab = await open(t);
  assert.equal((await lab.infer()).revision, 0, 'Nothing to do');
  await lab.write(tau.retail, ['force failure', 'b {Beta}']);
  assert.equal((await lab.state()).hasKey, false);
  assert.match((await lab.infer()).error, /\.local\/\.env\.local/);
  await lab.addKey();
  const before = await lab.state();
  assert.equal(before.hasKey, true, 'No restart needed');
  assert.match((await lab.infer()).error, /HTTP 429/);
  assert.deepEqual(await lab.state(), before);
});

test('a run is dropped when you change notes or codes while it works', async t => {
  const lab = await open(t);
  await lab.addKey();
  const current = await lab.write(tau.retail, ['[pause] {Early lookup}']);
  const start = async () => {
    const response = await lab.send({ action: 'infer', revision: (await lab.state()).revision });
    const stream = readJsonLines(response.body);
    assert.equal((await stream.next()).value.type, 'progress');
    return stream;
  };
  let stream = await start();
  assert.equal((await lab.send({ action: 'infer', revision: 0 })).status, 409, 'One run at a time');
  await lab.write(tau.retail, ['[pause] A different note'], current);
  await lab.release();
  assert.match((await Array.fromAsync(stream)).at(-1).message, /changed during the run/);
  assert.deepEqual((await lab.state()).codes, []);
});

test('stopping a run changes nothing and lets the next one start', async t => {
  const lab = await open(t);
  await lab.addKey();
  await lab.write(tau.retail, ['[pause] {Early lookup}']);
  const abort = new AbortController();
  const stream = readJsonLines((await lab.send({ action: 'infer', revision: 0 }, abort.signal)).body);
  assert.equal((await stream.next()).value.type, 'progress');
  abort.abort();
  await assert.rejects(stream.next(), { name: 'AbortError' });
  assert.equal((await lab.state()).revision, 0);
  await lab.release();
  for (let attempt = 0; attempt < 20; attempt++) {
    const result = await lab.infer();
    if (result.status !== 409) return assert.equal(result.revision, 1);
    await delay(20);
  }
  assert.fail('The stopped run never ended.');
});

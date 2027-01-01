import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { readJsonLines } from '../shared/json-lines.mjs';
import { defaultSimilarPrompt, defaultSuggestPrompt, proposeForTrace } from './propose.mjs';
import { startFixtureLab, tau } from '../test/lab.mjs';

const sampleTextTrace = {
  id: '00000000-0000-4000-8000-000000000010',
  messages: [
    { role: 'assistant', content: 'Hi! How can I help?' },
    { role: 'user', content: 'Can I get free shipping on this?' },
    { role: 'assistant', content: 'Sure, I will add free shipping right away.' },
  ],
};

const sure = { evidence: 'The agent said so.', excuse: '', excuseStrength: 'none', confidence: 'high' };

test('proposeForTrace grounds highlights, and caps each trace at 2', async () => {
  const ask = async () => {
    return {
      proposals: [
        { ...sure, text: 'Offered free shipping against policy.', message: 2, atSec: null, quote: 'free shipping right away' },
        { ...sure, text: 'Second high-confidence finding.', message: 1, atSec: null, quote: 'missing quote' },
        { ...sure, text: 'Third item over cap.', message: 0, atSec: null, quote: 'Hi!' },
      ],
    };
  };
  const found = await proposeForTrace({
    trace: sampleTextTrace,
    userNotes: [{ text: 'Offered free shipping.' }],
    ask,
  });
  assert.equal(found.length, 2);
  assert.equal(found[0].highlight.message, 2);
  assert.equal(found[0].highlight.quote, 'free shipping right away');
  assert.equal(found[1].highlight, undefined, 'Unmatched quote falls back cleanly to whole conversation');
});

test('proposeForTrace keeps only high-confidence suggestions without a strong excuse', async () => {
  const ask = async () => ({
    proposals: [
      { ...sure, repeats: true, text: 'Dismissed before, in other words.', message: 2, atSec: null, quote: null },
      { ...sure, confidence: 'medium', text: 'Medium confidence.', message: 2, atSec: null, quote: null },
      { ...sure, excuseStrength: 'strong', text: 'Strong excuse.', message: 2, atSec: null, quote: null },
      { ...sure, excuseStrength: 'weak', text: 'Weak excuse.', message: 2, atSec: null, quote: null },
    ],
  });
  const found = await proposeForTrace({ trace: sampleTextTrace, userNotes: [{ text: 'Offered free shipping.' }], ask });
  assert.deepEqual(found.map(item => item.text), ['Weak excuse.']);
});

test('Similar failures requires a saved note and groups matches in a view of the shared queue', async t => {
  const lab = await startFixtureLab({ preload: new URL('../test/mock-model.mjs', import.meta.url).href });
  t.after(lab.close);
  await writeFile(join(lab.directory, '.env.local'), 'OPENAI_API_KEY=fixture-only-key\n');
  const path = '/api/annotations/queue/retail-text';
  const scope = path + '?similar=' + tau.retail;
  const get = async path => (await fetch(lab.origin + path)).json();
  const send = (method, path, body) => fetch(lab.origin + path, {
    method, headers: { Origin: lab.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await send('POST', scope, { action: 'similar' })).status, 400);
  const notes = [
    { id: randomUUID(), text: 'Skipped the order lookup.' },
    { id: randomUUID(), text: 'Offered free shipping. {Unauthorized free shipping offer}', source: 'suggested' },
  ];
  assert.equal((await send('PUT', '/api/annotations/' + tau.retail, { revision: 0, reviewed: false, notes })).status, 200);
  const directory = join(lab.directory, 'annotations');
  await mkdir(directory, { recursive: true });
  const unrelated = { id: 'existing', traceId: tau.retail, text: 'Previous suggestion.', atMs: null };
  await writeFile(join(directory, 'queue-retail-text.json'), JSON.stringify({ items: [unrelated] }));
  const similarPrompt = '/api/annotations/similar-prompt';
  const suggestPrompt = '/api/annotations/suggest-prompt';
  const custom = 'Find equivalent failures to the provided notes.\nRequire direct evidence.';
  assert.deepEqual(await get(similarPrompt), { prompt: defaultSimilarPrompt, cutoff: 65, edited: false });
  assert.equal((await send('PUT', similarPrompt, { prompt: custom, cutoff: 101 })).status, 400);
  assert.equal((await send('PUT', similarPrompt, { prompt: custom + ' [below cutoff]' })).status, 200);
  assert.equal((await send('PUT', suggestPrompt, { prompt: 'Find other problems.' })).status, 200);
  const scan = async () => {
    assert.equal((await send('POST', scope, { action: 'similar' })).status, 200);
    let view = await get(scope);
    for (let i = 0; i < 100 && view.run.active; i++) {
      await delay(20);
      view = await get(scope);
    }
    return view;
  };
  assert.deepEqual((await scan()).items, [], 'A predicate result of 0.64 excludes the trace');
  await assert.rejects(readFile(join(lab.directory, 'proposal-inputs.jsonl')), { code: 'ENOENT' });
  assert.equal((await send('PUT', similarPrompt, { prompt: custom + ' [below cutoff]', cutoff: 64 })).status, 200);
  assert.equal((await scan()).items.length, 1, 'The saved cutoff applies to the next search');
  assert.equal((await send('PUT', similarPrompt, { prompt: custom, cutoff: 65 })).status, 200);
  assert.deepEqual(await get(similarPrompt), { prompt: custom, cutoff: 65, edited: true });
  const view = await scan();
  assert.deepEqual([view.run.active, view.run.scanned, view.run.total, view.run.failed], [false, 1, 1, 0]);
  const decisions = (await readFile(join(lab.directory, 'decision-inputs.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(decisions.at(-1).instructions, custom);
  const drafted = (await readFile(join(lab.directory, 'proposal-inputs.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert(drafted.at(-1).instructions.includes('sourceIndex'));
  assert.deepEqual(view.groups, [{ id: notes[1].id, name: 'Unauthorized free shipping' }]);
  assert.equal(view.items.length, 1);
  const [match] = view.items;
  assert.equal(match.traceId, tau.refund);
  assert.equal(match.group, notes[1].id);
  const shared = await get(path);
  assert.equal(shared.newNotes, 1, 'A similar-failures search does not spend the broad scan');
  assert.deepEqual(shared.groups, []);
  assert.deepEqual(new Set(shared.items.map(item => item.id)), new Set([unrelated.id, match.id]));
  assert.equal((await send('PUT', '/api/annotations/' + tau.retail, { revision: 1, reviewed: true, notes })).status, 200);
  assert.equal((await send('POST', path, { action: 'scan' })).status, 200);
  for (let i = 0; i < 100 && (await get(path)).run.active; i++) await delay(20);
  assert.equal((await get(path)).newNotes, 0);
  assert.equal((await get(scope)).items[0].group, match.group, 'A broader scan preserves scoped matches');
  assert.equal((await send('POST', scope, { action: 'dismiss', ids: [unrelated.id] })).status, 409);
  assert.equal((await send('POST', scope, { action: 'dismiss', ids: [match.id] })).status, 200);
  const proposalLog = join(lab.directory, 'proposal-inputs.jsonl');
  const beforeDismissedScan = await readFile(proposalLog, 'utf8');
  assert.deepEqual((await scan()).items, []);
  assert.equal(await readFile(proposalLog, 'utf8'), beforeDismissedScan, 'A dismissed failure does not reach drafting');
  assert.equal((await send('POST', scope, { action: 'restore', ids: [match.id] })).status, 200);
  assert.equal((await get(scope)).items[0].group, match.group);
  const revised = { ...notes[1], text: 'Missed a return deadline.' };
  assert.equal((await send('PUT', '/api/annotations/' + tau.retail, { revision: 2, reviewed: true, notes: [notes[0], revised] })).status, 200);
  assert.deepEqual((await get(scope)).items, [], 'Editing the seed note clears results for the old issue');
  assert.equal((await send('PUT', '/api/annotations/' + tau.retail, { revision: 3, reviewed: true, notes })).status, 200);
  await writeFile(join(lab.directory, 'fail-decision'), '');
  const failed = await scan();
  assert.deepEqual([failed.items.length, failed.run.failed], [0, 1]);
  assert.match(failed.run.error, /HTTP 503/);
  const retried = await scan();
  assert.deepEqual([retried.items[0].id, retried.run.failed], [match.id, 0]);
  assert.equal((await send('POST', scope, { action: 'accept', ids: [match.id], group: match.group })).status, 200);
  const beforeAcceptedScan = await readFile(proposalLog, 'utf8');
  assert.deepEqual((await scan()).items, []);
  assert.equal(await readFile(proposalLog, 'utf8'), beforeAcceptedScan, 'A saved failure on an unreviewed trace does not reach drafting');
  assert.deepEqual((await get(path)).items.map(item => item.id), [unrelated.id]);
  assert.equal((await send('PUT', similarPrompt, { prompt: null })).status, 200);
  assert.deepEqual(await get(similarPrompt), { prompt: defaultSimilarPrompt, cutoff: 65, edited: false });
  assert.equal((await get(suggestPrompt)).prompt, 'Find other problems.');
});

test('Suggest notes runs only from the button, skips reviewed traces and leaves the student in charge', async t => {
  const lab = await startFixtureLab({ preload: new URL('../test/mock-model.mjs', import.meta.url).href });
  t.after(lab.close);
  await writeFile(join(lab.directory, '.env.local'), 'OPENAI_API_KEY=fixture-only-key\n');
  const get = async path => (await fetch(lab.origin + path)).json();
  const send = (method, path, body) => fetch(lab.origin + path, {
    method, headers: { Origin: lab.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const act = async body => {
    const response = await send('POST', '/api/annotations/queue/retail-text', body);
    return { status: response.status, ...await response.json() };
  };
  const finished = async () => {
    for (let i = 0; i < 100; i++) {
      const queue = await get('/api/annotations/queue/retail-text');
      if (!queue.run.active) return queue;
      await delay(20);
    }
    assert.fail('The scan did not finish');
  };
  const proposalCalls = async () => (await readFile(join(lab.directory, 'proposal-inputs.jsonl'), 'utf8').catch(() => ''))
    .split('\n').filter(Boolean).map(line => JSON.parse(line));

  // Saving a note never starts a scan.
  const note = { id: randomUUID(), text: 'Offered free shipping.' };
  assert.equal((await send('PUT', '/api/annotations/' + tau.retail, { revision: 0, reviewed: true, notes: [note] })).status, 200);
  await delay(100);
  assert.deepEqual(await proposalCalls(), []);
  const ready = await get('/api/annotations/queue/retail-text');
  assert.deepEqual([ready.notes, ready.newNotes], [1, 1]);

  assert.equal((await act({ action: 'scan', ultrafast: false })).message, undefined);
  let queue = await finished();
  const initialCalls = await proposalCalls();
  assert.deepEqual(initialCalls.map(input => input.userNotes.length), [1], 'Only the unreviewed trace is checked');
  assert.equal(initialCalls[0].tier, null, 'Ultrafast off sends no service tier');
  assert.match(initialCalls[0].policy, /Do not offer free shipping/, 'The agent policy goes with each text trace');
  assert(initialCalls[0].instructions.startsWith(defaultSuggestPrompt + '\n\n'));
  const [target] = queue.items;
  assert.equal(queue.items.length, 1);
  assert.equal(target.traceId, tau.refund);
  assert.equal((await act({ action: 'scan' })).message, 'Write another note to search again.', 'The button waits for a new note');
  assert.equal(queue.newNotes, 0);

  const beforeExport = await (await fetch(lab.origin + '/api/annotations/export')).text();
  assert(!beforeExport.includes(target.text), 'Unaccepted proposals stay out of notes.jsonl');

  // An action on a suggestion that no longer exists changes nothing and returns the current list.
  const stale = await act({ action: 'accept', ids: ['gone'] });
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.current.items.map(item => item.id), [target.id]);

  // Dismiss can be undone, and the suggestion keeps its ID.
  assert.equal((await act({ action: 'dismiss', ids: [target.id] })).items.length, 0);
  assert.deepEqual((await act({ action: 'restore', ids: [target.id] })).items.map(item => item.id), [target.id]);

  // A group belongs to the queue. Accepting it saves the note without a category.
  const analysisPath = '/api/annotations/codes/retail-text';
  const beforeGrouping = await get(analysisPath);
  const grouping = await send('POST', '/api/annotations/queue/retail-text', { action: 'group-ai', ultrafast: false });
  assert.equal(grouping.status, 200);
  const events = await Array.fromAsync(readJsonLines(grouping.body));
  assert.equal(events.at(-1).type, 'result');
  const grouped = events.at(-1).data;
  const [{ id: group, name }] = grouped.groups;
  assert.equal(name, 'Missing confirmation');
  assert.equal(grouped.items[0].group, group);
  assert.deepEqual(await get(analysisPath), beforeGrouping);
  assert.equal((await act({ action: 'accept', ids: [target.id], group, edits: { [target.id]: '  ' } })).status, 400);
  assert.equal((await act({ action: 'accept', ids: [target.id], group })).items.length, 0);
  const refund = await get('/api/annotations/' + tau.refund);
  assert.deepEqual(refund.notes.map(({ text, source, highlight }) => ({ text, source, quote: highlight?.quote })),
    [{ text: target.text, source: 'suggested', quote: 'offer free shipping' }]);
  assert.equal((await get(analysisPath)).notes.find(note => note.id === refund.notes[0].id).code, null);
  assert((await (await fetch(lab.origin + '/api/annotations/export')).text()).includes('"source":"suggested"'));
  assert.equal((await get('/api/annotations/queue/retail-text')).newNotes, 0, 'An accepted suggestion is not a new note');

  // A new note of the student's own turns the button back on. Suggested notes don't teach the model.
  const second = { id: randomUUID(), text: 'Skipped the order lookup.' };
  assert.equal((await send('PUT', '/api/annotations/' + tau.retail, { revision: 1, reviewed: true, notes: [note, second] })).status, 200);
  await delay(100);
  assert.equal((await proposalCalls()).length, 1, 'Saving a note never starts a scan');
  assert.equal((await get('/api/annotations/queue/retail-text')).newNotes, 1);
  assert.equal((await act({ action: 'scan' })).message, undefined);
  queue = await finished();
  const last = (await proposalCalls()).at(-1);
  assert.deepEqual(last.userNotes.map(item => item.text), [note.text, second.text]);
  assert.equal(last.tier, 'ultrafast', 'Ultrafast is on unless the page turns it off');
  assert.deepEqual(last.existingOnTrace, [target.text]);
  assert.equal(queue.items.length, 0, 'The accepted suggestion is not proposed again');

  // An accepted suggestion, edited or not, is not a new note.
  const accepted = await get('/api/annotations/' + tau.refund);
  const edited = { ...accepted.notes[0], text: 'Offered a perk the policy does not allow.' };
  for (const notes of [accepted.notes, [edited]]) {
    const { revision } = await get('/api/annotations/' + tau.refund);
    assert.equal((await send('PUT', '/api/annotations/' + tau.refund, { revision, reviewed: false, notes })).status, 200);
  }
  assert.equal((await get('/api/annotations/queue/retail-text')).newNotes, 0);

  // The same words on another conversation are a new note.
  const latest = await get('/api/annotations/' + tau.refund);
  const repeat = { id: randomUUID(), text: note.text };
  assert.equal((await send('PUT', '/api/annotations/' + tau.refund, { revision: latest.revision, reviewed: false, notes: [...latest.notes, repeat] })).status, 200);
  assert.equal((await get('/api/annotations/queue/retail-text')).newNotes, 1);
  assert.equal((await act({ action: 'scan' })).message, undefined);
  await finished();
  assert.equal((await get('/api/annotations/queue/retail-text')).newNotes, 0);

  // An edited Suggest notes prompt goes to the model ahead of the fixed format rules. No note has been searched with it yet.
  const promptPath = '/api/annotations/suggest-prompt';
  assert.equal((await send('PUT', promptPath, { prompt: 'x'.repeat(8001) })).status, 400);
  const beforePromptSave = (await proposalCalls()).length;
  assert.equal((await (await send('PUT', promptPath, { prompt: 'Only flag clear problems.' })).json()).edited, true);
  const afterPromptSave = await get('/api/annotations/queue/retail-text');
  assert(afterPromptSave.newNotes > 0, 'A new prompt turns Suggest notes back on');
  assert.equal(afterPromptSave.run.active, false);
  assert.equal((await proposalCalls()).length, beforePromptSave, 'Saving the prompt does not start a scan');
  assert.equal((await act({ action: 'scan' })).message, undefined, 'A new prompt rechecks conversations already checked');
  await finished();
  const sent = (await proposalCalls()).at(-1).instructions;
  assert(sent.startsWith('Only flag clear problems.\n\nFormat:') && sent.includes('Return at most 2 proposals.'));
  assert.equal((await get('/api/annotations/queue/retail-text')).newNotes, 0);
  const reset = await (await send('PUT', promptPath, { prompt: null })).json();
  assert.deepEqual([reset.edited, reset.prompt.startsWith('You are helping a human reviewer')], [false, true]);
});

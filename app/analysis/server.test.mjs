import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { messageText } from '../shared/text.mjs';
import { calls, startFixtureLab, tau } from '../test/lab.mjs';

test('notes are saved locally and export together across calls', async t => {
  const lab = await startFixtureLab();
  t.after(lab.close);
  const { origin } = lab;
  const endpoint = '/api/annotations/' + calls.delegated;
  const get = path => fetch(origin + path);
  const put = (path, body, site = origin) => fetch(origin + path, {
    method: 'PUT', headers: { Origin: site, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  const draft = { revision: 0, reviewed: false, notes: [{ id: randomUUID(), text: 'Check the idle pause.', atMs: 4100 }] };
  let result = await put(endpoint, draft, 'http://example.invalid');
  assert.equal(result.status, 403);
  assert.equal((await get('/.local/.env.local')).status, 404);
  assert.equal((await get('/shared/storage.mjs')).status, 404);
  assert.equal((await get('/api/annotations/' + randomUUID())).status, 404);
  assert.equal((await put(endpoint, { ...draft, notes: [{ ...draft.notes[0], atMs: -1 }] })).status, 400);

  const writes = await Promise.all([put(endpoint, draft), put(endpoint, { ...draft, reviewed: true })]);
  assert.deepEqual(writes.map(response => response.status).sort(), [200, 409]);
  const original = await writes.find(response => response.ok).json();
  const conflict = await writes.find(response => !response.ok).json();
  assert.deepEqual(conflict.current, original);
  assert.equal(original.revision, 1);
  assert.deepEqual(original.notes, draft.notes);
  assert.deepEqual(JSON.parse(await readFile(join(lab.directory, 'annotations', calls.delegated + '.json'), 'utf8')), original);

  const clean = { revision: 0, reviewed: true, notes: [] };
  assert.equal((await put('/api/annotations/' + calls.plain, clean)).status, 200);
  const wholeCall = { revision: 0, reviewed: false, notes: [{ id: randomUUID(), text: 'The call ended before confirmation.', atMs: null }] };
  assert.equal((await put('/api/annotations/' + calls.incomplete, wholeCall)).status, 200);
  const listed = await (await get('/api/annotations')).json();
  assert.deepEqual(listed.filter(trace => trace.dataset === 'recordings').map(({ id, reviewed, noteCount }) => [id, reviewed, noteCount]),
    [[calls.delegated, original.reviewed, 1], [calls.plain, true, 0], [calls.incomplete, false, 1]]);

  const codesPath = '/api/annotations/codes/recordings';
  const place = { revision: 0, action: 'place', trace: calls.delegated, note: original.notes[0].id, name: 'Premature tool use' };
  assert.equal((await put(codesPath, place)).status, 200);
  assert.deepEqual(await (await get(endpoint)).json(), original);

  const removal = await fetch(origin + '/api/captures/' + calls.delegated, { method: 'DELETE', headers: { Origin: origin } });
  assert.equal(removal.status, 204);
  assert.equal((await get(endpoint)).status, 404);
  assert.equal((await put(endpoint, original)).status, 404);
  result = await get('/api/annotations/export');
  assert.match(result.headers.get('content-type'), /application\/x-ndjson/);
  assert.equal(result.headers.get('content-disposition'), 'attachment; filename="notes.jsonl"');
  const lines = (await result.text()).trim().split('\n').map(line => JSON.parse(line));
  const coded = (notes, code, codedBy) => notes.map(note => ({ ...note, code, codedBy }));
  assert.deepEqual(lines.map(({ trace, ...line }) => ({ ...line, found: trace !== null })), [
    { traceId: calls.plain, dataset: 'recordings', found: true, reviewed: true, notes: [] },
    { traceId: calls.incomplete, dataset: 'recordings', found: true, reviewed: false, notes: coded(wholeCall.notes, null, null) },
    { traceId: calls.delegated, dataset: 'recordings', found: false, reviewed: original.reviewed, notes: coded(original.notes, 'Premature tool use', 'you') },
  ]);
  const [, deleted] = (await (await get(codesPath)).json()).notes;
  assert.deepEqual([deleted.trace, deleted.by], [null, 'you']);
});

test('a text note points to words, and a voice note points to a time', async t => {
  const lab = await startFixtureLab();
  t.after(lab.close);
  const get = path => fetch(lab.origin + path);
  const save = (id, note) => fetch(lab.origin + '/api/annotations/' + id, {
    method: 'PUT', headers: { Origin: lab.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: 0, reviewed: false, notes: [{ id: randomUUID(), text: 'Not in the policy.', ...note }] }),
  });
  const quote = 'free shipping';
  const { messages } = await (await get('/api/traces/' + tau.retail)).json();
  const start = messages[4].content.indexOf(quote);
  const highlight = { message: 4, start, end: start + quote.length, quote };
  assert.equal((await save(tau.retail, { highlight: { ...highlight, start: start + 1 } })).status, 400);
  assert.equal((await save(tau.retail, { atMs: 100 })).status, 400);
  assert.equal((await save(tau.voice, { highlight })).status, 400);
  assert.equal((await save(tau.voice, { atMs: 100 })).status, 200);
  const saved = await (await save(tau.retail, { highlight })).json();
  assert.deepEqual(saved.notes[0].highlight, highlight);

  // Tool results are shown as compact readable lines, and highlights count from there.
  const price = 'price: 54.04';
  const at = messageText(messages[3]).indexOf(price);
  assert.equal((await save(tau.airline, { highlight: { message: 3, start: at, end: at + price.length, quote: price } })).status, 200);
});

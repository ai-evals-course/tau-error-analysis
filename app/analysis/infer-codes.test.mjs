import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codeModel, inferCodes } from './infer-codes.mjs';

const generateLabels = (notes, existing, ask) => inferCodes(notes, existing, 'Use plain words.', ask);

const classified = (notes, group) => ({ rows: notes.map(({ index }, position) => ({ index, code: group(position) })) });
const shared = 'Call setup';
const greeting = 'Greeting issue';
const silence = 'Silence on greeting';
const pickup = 'Dropped pickup';

test('codes batches in order and merges into final names', async () => {
  const notes = Array.from({ length: 27 }, (_, index) => 'Observation ' + index);
  let requests = 0;
  const labels = await generateLabels(notes, [shared], async (_instructions, input) => {
    requests++;
    if (requests === 1) {
      assert.deepEqual(input.notes.map(({ text }) => text), notes.slice(0, 25));
      assert.deepEqual(input.codes, [shared]);
      return { rows: classified(input.notes, index => [silence, ' CALL setup ', greeting][index] ?? silence).rows.reverse() };
    }
    if (requests === 2) {
      assert.deepEqual(input.notes.map(({ text }) => text), notes.slice(25));
      assert.deepEqual(new Set(input.codes), new Set([shared, silence, greeting]));
      return classified(input.notes, index => index ? pickup : ' greeting ISSUE ');
    }
    assert.equal(requests, 3);
    assert.deepEqual(input.existing, [shared]);
    assert.deepEqual(new Set(input.proposed), new Set([silence, greeting, pickup]));
    return { rows: [
      { code: pickup, keep: shared },
      { code: silence, keep: greeting },
      { code: greeting, keep: greeting },
    ] };
  });
  assert.equal(requests, 3);
  const expected = notes.map(() => greeting);
  expected[1] = expected[26] = shared;
  assert.deepEqual(labels, expected);
});

test('skips provider calls for empty input and consolidation for existing labels alone', async () => {
  assert.deepEqual(await generateLabels([], [shared], () => assert.fail('Unexpected request')), []);
  let requests = 0;
  const result = await generateLabels(['Setup failed'], [shared, greeting], async (_instructions, input) => {
    assert.equal(++requests, 1);
    return classified(input.notes, () => ' call SETUP ');
  });
  assert.equal(requests, 1);
  assert.deepEqual(result, [shared]);
});

test('requires an exact, valid classification for each note in the batch', async () => {
  const badResponses = [
    ['missing rows', () => ({})],
    ['non-array rows', () => ({ rows: {} })],
    ['incomplete coverage', rows => ({ rows: rows.slice(1) })],
    ['duplicate index', rows => ({ rows: [rows[0], rows[0]] })],
    ['unknown index', rows => ({ rows: [rows[0], { ...rows[1], index: -1 }] })],
    ['string index', rows => ({ rows: [rows[0], { ...rows[1], index: String(rows[1].index) }] })],
    ['blank code', rows => ({ rows: [rows[0], { ...rows[1], code: ' \n ' }] })],
    ['overlong code', rows => ({ rows: [rows[0], { ...rows[1], code: 'x'.repeat(65) }] })],
    ['non-string code', rows => ({ rows: [rows[0], { ...rows[1], code: 42 }] })],
  ];
  for (const [name, invalid] of badResponses) {
    await assert.rejects(generateLabels(['First', 'Second'], [], async (_instructions, input) =>
      invalid(classified(input.notes, () => greeting).rows)), undefined, name);
  }
});

test('requires complete, acyclic consolidation into known final names', async () => {
  const proposed = [silence, greeting, pickup];
  const badResponses = [
    ['missing proposed code', rows => rows.slice(1)],
    ['duplicate proposed code', rows => [rows[0], rows[0], rows[2]]],
    ['unknown destination', rows => [{ ...rows[0], keep: 'Invented' }, ...rows.slice(1)]],
    ['existing code as a source', rows => [...rows, { code: shared, keep: greeting }]],
    ['cycle', rows => [{ ...rows[0], keep: greeting }, { ...rows[1], keep: silence }, rows[2]]],
    ['chain', rows => [{ ...rows[0], keep: greeting }, { ...rows[1], keep: pickup }, rows[2]]],
  ];
  for (const [name, invalid] of badResponses) {
    await assert.rejects(generateLabels(['First', 'Second', 'Third'], [shared], async (_instructions, input) => {
      if (input.notes) return classified(input.notes, index => proposed[index]);
      return { rows: invalid(proposed.map(code => ({ code, keep: code }))) };
    }), undefined, name);
  }
});

test('propagates failure in a later batch or consolidation', async () => {
  const failed = new Error('Provider unavailable');
  let batches = 0;
  await assert.rejects(generateLabels(Array(26).fill('Observation'), [], async (_instructions, input) => {
    if (++batches === 2) throw failed;
    return classified(input.notes, () => greeting);
  }), error => error === failed);
  assert.equal(batches, 2);

  await assert.rejects(generateLabels(['First', 'Second'], [], async (_instructions, input) => {
    if (!input.notes) throw failed;
    return classified(input.notes, index => index ? greeting : silence);
  }), error => error === failed);
});

test('retries only the malformed batch or merge once', async () => {
  const notes = Array(26).fill('Observation');
  const attempts = [];
  const result = await generateLabels(notes, [shared], async (_instructions, input) => {
    const phase = input.notes?.length ?? 'merge';
    attempts.push(phase);
    if (phase === 25) return classified(input.notes, () => greeting);
    if (attempts.filter(step => step === phase).length === 1) return { rows: [] };
    if (phase === 1) return classified(input.notes, () => silence);
    return { rows: input.proposed.map(code => ({ code, keep: shared })) };
  });
  assert.deepEqual(attempts, [25, 1, 1, 'merge', 'merge']);
  assert.deepEqual(result, notes.map(() => shared));
});

test('distinguishes a stalled or disconnected response body from malformed model output', async t => {
  const problems = [
    [new DOMException('Timed out', 'TimeoutError'), /took too long/],
    [new TypeError('Connection closed'), /connection to OpenAI failed/],
  ];
  const fetch = t.mock.method(globalThis, 'fetch');
  const ask = codeModel('fixture-only-key', new AbortController().signal);
  for (const [failure, message] of problems) {
    fetch.mock.mockImplementation(async () => new Response(new ReadableStream({
      start(controller) { controller.error(failure); },
    })));
    await assert.rejects(ask('Group notes.', { notes: [] }, {}), message);
  }
});

test('says which key to check when OpenAI rejects it', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }));
  await assert.rejects(codeModel('fixture-only-key', new AbortController().signal)('Group notes.', { notes: [] }, {}),
    /rejected your key.*\.local\/\.env\.local.*shell/);
});

test('reports provider refusal without retrying it', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal' }] }],
  }));
  await assert.rejects(generateLabels(['Observation'], [], codeModel('fixture-only-key', new AbortController().signal)),
    /OpenAI declined/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('the Ultrafast AI setting picks the service tier', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"rows":[]}' }] }],
  }));
  const signal = new AbortController().signal;
  await codeModel('fixture-only-key', signal)('Group notes.', { notes: [] }, {});
  await codeModel('fixture-only-key', signal, undefined, false)('Group notes.', { notes: [] }, {});
  assert.deepEqual(fetch.mock.calls.map(call => JSON.parse(call.arguments[1].body).service_tier ?? null),
    ['ultrafast', null]);
});

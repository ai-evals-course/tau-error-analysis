import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { backendDefaults, buildGreeting, defaults, prepareSession } from '../playground/agent.mjs';
import { captureNames } from '../shared/trace.mjs';

// One tau call and three tau text conversations, in the layout generate/publish.py writes.
export const tau = {
  voice: '7a000000-9240-4000-8000-000000000001',
  retail: '7a000000-9240-4000-8000-000000000002',
  refund: '7a000000-9240-4000-8000-000000000003',
  airline: '7a000000-9240-4000-8000-000000000004',
};

export const calls = {
  delegated: 'ca113000-9240-4000-8000-000000000001',
  plain: 'ca113000-9240-4000-8000-000000000002',
  incomplete: 'ca113000-9240-4000-8000-000000000003',
};

const turns = [
  [350, 1180, 'Microphone', 'I’m looking for a daypack under sixty dollars.'],
  [1260, 2140, 'GPT-Live', 'Sure. Is it for commuting or hiking?'],
  [2240, 2980, 'Microphone', 'Hiking. Can you check the catalog and look up the local trail conditions?'],
  [3000, 3580, 'GPT-Live', 'I’ll check both.'],
  [4180, 4900, 'Microphone', 'Something around eighteen liters is fine.'],
  [5280, 6080, 'GPT-Live', 'The Daybreak 18 L is $49. The main trail is open.'],
  [6200, 6750, 'Microphone', 'How much does it hold?'],
  [6780, 7360, 'GPT-Live', 'Eighteen liters. Enough for water, a layer, and lunch.'],
  [7470, 7990, 'Microphone', 'What about the ridge trail?'],
  [8080, 8610, 'GPT-Live', 'Let me check the ridge specifically.'],
  [9110, 9760, 'GPT-Live', 'I couldn’t verify that trail. The main route is the one I can confirm.'],
  [9940, 10700, 'Microphone', 'The main route works. Thanks.'],
  [10860, 11920, 'GPT-Live', 'Have a good hike.'],
];

const delegation = (id) => ({ type: 'session.delegation.created', delegation: { id, target: 'responses' } });
const result = (id, type, fields = {}) => ({ type: 'response.event', delegation_id: id, event: { type, ...fields } });
const tool = { type: 'function_call', id: 'catalog', call_id: 'find-pack', name: 'search_catalog' };
const delegationEvents = [
  [3600, delegation('lookup')],
  [3620, result('lookup', 'response.created')],
  [3810, result('lookup', 'response.web_search_call.searching', { item_id: 'web-trails' })],
  [4100, result('lookup', 'response.output_item.done', { item: {
    type: 'web_search_call', id: 'web-trails', status: 'completed', action: { query: 'main trail current conditions' },
  } })],
  [4210, result('lookup', 'response.output_item.added', { item: tool })],
  [4450, result('lookup', 'response.output_item.done', { item: {
    ...tool, arguments: JSON.stringify({ category: 'backpack', max_price: 60 }),
  } })],
  [4630, { type: 'response.item.create', delegation_id: 'lookup', tool: 'search_catalog', item: {
    type: 'function_call_output', call_id: 'find-pack', output: JSON.stringify({ matches: [{ name: 'Daybreak 18 L', price: 49 }] }),
  } }, 'backend.event'],
  [4770, { type: 'backend.web_search.results', delegation_id: 'lookup', results: [
    { id: 'web-trails', sources: [{ url: 'https://example.com/trail-status', title: 'Main trail status' }] },
  ] }, 'backend.event'],
  [5000, result('lookup', 'response.output_text.done', { text: 'The Daybreak 18 L costs $49 and the main trail is open.' })],
  [5140, result('lookup', 'response.completed')],
  [8700, delegation('ridge')],
  [8730, result('ridge', 'response.created')],
  [8890, result('ridge', 'response.failed', { response: { error: { message: 'The trail status lookup timed out.' } } })],
];

const catalogDecisions = [
  [1001, 350, 0.82], [2750, 2240, 0.88], [3000, 350, 0.21], [10500, 9940, 0.26],
].map(([time, source, probability]) => [time, {
  type: 'decision.event',
  delegation_id: null,
  source_event_type: 'session.input_transcript.delta',
  source_event_id: `transcript-${source}`,
  event: { type: 'decision.completed', decision: { answers: [{ type: 'predicate', name: 'catalog_ready', probability }] } },
}]);

function lineFile(path, rows) {
  return writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

async function writeCall(root, kind, date) {
  const id = calls[kind];
  const folder = join(root, 'captures', id);
  const { trace, events } = captureNames(id);
  await mkdir(folder, { recursive: true });
  const delegated = kind === 'delegated';
  const { session, editor } = prepareSession({
    ...defaults,
    greeting: delegated ? 'Hi! What can I help you find?' : '',
    context: delegated ? 'The caller is comparing gear for a day hike.' : '',
    backend: { ...backendDefaults, enabled: delegated },
    catalogTrigger: delegated,
    catalogTriggerThreshold: 0.85,
  });
  const program = delegated ? turns : turns.slice(0, 2);
  const segments = program.map(([startMs, endMs, track, text]) =>
    ({ event: 'transcript.segment', traceId: id, track, startMs, endMs, text }));
  const rows = [];
  if (kind !== 'incomplete') {
    rows.push({ event: 'session.setup', traceId: id, session, editor, openingGreeting: buildGreeting(editor.settings.greeting) });
    for (const [track, suffix, startMs] of [['Microphone', 'microphone', 0], ['GPT-Live', 'gpt-live', 1200]]) {
      const filename = `${id}-${suffix}.ogg`;
      // The same public speech clip stands in for both tracks. The UI fixture controls the timeline.
      await copyFile(new URL('./jfk.ogg', import.meta.url), join(folder, filename));
      rows.push({ event: 'audio.track', traceId: id, track, startMs, filename });
    }
    const traffic = [
      [80, { type: 'session.started', session }],
      ...program.map(([startMs, endMs, track, text]) => [startMs + 50, {
        type: `session.${track === 'Microphone' ? 'input' : 'output'}_transcript.delta`,
        event_id: `transcript-${startMs}`,
        start_ms: startMs - 80, end_ms: endMs - 80, delta: text,
      }]),
      ...(delegated ? [...delegationEvents, ...catalogDecisions] : []),
      [12150, { type: 'session.close' }, 'data_channel.sent'],
      [12200, { type: 'session.closed' }],
    ];
    await lineFile(join(folder, events), traffic.sort((a, b) => a[0] - b[0]).map(
      ([elapsedMs, payload, event = 'data_channel.received']) => ({ event, traceId: id, elapsedMs, payload })));
  }
  await lineFile(join(folder, trace), [...rows, ...segments]);
  await utimes(join(folder, trace), date, date);
}

const script = {
  domain: 'retail', reason_for_call: 'You want to exchange your kettle for a cheaper one.',
  known_info: 'You are Ana Silva in zip code 60610.', unknown_info: 'You do not remember your email address.',
  task_instructions: 'You are brief.',
};
const order = { order_id: '#W1001', status: 'delivered', items: [{ name: 'Kettle', price: 54.04 }] };
const grade = {
  reward: 0, db_check: { db_match: false }, nl_assertions: [
    { nl_assertion: 'Agent should tell the user the refund is $54.04.', met: false, justification: 'The agent never gave the amount.' }],
  communicate_checks: null, action_checks: [
    { action: { name: 'get_order_details', arguments: { order_id: '#W1001' } }, action_match: true, tool_type: 'read' },
    { action: { name: 'exchange_delivered_order_items', arguments: { order_id: '#W1001' } }, action_match: false, tool_type: 'write' }],
};

async function writeDataset(root) {
  const id = tau.voice;
  const folder = join(root, 'voice', id);
  const { trace, events } = captureNames(id);
  await mkdir(folder, { recursive: true });
  await mkdir(join(root, 'text'), { recursive: true });
  await copyFile(new URL('./stereo.m4a', import.meta.url), join(folder, 'call.m4a'));
  const call = [[200, 1100, 'GPT-Live', 'Hi, how can I help you today?'], [1500, 4200, 'Microphone', 'I want to exchange my kettle.'],
    [6200, 9000, 'GPT-Live', 'I found the order. The kettle was $54.04.']];
  await lineFile(join(folder, trace), [
    { event: 'session.setup', traceId: id, session: { model: 'gpt-live-1.2', instructions: 'Follow the retail policy.', audio: { output: { voice: 'marin' } } } },
    { event: 'audio.track', traceId: id, track: 'Microphone', speaker: 'Customer', filename: 'call.m4a', channel: 0, startMs: 0 },
    { event: 'audio.track', traceId: id, track: 'GPT-Live', speaker: 'Agent', filename: 'call.m4a', channel: 1, startMs: 0 },
    ...call.map(([startMs, endMs, track, text]) => ({ event: 'transcript.segment', traceId: id, track, startMs, endMs, text })),
  ]);
  const toolCall = { type: 'function_call', id: 'order', call_id: 'get-order', name: 'get_order_details', arguments: '{"order_id":"#W1001"}' };
  await lineFile(join(folder, events), [
    [40, { type: 'session.started', session: {} }], [4300, delegation('order')], [4310, result('order', 'response.created')],
    [4800, result('order', 'response.output_item.done', { item: toolCall })],
    [4900, { type: 'response.item.create', item: { type: 'function_call_output', call_id: 'get-order', output: JSON.stringify(order) } }, 'sent'],
    [5900, result('order', 'response.completed')],
  ].map(([elapsedMs, payload, direction = 'received']) => ({ event: 'data_channel.' + direction, traceId: id, elapsedMs, payload })));
  await lineFile(join(root, 'voice', 'metadata.jsonl'), [{
    id, task: 4, seconds: 11, turns: 3, opening: call[1][3], transcript: ' 5.0 TOOL     transfer_to_human_agents {}', customer_voice: 'meridian', agent_voice: 'marin', persona: 'You are brief.', script, store_bug: false,
    grade, audit: { customer_problems: [], agent_errors: ['Did not check stock'], realism_of_10: 8, agent_accent: 'consistent' },
  }]);

  const say = (role, content) => ({ role, content });
  const callTool = (id, name, args, result) => [
    { role: 'assistant', content: null, tool_calls: [{ id, name, arguments: args }] },
    { role: 'tool', id, content: typeof result === 'string' ? result : JSON.stringify(result) },
  ];
  const makeMessages = tools => [
    say('assistant', 'Hi! How can I help you today?'),
    say('user', 'I want to exchange my kettle for a cheaper one.'),
    ...tools.flat(),
    say('assistant', 'I found your order. I can exchange the kettle, and I can also offer free shipping.'),
    say('user', 'Yes, go ahead. How much do I get back?'),
    say('assistant', 'Your exchange is **done**. Here is your refund:\n\n| Item | Refund |\n| --- | --- |\n| Kettle | $14.04 |'),
  ];
  const singleTool = makeMessages([callTool('get-order', 'get_order_details', { order_id: '#W1001' }, order)]);
  const multiTool = [
    ...makeMessages([
      callTool('find-user', 'find_user_id_by_name_zip', { first_name: 'Yusuf', last_name: 'Rossi', zip: '19122' }, 'yusuf_rossi_9620'),
      callTool('get-order', 'get_order_details', { order_id: '#W1001' }, order),
      callTool('get-product', 'get_product_details', { product_id: 'P100' }, { name: 'Kettle', variants: [{ id: 'V1', price: 40 }] }),
    ]),
    say('user', 'Thanks! ###STOP###'),
  ];
  const transferTool = [...singleTool, ...callTool('transfer', 'transfer_to_human_agents', {}, 'Transfer successful'), say('user', '###TRANSFER###')];
  const text = (domain, runs) => writeFile(join(root, 'text', domain + '.json'), JSON.stringify({
    tasks: runs.map(([task]) => ({ id: String(task), user_scenario: { instructions: { ...script, domain } } })),
    simulations: runs.map(([task, id, messages]) => ({ id, task_id: String(task), messages, policy: '# ' + domain + ' policy\nDo not offer free shipping.', reward_info: id === tau.refund ? { ...grade, reward: 1 } : grade })),
  }));
  await Promise.all([
    // Retail task 0 is archived, so the app hides it.
    text('retail', [[0, 'archived', singleTool], [1, tau.retail, singleTool], [4, tau.refund, multiTool]]),
    text('airline', [[0, tau.airline, transferTool]]),
    writeFile(join(root, 'frustration.json'), JSON.stringify({ [tau.retail]: null, [tau.refund]: 'How much do I get back?' })),
    writeFile(join(root, 'tool-summaries.json'), JSON.stringify({
      [tau.voice]: { order: 'Order #W1001 is delivered with a $54.04 kettle.' },
      [tau.refund]: { 2: 'Found delivered order #W1001 with a $54.04 kettle, and a $40 replacement is in stock.' },
    })),
  ]);
}

export async function startFixtureLab({ preload, mode, dataset = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'voice-lab-ui-'));
  let server;
  const close = async () => {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  };
  try {
    await Promise.all(Object.keys(calls).map((kind, index) =>
      writeCall(directory, kind, new Date(Date.UTC(2026, 11, 24, 20 - index, 0)))));
    const datasetRoot = join(directory, 'dataset');
    if (dataset) await writeDataset(datasetRoot);
    const args = preload ? ['--import', preload] : [];
    args.push(fileURLToPath(new URL('../server.mjs', import.meta.url)));
    if (mode) args.push(mode);
    server = spawn(process.execPath, args, {
      cwd: directory, env: { ...process.env, PORT: '0', OPENAI_API_KEY: '', LOCAL_DIR: directory, DATASET_DIR: datasetRoot }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    const listening = new Promise((resolve, reject) => {
      let output = '';
      server.once('error', reject);
      server.once('exit', () => reject(new Error(output.trim() || 'The fixture server exited.')));
      server.stderr.on('data', chunk => {
        output += chunk;
        const origin = output.match(/http:\/\/localhost:\d+/)?.[0];
        if (origin) resolve(origin);
      });
    });
    const origin = await Promise.race([listening, delay(6000, undefined, { ref: false }).then(() => {
      throw new Error('The fixture server did not start.');
    })]);
    return { origin, directory, close };
  } catch (error) {
    await close();
    throw error;
  }
}

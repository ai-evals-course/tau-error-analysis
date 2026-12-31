#!/usr/bin/env node
// Ask a model, once per conversation, whether the customer got frustrated.
// Writes { conversation id: the customer's words, or null } to app/shared/frustration.json.
// Usage: node generate/detect_frustration.mjs [--model MODEL] [--out FILE]
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { datasetFolder } from '../app/shared/dataset.mjs';
import { getKey } from '../app/shared/storage.mjs';
import { cleanMessages } from '../app/shared/traces.mjs';
import { ask, runPool } from './openai.mjs';

const { values } = parseArgs({ options: {
  model: { type: 'string', default: 'gpt-6.1-terra' },
  out: { type: 'string', default: 'app/shared/frustration.json' },
} });

const instructions = `You read a conversation between a customer and a customer service agent. Decide whether the customer shows frustration.

Frustrated means the customer's own words show annoyance, anger or real unhappiness about the product, the order, a policy, or how the agent is handling things. It counts if it is brief, if the customer was already upset when they got in touch, or if they say outright that they are frustrated or unhappy, whatever the cause.

These alone are not frustration:
- A calm reason for a request, such as "it doesn't work very well" or "it's too small", even if the product was faulty.
- Mild regret or surprise, such as "that's a bummer", "that's unfortunate", "it costs more than I thought" or "that's too much for me".
- Being in a hurry, brief, or private.
- Being sad, stressed, shy, nervous or pessimistic about something in their own life.
- Asking again, asking for an exception, asking for a human, or correcting the agent, when the words stay calm.
- Jokes, changes of mind, hesitation, or a lone [sigh].

If the customer is frustrated, quote the customer's words that show it best. Copy one short passage exactly. Otherwise return an empty quote.`;

const schema = {
  type: 'object', additionalProperties: false, required: ['quote', 'frustrated'],
  properties: { quote: { type: 'string' }, frustrated: { type: 'boolean' } },
};

async function loadConversations() {
  const read = path => readFile(join(datasetFolder(), path), 'utf8');
  const text = (await Promise.all(['retail', 'airline'].map(name => read(`text/${name}.json`)))).flatMap(raw =>
    JSON.parse(raw).simulations.map(({ id, messages }) => ({ id, lines: cleanMessages(messages)
      .filter(({ role, content }) => role !== 'tool' && content)
      .map(({ role, content }) => (role === 'user' ? 'CUSTOMER: ' : 'AGENT: ') + content) })));
  const voice = (await read('voice/metadata.jsonl')).trim().split('\n').map(line => JSON.parse(line)).map(({ id, transcript }) => ({
    id, lines: transcript.split('\n').map(line => /^ *[\d.]+ (CUSTOMER|AGENT) +(.*)$/.exec(line)).filter(Boolean).map(([, who, words]) => who + ': ' + words),
  }));
  return [...text, ...voice];
}

const key = await getKey();
if (!key) throw new Error('Missing OPENAI_API_KEY in env or .local/.env.local.');
const conversations = await loadConversations();
const found = {};
await runPool(conversations, 16, async ({ id, lines }) => {
  const words = lines.filter(line => line.startsWith('CUSTOMER: ')).join('\n');
  for (let tries = 0; tries < 3; tries++) {
    const { quote, frustrated } = await ask({ key, model: values.model, effort: 'medium', instructions, input: lines.join('\n'), schema });
    if (frustrated && !(quote && words.includes(quote))) continue;
    found[id] = frustrated ? quote : null;
    return;
  }
  throw new Error('No exact quote for ' + id);
});
await writeFile(values.out, JSON.stringify(Object.fromEntries(Object.entries(found).sort()), null, 2) + '\n');
console.error(`${Object.values(found).filter(Boolean).length} of ${conversations.length} customers were frustrated.`);

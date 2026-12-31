// Stands in for OpenAI. A note's code is the text in {braces}. A code ending in "too" merges into the one without it.
import assert from 'node:assert/strict';
import { access, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const directory = process.env.LOCAL_DIR;
const fetchOriginal = globalThis.fetch;

globalThis.fetch = async (url, options) => {
  if (url !== 'https://api.openai.com/v1/responses') return fetchOriginal(url, options);
  const request = JSON.parse(options.body);
  assert.equal(request.store, false);
  assert.equal(request.text.format.strict, true);
  const input = JSON.parse(request.input);
  const schemaName = request.text.format.name;
  if (schemaName === 'trace_proposals') {
    await appendFile(join(directory, 'proposal-inputs.jsonl'), JSON.stringify({ ...input, tier: request.service_tier ?? null, instructions: request.instructions }) + '\n');
    // Suggest a note on traces that mention free shipping or a kettle when the user wrote a matching note.
    const notes = (input.userNotes ?? []).map(n => n.text).join(' ');
    if (notes.includes('reject the key')) return new Response(null, { status: 401 });
    const proposals = [];
    if (notes.includes('free shipping') && /free shipping|kettle/i.test(input.conversation)) {
      proposals.push({
        evidence: 'The agent offered free shipping.', excuse: '', excuseStrength: 'none', confidence: 'high',
        text: 'Offered extra perk without checking policy.',
        message: input.kind === 'text' ? 8 : null,
        atSec: input.kind === 'voice' ? 4 : null,
        quote: input.kind === 'text' ? 'offer free shipping' : 'kettle',
      });
    }
    return Response.json({ status: 'completed', output: [{
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify({ proposals }) }],
    }] });
  }
  await appendFile(join(directory, 'model-inputs.jsonl'), JSON.stringify({ ...input, model: request.model, instructions: request.instructions }) + '\n');

  if (input.notes?.some(note => note.text.includes('[pause]'))) {
    while (!await access(join(directory, 'release-model')).then(() => true, () => false)) {
      await delay(20, undefined, { signal: options.signal });
    }
  }
  if (input.notes?.some(note => note.text.includes('force failure'))) return new Response(null, { status: 429 });

  const instead = new Map([...request.instructions.matchAll(/^Use "(.+)" instead of "(.+)"\.$/gm)].map(([, use, old]) => [old, use]));
  const rows = input.notes
    ? input.notes.map(({ index, text }) => {
      const name = /\{(.+?)\}/.exec(text)?.[1] ?? 'Missing confirmation';
      return { index, code: instead.get(name) ?? name };
    })
    : input.proposed.map(code => {
      const same = code.replace(/ too$/, '');
      return { code, keep: [...input.existing, ...input.proposed].includes(same) ? same : code };
    });
  return Response.json({ status: 'completed', output: [{
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify({ rows }) }],
  }] });
};

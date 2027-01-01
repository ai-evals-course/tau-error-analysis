// Stands in for OpenAI. A note's code is the text in {braces}. A code ending in "too" merges into the one without it.
import assert from 'node:assert/strict';
import { access, appendFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const directory = process.env.LOCAL_DIR;
const fetchOriginal = globalThis.fetch;
const shippingMatch = input => input.userNotes.some(note => note.text.includes('free shipping')) && /free shipping|kettle/i.test(input.conversation);
const shippingProposal = 'Offered extra perk without checking policy.';

async function waitForRelease(notes, signal) {
  if (!notes?.some(note => note.text.includes('[pause]'))) return;
  while (!await access(join(directory, 'release-model')).then(() => true, () => false)) {
    await delay(20, undefined, { signal });
  }
}

globalThis.fetch = async (url, options) => {
  if (url === 'https://api.openai.com/v1/decisions') {
    const request = JSON.parse(options.body);
    const input = JSON.parse(request.input);
    assert.equal(request.model, 'gpt-6-luna');
    const [{ type, name, instructions }] = request.questions;
    assert.deepEqual([type, name], ['predicate', 'same_failure']);
    await appendFile(join(directory, 'decision-inputs.jsonl'), JSON.stringify({ ...input, instructions }) + '\n');
    await waitForRelease(input.userNotes, options.signal);
    if (await rm(join(directory, 'fail-decision')).then(() => true, () => false)) return new Response(null, { status: 503 });
    const covered = [...input.existingOnTrace, ...input.dismissed].includes(shippingProposal);
    const probability = !shippingMatch(input) || covered ? 0.05 : instructions.includes('[below cutoff]') ? 0.64 : 0.65;
    return Response.json({ answers: [{ type, name, probability }] });
  }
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
    if (shippingMatch(input)) {
      proposals.push({
        evidence: 'The agent offered free shipping.', excuse: '', excuseStrength: 'none', confidence: 'high',
        text: shippingProposal,
        ...(request.text.format.schema.properties.proposals.items.properties.sourceIndex
          && { sourceIndex: input.userNotes.findIndex(note => note.text.includes('free shipping')) }),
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

  if (input.conversations) {
    const rows = input.conversations.flatMap(conversation => {
      const firstByIssue = new Map();
      return conversation.map(({ index, text }) => {
        const issue = /\[same ([^\]]+)\]/.exec(text)?.[1];
        if (issue && !firstByIssue.has(issue)) firstByIssue.set(issue, index);
        return { index, keep: firstByIssue.get(issue) ?? index };
      });
    });
    return Response.json({ status: 'completed', output: [{
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify({ rows }) }],
    }] });
  }

  await waitForRelease(input.notes, options.signal);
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

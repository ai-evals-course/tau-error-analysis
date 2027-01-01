import { traceJson } from '../shared/redact.mjs';
import { rejectedKey } from '../shared/storage.mjs';

export const defaultModel = 'gpt-6.2-sol';
export const defaultMatchCutoff = 65;
let ultrafastSupported = true;

export class InvalidModelOutput extends Error {
  constructor() {
    super('OpenAI returned structured output the app can’t use. Try again.');
  }
}

function connectionError(error, signal) {
  return new Error(signal.reason?.name === 'TimeoutError' || error.name === 'TimeoutError'
    ? 'OpenAI took too long to answer.' : 'The connection to OpenAI failed.');
}

async function requestOpenAI(path, { key, signal = AbortSignal.timeout(60_000), body }) {
  let response;
  try {
    response = await fetch('https://api.openai.com/v1/' + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    throw connectionError(error, signal);
  }
  if (response.status === 401) throw new Error(rejectedKey);
  return response;
}

export function objectSchema(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

// ultrafast follows the Ultrafast AI setting. An account without the tier falls back to standard speed.
export async function requestJson(options) {
  const { key, signal, model = defaultModel, ultrafast = true, instructions, input, schemaName, schema, maxOutputTokens = 4096 } = options;
  const fast = ultrafast && ultrafastSupported;
  const timeout = AbortSignal.timeout(60_000);
  const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const response = await requestOpenAI('responses', { key, signal: requestSignal, body: {
    model, instructions, input: traceJson(input, key), store: false, reasoning: { effort: 'low' },
    max_output_tokens: maxOutputTokens, ...(fast && { service_tier: 'ultrafast' }),
    text: { format: { type: 'json_schema', name: schemaName, strict: true, schema } },
  } });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    if (fast && [400, 403].includes(response.status) && /service_tier|ultrafast/i.test(text)) {
      ultrafastSupported = false;
      return requestJson(options);
    }
    throw new Error('OpenAI returned HTTP ' + response.status + '.');
  }
  let result;
  try {
    result = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('OpenAI returned an unreadable response.');
    throw connectionError(error, requestSignal);
  }
  if (result?.status !== 'completed') throw new Error('OpenAI did not finish its answer.');
  const output = Array.isArray(result.output) ? result.output : [];
  const blocks = output.filter(item => item.type === 'message' && item.role === 'assistant')
    .flatMap(item => item.content ?? []);
  if (blocks.some(block => block.type === 'refusal')) throw new Error('OpenAI declined the request.');
  try {
    const text = blocks.filter(block => block.type === 'output_text').map(block => block.text).join('');
    return JSON.parse(traceJson(JSON.parse(text), key));
  } catch {
    throw new InvalidModelOutput();
  }
}

export async function decideSimilarFailure({ key, input, instructions, cutoff = defaultMatchCutoff }) {
  const name = 'same_failure';
  const response = await requestOpenAI('decisions', { key, body: {
    model: 'gpt-6-luna',
    input: traceJson(input, key),
    questions: [{ type: 'predicate', name, instructions: JSON.parse(traceJson(instructions, key)) }],
  } });
  if (!response.ok) throw new Error('OpenAI Decisions returned HTTP ' + response.status + '.');
  const result = await response.json().catch(() => null);
  const answer = Array.isArray(result?.answers) && result.answers.find(entry => entry?.name === name);
  if (answer?.type === 'refusal') throw new Error('OpenAI declined the similarity check.');
  const probability = answer?.probability;
  if (answer?.type !== 'predicate' || !Number.isFinite(probability) || probability < 0 || probability > 1) {
    throw new Error('OpenAI returned an unreadable similarity decision.');
  }
  return probability >= cutoff / 100;
}

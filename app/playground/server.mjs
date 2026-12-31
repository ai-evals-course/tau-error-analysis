import { prepareSession, model } from './agent.mjs';
import { runBackend } from './backend.mjs';
import { saveCapture } from './save-capture.mjs';
import { json, readJson, startJsonLines } from '../shared/http.mjs';
import { getKey, rejectedKey } from '../shared/storage.mjs';
import { traceJson } from '../shared/redact.mjs';

const endpoint = 'https://api.openai.com/v1/live/sessions';

async function createSession(request, response) {
  const result = await readJson(request, 64 * 1024);
  if (result.error) return json(response, result.status, { error: result.error });
  const requestBody = result.body;
  const sdp = requestBody?.sdp;
  if (typeof sdp !== 'string' || !sdp.startsWith('v=0')) {
    return json(response, 400, { error: 'A browser SDP offer is required.' });
  }
  let prepared;
  try {
    prepared = prepareSession(requestBody.settings);
  } catch (error) {
    return json(response, 400, { error: error.message });
  }

  const write = startJsonLines(response);
  const send = (type, data) => write({ type, ...data });
  send('offer.received', { bytes: Buffer.byteLength(sdp) });
  const disconnect = new AbortController();
  response.on('close', () => {
    if (!response.writableFinished) disconnect.abort();
  });
  try {
    const key = await getKey();
    if (disconnect.signal.aborted) return;
    if (!key) {
      send('error', { message: 'Open Settings to set up the API key.' });
      return;
    }
    const { session, editor } = prepared;
    const body = { session, transport: { type: 'webrtc', sdp } };
    send('session.request', { method: 'POST', url: endpoint, ...JSON.parse(traceJson({ session, editor }, key)), transport: { type: 'webrtc' } });
    const upstream = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.any([disconnect.signal, AbortSignal.timeout(20_000)]),
    });
    if (!upstream.ok) {
      await upstream.body?.cancel();
      const tips = {
        403: ' Check that your project has GPT-Live access.',
        429: ' Check project limits and billing.',
      };
      throw new Error(upstream.status === 401 ? rejectedKey : `OpenAI returned HTTP ${upstream.status}.${tips[upstream.status] ?? ''}`);
    }
    const result = await upstream.json();
    if (typeof result?.session?.id !== 'string' || typeof result?.transport?.sdp !== 'string') {
      throw new Error('OpenAI returned an incomplete session response.');
    }
    send('session.answer', { status: upstream.status, id: result.session.id, sdp: result.transport.sdp });
    if (session.delegation) {
      await runBackend(result.session.id, session.delegation.responses, key, disconnect.signal, payload => {
        if (!disconnect.signal.aborted) send('backend.event', { payload: JSON.parse(traceJson(payload, key)) });
      });
    }
  } catch (error) {
    if (disconnect.signal.aborted) return;
    const message = error.name === 'TimeoutError' ? 'OpenAI took too long to answer.'
      : error instanceof TypeError ? 'The server could not reach OpenAI.'
      : error.message;
    send('error', { message });
  } finally {
    response.end();
  }
}

export const playgroundRoutes = new Map([
  ['POST /api/session', createSession],
  ['POST /api/capture', async (request, response) => {
    const { status, ...result } = await saveCapture(request, await getKey());
    json(response, status, result);
  }],
  ['GET /api/config', async (request, response) => {
    json(response, 200, { model, configured: Boolean(await getKey()) });
  }],
]);

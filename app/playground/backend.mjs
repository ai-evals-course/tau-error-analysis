import { randomUUID } from 'node:crypto';
import { catalogCategories, demoCatalog } from './agent.mjs';

function searchCatalog(raw) {
  const args = JSON.parse(raw);
  if (!args || !catalogCategories.includes(args.category) ||
      (args.max_price !== null && (!Number.isFinite(args.max_price) || args.max_price < 0))) {
    throw new Error('Invalid catalog arguments.');
  }
  return {
    currency: 'USD',
    matches: demoCatalog.filter(item => item.category === args.category &&
      (args.max_price === null || item.price <= args.max_price)),
  };
}

async function readSearchResults(responseId, key, signal) {
  const url = new URL(`https://api.openai.com/v1/responses/${encodeURIComponent(responseId)}`);
  url.searchParams.append('include[]', 'web_search_call.results');
  url.searchParams.append('include[]', 'web_search_call.action.sources');
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Search results could not be retrieved.');
  }
  const data = await response.json();
  return (data.output ?? []).filter(item => item.type === 'web_search_call').map(item => ({
    id: item.id, query: item.action?.query, queries: item.action?.queries,
    results: item.results, sources: item.action?.sources,
  }));
}

export async function runBackend(sessionId, config, key, signal, publish) {
  const url = `wss://api.openai.com/v1/live/sessions/${encodeURIComponent(sessionId)}/attach`;
  const canSearchCatalog = config.tools.some(tool => tool.name === 'search_catalog');
  const batches = new Map();
  const sent = new Set();
  const seen = new Set();
  const pending = new Set();
  let sessionClosed = false;

  function execute(event, socket) {
    if (event.type !== 'response.event' || !event.delegation_id || !event.event) return;
    if (event.event_id) {
      if (seen.has(event.event_id)) return;
      seen.add(event.event_id);
    }
    const id = event.delegation_id;
    const update = event.event;
    let batch = batches.get(id);
    if (update.type === 'response.created' || (!batch && ['response.output_item.added', 'response.output_item.done'].includes(update.type))) {
      // Attachment can replay output items without the earlier response.created.
      batch = { responseId: update.response?.id ?? update.response_id, tools: new Map(), incomplete: new Set(), indexes: new Set(), searched: false };
      batches.set(id, batch);
    }
    if (!batch || (batch.responseId && update.response_id && update.response_id !== batch.responseId)) return;
    if (['response.failed', 'response.incomplete', 'response.cancelled'].includes(update.type)) {
      batches.delete(id);
      return;
    }
    const item = update.item;
    if (update.type === 'response.output_item.added' && item?.type === 'function_call') {
      batch.incomplete.add(item.call_id);
    }
    if (update.type === 'response.output_item.done') {
      if (Number.isInteger(update.output_index)) batch.indexes.add(update.output_index);
      if (item?.type === 'web_search_call') batch.searched = true;
      if (item?.type === 'function_call' && item.call_id) {
        batch.incomplete.delete(item.call_id);
        if (!sent.has(item.call_id)) batch.tools.set(item.call_id, item);
      }
    }
    if (update.type !== 'response.completed' || (batch.responseId && update.response?.id !== batch.responseId)) return;
    batches.delete(id);

    const responseId = update.response?.id;
    if (batch.searched && responseId) {
      const task = readSearchResults(responseId, key, signal)
        .then(results => publish({ type: 'backend.web_search.results', delegation_id: id, response_id: responseId, results }))
        .catch(() => {
          if (!signal.aborted) publish({ type: 'backend.web_search.results', delegation_id: id, response_id: responseId, error: 'Search results could not be retrieved.' });
        })
        .finally(() => pending.delete(task));
      pending.add(task);
    }
    if (!batch.tools.size && !batch.incomplete.size) return;
    if (batch.incomplete.size || Math.max(...batch.indexes) + 1 !== batch.indexes.size) {
      publish({ type: 'backend.error', delegation_id: id, message: 'Received an incomplete tool-call batch.' });
      return;
    }
    for (const [callId, call] of batch.tools) {
      let result;
      try {
        if (!canSearchCatalog || call.name !== 'search_catalog') throw new Error();
        result = searchCatalog(call.arguments);
      } catch {
        result = { error: 'The catalog tool could not process that request.' };
      }
      const command = {
        type: 'response.item.create', event_id: randomUUID(),
        item: { type: 'function_call_output', call_id: callId, output: JSON.stringify(result) },
      };
      socket.send(JSON.stringify(command));
      sent.add(callId);
      publish({ ...command, delegation_id: id, tool: call.name });
    }
    const command = { type: 'response.create', event_id: randomUUID() };
    socket.send(JSON.stringify(command));
    publish({ ...command, delegation_id: id });
  }

  for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
    const opened = await new Promise(resolve => {
      const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${key}` } });
      let opened = false;
      const listeners = new AbortController();
      const options = { signal: listeners.signal };
      const timeout = setTimeout(finish, 5000);
      function finish() {
        if (listeners.signal.aborted) return;
        listeners.abort();
        clearTimeout(timeout);
        signal.removeEventListener('abort', finish);
        resolve(opened);
        if (socket.readyState < WebSocket.CLOSING) socket.close();
      }
      signal.addEventListener('abort', finish, { once: true });
      socket.addEventListener('open', () => {
        opened = true;
        clearTimeout(timeout);
        publish({ type: 'backend.sideband', state: 'connected' });
      }, options);
      socket.addEventListener('error', finish, options);
      socket.addEventListener('close', finish, options);
      socket.addEventListener('message', ({ data }) => {
        try {
          const event = JSON.parse(data);
          if (event.type === 'session.closed') {
            sessionClosed = true;
            finish();
          } else if (event.type === 'error') {
            publish({ type: 'backend.error', message: event.error?.message ?? 'GPT-Live rejected a backend event.' });
          } else {
            execute(event, socket);
          }
        } catch {
          publish({ type: 'backend.error', message: 'Could not process a backend event.' });
        }
      }, options);
      if (signal.aborted) finish();
    });
    if (opened) {
      if (!sessionClosed && !signal.aborted) {
        publish({ type: 'backend.sideband', state: 'disconnected', message: 'App server lost its backend connection.' });
      }
      await Promise.allSettled(pending);
      return;
    }
    if (!signal.aborted && attempt < 2) await new Promise(resolve => setTimeout(resolve, 350));
  }
  if (!signal.aborted) {
    publish({ type: 'backend.sideband', state: 'unavailable', message: 'App server could not connect to the backend.' });
  }
}

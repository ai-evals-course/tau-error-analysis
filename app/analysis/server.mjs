import { findTrace, listTraces } from '../shared/traces.mjs';
import { json, readJson } from '../shared/http.mjs';
import { traceJson } from '../shared/redact.mjs';
import { getKey } from '../shared/storage.mjs';
import { isHighlight } from '../shared/text.mjs';
import { captureId, datasets } from '../shared/trace.mjs';
import { annotatedNotes, readAnalysis, serveCodes } from './codes.mjs';
import { reconcileTraceProposals, servePrompt, serveQueue } from './queue.mjs';
import { listReviews, loadReview, queueAnnotationOperation, writeStoredJson } from './store.mjs';

function validNotes(notes, { messages }) {
  if (!Array.isArray(notes) || notes.length > 100) return false;
  const ids = new Set();
  for (const note of notes) {
    if (typeof note?.id !== 'string' || !captureId.test(note.id) || ids.has(note.id)
      || typeof note.text !== 'string' || !note.text.trim() || note.text.length > 2000
      || (note.atMs != null && (messages || !Number.isSafeInteger(note.atMs) || note.atMs < 0))
      || (note.source != null && note.source !== 'suggested')
      || (note.highlight != null && !isHighlight(note.highlight, messages))) return false;
    ids.add(note.id);
  }
  return true;
}

const storedNote = ({ id, atMs, text, highlight, source }) => ({
  id, atMs: atMs ?? null, text: text.trim(), ...(source && { source }),
  ...(highlight && { highlight: { message: highlight.message, start: highlight.start, end: highlight.end, quote: highlight.quote } }),
});

function save(traceId, { revision, reviewed, notes }) {
  return queueAnnotationOperation(async () => {
    const trace = await findTrace(traceId);
    if (!trace) return { status: 404, error: 'Saved conversation not found.' };
    const current = await loadReview(traceId);
    if (revision !== current.revision) {
      return { status: 409, error: 'Notes changed in another tab. Check the latest version and try again.', current };
    }
    const key = await getKey();
    const record = {
      traceId, dataset: trace.dataset, reviewed, revision: revision + 1,
      notes: notes.map(storedNote),
    };
    return { status: 200, ...await writeStoredJson(traceId + '.json', record, key) };
  });
}

async function exportNotes(response) {
  const [reviews, traces, key] = await Promise.all([listReviews(), listTraces(), getKey()]);
  const analyses = await Promise.all(datasets.map(({ id }) => readAnalysis(id, { reviews, traces })));
  const rows = analyses.flatMap(analysis => {
    const { state, reviews } = analysis;
    const names = new Map(state.codes.map(code => [code.id, code.name]));
    const placements = new Map(annotatedNotes(analysis).map(note => [note.traceId + '/' + note.id, note]));
    return reviews.filter(review => review.reviewed || review.notes.length).map(({ traceId, dataset, trace, reviewed, notes }) => ({
      traceId, dataset, trace: trace?.title ?? null, reviewed,
      notes: notes.map(note => {
        const { code, by } = placements.get(traceId + '/' + note.id);
        return { ...note, code: names.get(code) ?? null, codedBy: by ?? null };
      }),
    }));
  });
  response.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Content-Disposition': 'attachment; filename="notes.jsonl"',
  });
  response.end(rows.map(row => traceJson(row, key) + '\n').join(''));
}

export async function serveAnnotations(request, response, path) {
  if (request.method === 'GET' && path === '/api/annotations') {
    const [traces, reviews] = await Promise.all([listTraces(), listReviews()]);
    const byId = new Map(reviews.map(review => [review.traceId, review]));
    return json(response, 200, traces.map(trace => {
      const { reviewed = false, notes = [] } = byId.get(trace.id) ?? {};
      return { ...trace, reviewed, noteCount: notes.length };
    }));
  }
  if (request.method === 'GET' && path === '/api/annotations/export') return exportNotes(response);
  if (path.startsWith('/api/annotations/codes/')) return serveCodes(request, response, path.slice('/api/annotations/codes/'.length));
  const prompt = /^\/api\/annotations\/(suggest|similar)-prompt$/.exec(path);
  if (prompt) return servePrompt(request, response, prompt[1]);
  if (path.startsWith('/api/annotations/queue/')) return serveQueue(request, response, path.slice('/api/annotations/queue/'.length));
  const id = path.slice('/api/annotations/'.length);
  const trace = await findTrace(id);
  if (!trace) {
    return json(response, 404, { error: 'Saved conversation not found.' });
  }
  if (request.method === 'GET') return json(response, 200, await loadReview(id));
  const { body, error, status } = await readJson(request, 1024 * 1024);
  if (error) return json(response, status, { error });
  if (!Number.isSafeInteger(body?.revision) || body.revision < 0 || typeof body.reviewed !== 'boolean'
    || !validNotes(body.notes, trace)) {
    return json(response, 400, { error: 'Invalid review or notes.' });
  }
  const { status: saved, ...result } = await save(id, body);
  if (saved === 200 && trace.dataset !== 'recordings') {
    await reconcileTraceProposals(trace.dataset, id, body.resolvedProposalId);
  }
  json(response, saved, result);
}

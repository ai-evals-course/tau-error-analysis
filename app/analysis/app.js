import { bindThemeToggle, get, readFlag, settingKeys, shownDatasets } from '../shared/preferences.mjs';
import { fetchSavedCall } from '../shared/review-data.mjs';
import { bindPlaybackKeys, createCallReview } from '../shared/review.mjs';
import { createTraceList } from '../shared/trace-list.mjs';
import { datasets } from '../shared/trace.mjs';
import { createConversation } from './conversation.js';
import { showDetails } from './details.js';
import { createFilters } from './filters.mjs';
import { changeQueue, createNotes, nextSuggestion, queueChanges, requestAnnotations } from './notes.js';

const navigation = document.querySelector('.review-navigation');
const layout = document.querySelector('.review-layout');
const status = get('review-status');
const callView = get('analysis-review');
const conversationView = get('conversation');
const suggest = get('suggest-notes');
const similar = get('find-similar');
const toast = get('toast');

let traces = [];
let selected;
let loaded = false;
let loadRequest;
let syncTimer;
let queueItems = [];
let searchingDataset;
let toastTimer;
// A suggestion the link points to. Suggestions load after the trace does.
let linkedSuggestion;

const review = createCallReview(callView, {
  layout: [document.querySelector('header'), navigation, get('trace-script')],
  onPosition: () => notes.showTime(),
});
const conversation = createConversation(conversationView, {
  onHighlight: highlight => notes.attach(highlight),
  onProblem: message => notes.showStatus(message),
  onNote: id => notes.reveal(id),
});
const notes = createNotes({
  playhead: () => review.seekable ? review.playheadMs : undefined,
  onPass: () => traceList.move(1),
  onReviewError: showToast,
  onJump(note) {
    if (note.highlight) conversation.jump(note.id);
    else if (note.atMs != null) review.seek(note.atMs);
  },
  onChange: (list, draft, proposals) => conversation.show(list, draft.highlight, draft.id ?? draft.resolvedProposalId, proposals),
  onSaved(record) {
    updateReview(selected, record);
    syncQueue();
  },
  async onProposal(action, { id, traceId }) {
    const before = queueItems;
    const { items } = await updateQueue(traceList.dataset, { action, ids: [id] });
    if (action !== 'accept') return;
    const record = await requestAnnotations('/' + traceId);
    updateReview(traceId, record);
    return { record, next: nextSuggestion(before, id, items) };
  },
  onNextProposal({ traceId, id }) {
    if (traceId === selected) history.replaceState(null, '', permalink(traceId, id));
    void showTrace(traceId, { note: id });
  },
});
const filters = createFilters(() => {
  traceList.render();
  showProgress();
});

async function updateQueue(dataset, body) {
  try {
    const queue = await changeQueue(dataset, body);
    applyQueue(dataset, queue);
    return queue;
  } catch (error) {
    if (error.current) applyQueue(dataset, error.current);
    throw error;
  }
}

suggest.addEventListener('click', () => {
  // aria-disabled keeps the hover text and keyboard focus that disabled would take away.
  if (suggest.getAttribute('aria-disabled') === 'true') {
    get('suggest-status').textContent = suggest.title;
    return;
  }
  searchingDataset = traceList.dataset;
  updateQueue(searchingDataset, { action: 'scan', ultrafast: readFlag(settingKeys.ultrafast) })
    .then(({ message = '' }) => showStatus(message), error => showStatus(error.message));
});

let everyTrace;
try {
  everyTrace = await requestAnnotations('');
} catch (error) {
  showStatus(error.message);
}
const names = shownDatasets().map(({ id }) => id);
const traceList = createTraceList({
  names,
  filters,
  narrowAt: 1080,
  urlFor: permalink,
  onSelect: id => void showTrace(id),
  onDataset(dataset, [first]) {
    if (first) void showTrace(first.id);
    else {
      showProgress();
      syncQueue();
    }
  },
});

function permalink(id, note) {
  if (!id) return location.pathname;
  const query = new URLSearchParams({ session: id });
  if (note) query.set('note', note);
  return location.pathname + '?' + query;
}

function showStatus(message) {
  status.textContent = message;
  status.hidden = !message;
}

function showToast(message) {
  toast.textContent = message;
  toast.togglePopover(true);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.hidePopover(), 10_000);
}

function showProgress() {
  get('previous').disabled = !traceList.neighbor(-1);
  get('next').disabled = !traceList.neighbor(1);
  const trace = traceList.find(selected);
  similar.hidden = !trace?.noteCount || trace.dataset === 'recordings';
  // Progress counts the whole dataset, so it agrees with the open trace even when filters hide it.
  const all = traces.filter(trace => trace.dataset === traceList.dataset);
  get('review-progress').textContent = all.filter(trace => trace.reviewed).length + ' of ' + all.length + ' reviewed';
}

function updateReview(id, { reviewed, notes: { length: noteCount } }) {
  const trace = traceList.find(id);
  if (!trace || (trace.reviewed === reviewed && trace.noteCount === noteCount)) return;
  traceList.update(id, { reviewed, noteCount });
  showProgress();
}

function restore() {
  const query = new URLSearchParams(location.search);
  const order = [query.get('dataset'), ...names].filter(id => names.includes(id));
  const first = order.flatMap(id => traces.filter(trace => trace.dataset === id))[0];
  // Settings may have just hidden the dataset of the trace this page goes back to.
  const hidden = (everyTrace ?? []).some(trace => trace.id === query.get('session') && !names.includes(trace.dataset));
  return showTrace((!hidden && query.get('session')) || first?.id, { replace: true, note: query.get('note') });
}

function applyQueue(dataset, { items, run, hasKey, notes: noteTotal, newNotes }) {
  if (dataset !== traceList.dataset) return;
  queueItems = items;
  const byTrace = Map.groupBy(items, item => item.traceId);
  let changed = false;
  for (const trace of traces) {
    if (trace.dataset !== dataset) continue;
    const count = byTrace.get(trace.id)?.length ?? 0;
    if ((trace.suggestedCount ?? 0) !== count) { trace.suggestedCount = count; changed = true; }
  }
  if (changed) { traceList.render(); showProgress(); }
  if (loaded) {
    notes.setProposals(byTrace.get(selected) ?? []);
    if (linkedSuggestion) notes.jumpTo(linkedSuggestion);
    linkedSuggestion = undefined;
  }
  get('suggest-row').hidden = !noteTotal && !run?.active;
  suggest.hidden = Boolean(run?.active);
  suggest.setAttribute('aria-disabled', String(!hasKey || !newNotes));
  suggest.title = !hasKey ? 'Suggesting notes needs an OpenAI key. See the README.'
    : newNotes ? 'Find problems based on your annotations so far' : 'Write another note to search again.';
  get('suggest-status').textContent = run?.active ? `Checking ${run.scanned} of ${run.total}…` : run?.failed ? run.failed + ' failed.' : '';
  get('suggest-status').title = run?.failed ? run.error : '';
  if (searchingDataset === dataset && !run?.active) {
    searchingDataset = undefined;
    if (run?.failed) showToast(run.error);
  }
  if (run?.active) syncQueue(2500);
}

function syncQueue(delay = 0) {
  clearTimeout(syncTimer);
  const { dataset } = traceList;
  if (dataset === 'recordings') return;
  syncTimer = setTimeout(() => {
    requestAnnotations('/queue/' + dataset).then(queue => applyQueue(dataset, queue), error => showStatus(error.message));
  }, delay);
}

queueChanges.addEventListener('message', async event => {
  if (event.data !== traceList.dataset) return;
  syncQueue();
  if (!loaded || notes.saving) return;
  const id = selected;
  const record = await requestAnnotations('/' + id).catch(() => null);
  if (record && id === selected && notes.refresh(record)) updateReview(id, record);
});

async function showTrace(id, { replace = false, note } = {}) {
  if (notes.saving) {
    history.replaceState(null, '', permalink(selected));
    return;
  }
  if (id === selected && loaded) {
    if (note) notes.jumpTo(note);
    return;
  }
  loadRequest?.abort();
  notes.clear();
  selected = id;
  loaded = false;
  linkedSuggestion = undefined;
  history[replace ? 'replaceState' : 'pushState'](null, '', permalink(id, note));
  const trace = traces.find(trace => trace.id === id);
  traceList.select(id);
  if (trace) get('axial-codes').href = '/analysis/codes?' + new URLSearchParams({ dataset: trace.dataset });
  review.reset();
  layout.hidden = navigation.hidden = true;
  if (!trace) {
    showStatus(id ? 'Trace not found.' : 'There’s nothing to read yet. See the README for how to download the data.');
    return;
  }
  const { name, kind } = datasets.find(({ id }) => id === trace.dataset);
  get('trace-name').textContent = name + ' · ' + trace.title;
  navigation.hidden = false;
  showProgress();
  showStatus('Loading…');
  const request = loadRequest = new AbortController();
  try {
    const load = path => fetch(path, { signal: request.signal }).then(response => {
      if (!response.ok) throw new Error('Could not open that trace.');
      return response.json();
    });
    const [details, record, analysis, call] = await Promise.all([
      load('/api/traces/' + id),
      requestAnnotations('/' + id, { signal: request.signal }),
      requestAnnotations('/codes/' + trace.dataset, { signal: request.signal }),
      kind === 'voice' ? fetchSavedCall(id, request.signal) : undefined,
    ]);
    if (request.signal.aborted) return;
    loaded = true;
    layout.hidden = false;
    callView.hidden = kind !== 'voice';
    conversationView.hidden = kind !== 'text';
    showDetails(details);
    if (kind === 'voice') review.load(call, details.toolSummaries);
    else conversation.load(details);
    notes.load({ ...trace, kind }, record, analysis);
    updateReview(id, record);
    syncQueue();
    showStatus('');
    window.scrollTo(0, 0);
    if (note && !notes.jumpTo(note)) linkedSuggestion = note;
  } catch (error) {
    if (!request.signal.aborted) showStatus(error.message);
  }
}

bindThemeToggle(get('theme-toggle'), review.player.redraw);
bindPlaybackKeys(review.player, () => !layout.hidden && !callView.hidden);
get('previous').addEventListener('click', () => traceList.move(-1));
get('next').addEventListener('click', () => traceList.move(1));
get('notes-jump').addEventListener('click', () => get('notes-title').focus());
similar.addEventListener('click', async () => {
  if (!loaded || notes.saving) return;
  const draft = get('note-input');
  if (draft.value.trim()) {
    notes.showStatus('Save or clear your draft before finding similar failures.', true);
    draft.focus();
    return;
  }
  const { id, dataset } = traceList.find(selected);
  similar.disabled = true;
  try {
    const { message, items } = await changeQueue(dataset, { action: 'similar', ultrafast: readFlag(settingKeys.ultrafast) }, id);
    if (selected !== id) return;
    if (message && !items.length) notes.showStatus(message);
    else location.assign('/analysis/queue?' + new URLSearchParams({ dataset, similar: id }));
  } catch (error) {
    showToast(error.message);
  } finally {
    similar.disabled = false;
  }
});
window.addEventListener('popstate', () => void restore());
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

traces = (everyTrace ?? []).filter(trace => names.includes(trace.dataset));
traceList.show(traces);
if (everyTrace) await restore();

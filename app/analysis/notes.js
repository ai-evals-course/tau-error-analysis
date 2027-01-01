import { element, get, isTyping } from '../shared/preferences.mjs';
import { shownQuote } from '../shared/text.mjs';
import { formatTime } from '../shared/trace.mjs';

export async function requestAnnotations(path, { body, ...options } = {}) {
  const response = await fetch('/api/annotations' + path, body === undefined ? options
    : { ...options, headers: { 'Content-Type': 'application/json', ...options.headers }, body: JSON.stringify(body) });
  const result = await response.json();
  if (response.ok) return result;
  throw Object.assign(new Error(result.error || 'Could not read the notes.'), { current: result.current });
}

export const queuePath = (dataset, source) => '/queue/' + dataset + (source ? '?' + new URLSearchParams({ similar: source }) : '');
export const queueChanges = new BroadcastChannel('suggested-notes');
export async function changeQueue(dataset, body, source) {
  const queue = await requestAnnotations(queuePath(dataset, source), { method: 'POST', body });
  if (!queue.message) queueChanges.postMessage(dataset);
  return queue;
}

export function nextSuggestion(items, acceptedId, remaining) {
  const pending = new Set(remaining.map(item => item.id));
  const after = items.findIndex(item => item.id === acceptedId) + 1;
  return items.slice(after).find(item => pending.has(item.id)) ?? remaining[0];
}

export function withReviewKey(button, shortcut) {
  const key = element('kbd', 'review-key', shortcut);
  key.setAttribute('aria-hidden', 'true');
  button.append(key);
  button.setAttribute('aria-keyshortcuts', shortcut);
  return button;
}

export function bindReviewKey(key, buttonFor) {
  document.addEventListener('keydown', event => {
    if (event.key.toLowerCase() !== key || event.defaultPrevented || event.repeat || event.isComposing
      || event.altKey || event.ctrlKey || event.metaKey || isTyping(event.target)) return;
    const button = buttonFor(event.target);
    if (!button || button.disabled) return;
    event.preventDefault();
    button.click();
  });
}

export function submitNoteOnEnter(input) {
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (input.value.trim()) input.form.requestSubmit();
  });
}

export function createNotes({ playhead, onJump, onChange, onSaved, onProposal, onNextProposal, onPass, onReviewError }) {
  const form = get('note-form');
  const input = get('note-input');
  const attachTime = get('attach-time');
  const quote = get('draft-quote');
  const cancel = get('cancel-note');
  const submit = get('submit-note');
  const status = get('notes-status');
  const list = get('note-list');
  const proposedSection = get('proposed-section');
  const proposedList = get('proposed-list');
  const reviewAction = get('review-action');
  const drafts = new Map();
  let trace;
  let record;
  let active;
  let proposals = [];
  let codes = new Map();
  let draft = {};
  let saving = false;

  function showStatus(message, error = false) {
    status.textContent = message;
    status.hidden = !message;
    status.toggleAttribute('data-error', error);
  }

  function showTime() {
    const now = playhead();
    const label = draft.atMs != null ? formatTime(draft.atMs) + ' · Remove'
      : 'Attach time' + (now === undefined ? '' : ' ' + formatTime(now));
    if (attachTime.textContent !== label) attachTime.textContent = label;
  }

  function update() {
    const busy = saving || !record;
    const reviewed = Boolean(record?.reviewed);
    reviewAction.disabled = busy;
    reviewAction.textContent = reviewed ? 'Reopen' : 'Pass (P)';
    reviewAction.title = reviewed ? 'Mark this conversation unreviewed' : 'Mark as Reviewed and continue';
    if (reviewed) reviewAction.removeAttribute('aria-keyshortcuts');
    else reviewAction.setAttribute('aria-keyshortcuts', 'P');
    form.querySelector('fieldset').disabled = busy;
    submit.disabled = !input.value.trim();
    submit.textContent = draft.id || draft.resolvedProposalId ? 'Save note' : 'Add note';
    cancel.hidden = !draft.id && !draft.resolvedProposalId;
    attachTime.hidden = trace?.kind === 'text';
    attachTime.setAttribute('aria-pressed', String(draft.atMs != null));
    quote.hidden = !draft.highlight;
    quote.querySelector('q').textContent = shownQuote(draft.highlight?.quote ?? '');
    showTime();
    for (const row of rows()) {
      // The box holds the suggestion while the student edits it.
      row.hidden = row.dataset.id === draft.resolvedProposalId;
      for (const button of row.querySelectorAll('.note-actions button:not([data-note-time])')) button.disabled = busy;
    }
    proposedSection.hidden = proposals.every(item => item.id === draft.resolvedProposalId);
    onChange(record?.notes ?? [], draft, proposals);
  }

  function setDraft(value = {}) {
    input.value = value.text ?? '';
    draft = { id: value.id, atMs: value.atMs ?? undefined, highlight: value.highlight, resolvedProposalId: value.resolvedProposalId };
  }

  function keepDraft() {
    if (!trace) return;
    if (input.value.trim()) drafts.set(trace.id, { ...draft, text: input.value });
    else drafts.delete(trace.id);
  }

  function button(label, action, callback) {
    const node = element('button', 'header-link', label);
    node.type = 'button';
    node.dataset[action] = '';
    node.addEventListener('click', callback);
    return node;
  }

  const rows = () => [...list.children, ...proposedList.children];

  function mark(id) {
    active = id;
    for (const row of rows()) row.toggleAttribute('data-active', row.dataset.id === id);
  }

  function jump(note) {
    mark(note.id);
    if (!note.highlight && note.atMs == null) rows().find(row => row.dataset.id === note.id)?.scrollIntoView({ block: 'nearest' });
    onJump(note);
  }

  function edit(value, isOpen) {
    if (!isOpen && input.value.trim() && !confirm('Replace the unsaved note?')) return;
    setDraft(value);
    showStatus('');
    update();
    input.focus();
  }

  const noteButtons = note => [
    button('Edit', 'editNote', () => edit(note, draft.id === note.id)),
    button('Delete', 'deleteNote', () => {
      if (confirm('Delete this note?')) {
        void save({ notes: record.notes.filter(item => item.id !== note.id) }, draft.id === note.id);
      }
    }),
  ];
  const proposalButtons = item => [
    withReviewKey(button('Accept', 'acceptProposal', () => void handleProposal('accept', item)), 'A'),
    button('Edit', 'editProposal', () => edit({ ...item, id: undefined, resolvedProposalId: item.id })),
    button('Dismiss', 'dismissProposal', () => void handleProposal('dismiss', item)),
  ];

  function row(note, buttons) {
    const row = element('li');
    row.dataset.id = note.id;
    const text = element('p', 'note-text', note.text);
    if (note.source === 'suggested') text.append(' ', element('span', 'suggested-tag', 'Suggested'));
    const actions = element('div', 'note-actions');
    const quoted = note.highlight?.quote ?? note.quote;
    if (quoted) {
      if (note.highlight || note.atMs != null) {
        const words = button('', 'noteQuote', () => jump(note));
        words.className = 'note-quote';
        words.title = note.highlight ? 'Show these words' : 'Go to ' + formatTime(note.atMs);
        words.append(element('q', '', shownQuote(quoted)));
        row.append(words);
      } else {
        row.append(element('q', '', shownQuote(quoted)));
      }
    }
    if (note.atMs != null) {
      const time = button(formatTime(note.atMs), 'noteTime', () => jump(note));
      time.setAttribute('aria-label', 'Go to ' + formatTime(note.atMs));
      actions.append(time);
    } else if (!note.highlight && !proposals.includes(note)) {
      actions.append(element('span', 'note-scope', trace.kind === 'text' ? 'Whole conversation' : 'Whole call'));
    }
    actions.append(...buttons);
    row.append(text);
    const code = codes.get(note.id);
    if (code) {
      const link = element('a', 'note-code', code.name);
      link.href = '/analysis/codes?' + new URLSearchParams({ dataset: trace.dataset, code: code.id });
      link.title = 'All notes in this category';
      row.append(link);
    }
    row.append(actions);
    return row;
  }

  async function handleProposal(action, item) {
    if (!record || saving) return;
    saving = true;
    update();
    let next;
    try {
      const updated = await onProposal(action, item);
      if (updated) ({ record, next } = updated);
      showStatus(action === 'dismiss' ? 'Dismissed. ' : '');
      if (action === 'dismiss') status.append(button('Undo', 'undoDismiss', () => void handleProposal('restore', item)));
    } catch (error) {
      showStatus(error.message, true);
    } finally {
      saving = false;
      render();
      if (action === 'dismiss') status.querySelector('[data-undo-dismiss]')?.focus({ preventScroll: true });
      else if (action === 'restore') proposedList.querySelector(`[data-id="${item.id}"] [data-dismiss-proposal]`)?.focus({ preventScroll: true });
    }
    if (next) onNextProposal(next);
  }

  function render() {
    list.replaceChildren(...(record?.notes ?? []).map(note => row(note, noteButtons(note))));
    proposedList.replaceChildren(...proposals.map(item => row(item, proposalButtons(item))));
    mark(active);
    update();
  }

  async function save(changes, clearDraft = false) {
    if (!record || saving) return false;
    saving = true;
    update();
    showStatus('Saving…');
    try {
      record = await requestAnnotations('/' + trace.id, {
        method: 'PUT',
        body: {
          ...record, ...changes,
          // Only saving the edited suggestion resolves it. Passing while editing keeps it.
          ...(clearDraft && draft.resolvedProposalId && { resolvedProposalId: draft.resolvedProposalId }),
        },
      });
      if (trace.dataset !== 'recordings') queueChanges.postMessage(trace.dataset);
      if (clearDraft) {
        if (draft.resolvedProposalId) proposals = proposals.filter(item => item.id !== draft.resolvedProposalId);
        setDraft();
        drafts.delete(trace.id);
      }
      showStatus('');
      return true;
    } catch (error) {
      if (error.current) {
        record = error.current;
        if (!record.notes.some(note => note.id === draft.id)) draft.id = undefined;
      }
      showStatus(error.message, true);
      return false;
    } finally {
      saving = false;
      render();
      onSaved(record);
      if (clearDraft && !input.value) input.focus({ preventScroll: true });
    }
  }

  reviewAction.addEventListener('click', async () => {
    if (!record || saving) return;
    const reviewed = !record.reviewed;
    const saved = await save({ reviewed });
    if (!saved) onReviewError(status.textContent);
    else if (reviewed) onPass();
  });
  bindReviewKey('p', () => (record && !record.reviewed ? reviewAction : undefined));
  bindReviewKey('a', target => {
    const accept = '[data-accept-proposal]';
    return target.closest?.('#proposed-list li:not([hidden])')?.querySelector(accept)
      ?? proposedList.querySelector('li[data-active]:not([hidden]) ' + accept)
      ?? proposedList.querySelector('li:not([hidden]) ' + accept);
  });
  input.addEventListener('input', () => { submit.disabled = !input.value.trim(); });
  submitNoteOnEnter(input);
  // Highlighting moves the cursor here, so Copy has to copy the highlighted words.
  input.addEventListener('copy', event => {
    if (!draft.highlight || input.selectionStart !== input.selectionEnd) return;
    event.clipboardData.setData('text/plain', shownQuote(draft.highlight.quote));
    event.preventDefault();
  });
  attachTime.addEventListener('click', () => {
    const now = playhead();
    if (draft.atMs == null && now === undefined) {
      showStatus('Playback time is unavailable for this call.');
      return;
    }
    draft.atMs = draft.atMs == null ? now : undefined;
    showStatus('');
    update();
  });
  get('remove-quote').addEventListener('click', () => {
    draft.highlight = undefined;
    update();
    input.focus();
  });
  cancel.addEventListener('click', () => {
    setDraft();
    showStatus('');
    update();
    input.focus();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!record || !input.value.trim()) return;
    // An edited suggestion is still a suggestion, so it doesn't count as a new note of the student's own.
    const suggested = draft.resolvedProposalId || record.notes.find(item => item.id === draft.id)?.source === 'suggested';
    const note = { id: draft.id ?? crypto.randomUUID(), text: input.value.trim(), atMs: draft.atMs, highlight: draft.highlight, ...(suggested && { source: 'suggested' }) };
    void save({
      reviewed: record.reviewed || (!draft.id && !suggested),
      notes: draft.id ? record.notes.map(item => item.id === draft.id ? note : item) : [...record.notes, note],
    }, true);
  });
  window.addEventListener('beforeunload', event => {
    keepDraft();
    if (!saving && !drafts.size) return;
    event.preventDefault();
    event.returnValue = '';
  });

  return {
    showTime, showStatus,
    get saving() { return saving; },
    clear() {
      keepDraft();
      trace = record = active = undefined;
      proposals = [];
      setDraft();
      showStatus('');
      render();
    },
    load(nextTrace, nextRecord, analysis) {
      trace = nextTrace;
      record = nextRecord;
      const byId = new Map(analysis.codes.map(code => [code.id, code]));
      codes = new Map(analysis.notes.map(note => [note.id, byId.get(note.code)]));
      setDraft(drafts.get(trace.id));
      if (!record.notes.some(note => note.id === draft.id)) draft.id = undefined;
      render();
    },
    refresh(nextRecord) {
      if (!record || saving || nextRecord.revision <= record.revision) return false;
      record = nextRecord;
      if (!record.notes.some(note => note.id === draft.id)) draft.id = undefined;
      if (!proposals.some(item => item.id === draft.resolvedProposalId)) draft.resolvedProposalId = undefined;
      render();
      return true;
    },
    setProposals(nextProposals) {
      // A redraw moves keyboard focus, so skip it when nothing changed.
      if (JSON.stringify(nextProposals) === JSON.stringify(proposals)) return;
      proposals = nextProposals;
      render();
    },
    attach(highlight) {
      if (!record || saving) return;
      draft.highlight = highlight;
      showStatus('');
      update();
      input.focus({ preventScroll: true });
    },
    jumpTo(id) {
      const note = record?.notes.find(note => note.id === id) ?? proposals.find(item => item.id === id);
      if (note) {
        jump(note);
        rows().find(row => row.dataset.id === id)?.querySelector('[data-accept-proposal]')?.focus();
      }
      return note;
    },
    reveal(id) {
      mark(id);
      const row = rows().find(row => row.dataset.id === id);
      row?.scrollIntoView({ block: 'nearest' });
      row?.querySelector('[data-note-quote]')?.focus({ preventScroll: true });
    },
  };
}

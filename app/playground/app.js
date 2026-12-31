import { readJsonLines } from '../shared/json-lines.mjs';
import { backendDefaults, buildGreeting, defaults, forkSettings, prepareSession, presets, voiceGroups, voicePromptBoundary } from './agent.mjs';
import { captureCall } from './capture.mjs';
import { captureId } from '../shared/trace.mjs';
import { renderJson } from '../shared/traffic.mjs';
import { resolveCatalogTriggerThreshold } from '../shared/catalog-trigger.mjs';
import { agentPayload, fetchSavedCall, voiceLabel } from '../shared/review-data.mjs';
import { bindPlaybackKeys, createCallReview } from '../shared/review.mjs';
import { createTraceList } from '../shared/trace-list.mjs';
import { bindThemeToggle, readPreference } from '../shared/preferences.mjs';

const get = (id) => document.getElementById(id);

const start = get('start');
const startReview = get('start-review');
const confirmStart = get('confirm-start');
const stop = get('stop');
const testMode = new URLSearchParams(location.search).get('test') === '1';
const sendTestAudio = get('send-test-audio');
const testAudioFile = get('test-audio-file');
const testAudioError = get('test-audio-error');
sendTestAudio.hidden = !testMode;
const speaker = get('audio');
const settingsView = get('settings-view');
const settingsButton = get('open-settings');
const settingsBack = get('back-to-lab');
const keySetupLink = get('open-key-setup');
const apiKeyStatus = get('api-key-status');
let configCheck = 0;
let needsApiKey = false;
const connectionDetails = get('connection-details');
const connectionStatus = get('connection-status');
const steps = get('steps');
const savedSetupNote = get('saved-setup-note');
const timeline = get('trace-timeline');
const main = timeline.closest('main');
const forkSession = get('fork-session');
const captureStatus = get('capture-files');
const conversationTab = get('conversation-tab');
const customizeTab = get('customize-tab');
const backendTab = get('backend-tab');
const configurationTab = get('configuration-tab');
const tabs = [conversationTab, customizeTab, backendTab, configurationTab];
const settingsForm = get('agent-settings');
function selectTab(selected) {
  if (selected.hidden) return;
  if (selected !== customizeTab) stopVoicePreview();
  for (const tab of tabs) {
    const active = tab === selected;
    tab.tabIndex = active ? 0 : -1;
    tab.setAttribute('aria-selected', String(active));
    get(tab.getAttribute('aria-controls')).hidden = !active;
  }
}
function activateTab(tab) {
  selectTab(tab);
  if (savedTraceId) setSessionUrl(savedTraceId, tab);
}
for (const tab of tabs) {
  tab.addEventListener('click', () => activateTab(tab));
  tab.addEventListener('keydown', event => {
    const visible = tabs.filter(tab => !tab.hidden);
    const index = visible.indexOf(tab);
    const next = {
      ArrowLeft: visible[(index + visible.length - 1) % visible.length],
      ArrowRight: visible[(index + 1) % visible.length],
      Home: visible[0], End: visible.at(-1),
    }[event.key];
    if (!next) return;
    event.preventDefault();
    activateTab(next);
    next.focus();
  });
}

for (const [language, voices] of Object.entries(voiceGroups)) {
  const group = document.createElement('optgroup');
  group.label = language;
  for (const voice of voices.split(' ')) group.append(new Option(voiceLabel(voice), voice));
  get('agent-voice').append(group);
}
settingsForm.addEventListener('submit', event => event.preventDefault());
const draftPayload = get('draft-payload');
const backendForm = get('backend-settings');
const backendInstructions = get('backend-instructions');
const catalogTriggerToggle = get('catalog-trigger-enabled');
const catalogCutoff = get('catalog-trigger-cutoff');
let draftCutoff;
function restoreCutoffInput() {
  catalogCutoff.valueAsNumber = draftCutoff;
}
catalogCutoff.addEventListener('beforeinput', event => {
  if (event.data && /\D/.test(event.data)) {
    event.preventDefault();
    restoreCutoffInput();
  }
});
catalogCutoff.addEventListener('input', () => {
  const { value, validity, valueAsNumber } = catalogCutoff;
  // Keep the last valid cutoff while the field is being replaced.
  if (!value && !validity.badInput) return;
  if (validity.valid && /^\d{1,3}$/.test(value)) draftCutoff = valueAsNumber;
  else restoreCutoffInput();
});
catalogCutoff.addEventListener('blur', restoreCutoffInput);
backendForm.addEventListener('submit', event => event.preventDefault());
backendForm.addEventListener('input', updateDraft);
const voiceFields = Object.keys(defaults);
const defaultKey = 'voice-lab-default-configuration';
const builtInSettings = { ...defaults, backend: backendDefaults, catalogTrigger: false };
let savedDefault;
try {
  const stored = JSON.parse(readPreference(defaultKey));
  if (stored) savedDefault = validateDefault(stored);
} catch {
  // Fall back to the built-in settings if storage is unavailable or invalid.
}

function validateDefault(settings) {
  const { backend } = settings;
  if (voiceFields.some(field => typeof settings[field] !== 'string') ||
      Object.keys(backendDefaults).some(field => typeof backend?.[field] !== typeof backendDefaults[field])) {
    throw new Error('Invalid default configuration.');
  }
  prepareSession({ ...settings, backend: { ...backend, enabled: true } });
  return settings;
}

function currentSettings() {
  return {
    ...Object.fromEntries(voiceFields.map(field => [field, settingsForm.elements.namedItem(field).value])),
    catalogTrigger: catalogTriggerToggle.checked,
    catalogTriggerThreshold: draftCutoff / 100,
    backend: {
      enabled: get('backend-enabled').checked,
      webSearch: get('backend-web-search').checked,
      catalog: get('backend-catalog').checked,
      instructions: backendInstructions.value,
    },
  };
}

function applySettings(settings) {
  for (const field of voiceFields) settingsForm.elements.namedItem(field).value = settings[field];
  get('backend-enabled').checked = settings.backend.enabled;
  get('backend-web-search').checked = settings.backend.webSearch;
  get('backend-catalog').checked = settings.backend.catalog;
  backendInstructions.value = settings.backend.instructions;
  catalogTriggerToggle.checked = settings.catalogTrigger === true;
  draftCutoff = Math.round(resolveCatalogTriggerThreshold(settings.catalogTriggerThreshold) * 100);
  restoreCutoffInput();
  for (const field of Object.keys(presets)) syncPreset(field);
  updateDraft();
}

function usesDefaultSettings(settings) {
  const baseline = savedDefault ?? builtInSettings;
  return settings.catalogTrigger === (baseline.catalogTrigger ?? false) &&
    (!settings.catalogTrigger || settings.catalogTriggerThreshold === resolveCatalogTriggerThreshold(baseline.catalogTriggerThreshold)) &&
    voiceFields.every(field => settings[field] === baseline[field]) &&
    Object.keys(backendDefaults).every(field => settings.backend[field] === baseline.backend[field]);
}

const configMessages = document.querySelectorAll('[data-config-message]');
const defaultButtons = document.querySelectorAll('[data-save-default]');
const nextCallMessage = 'Changes apply to the next call.';
function setConfigLocked(locked) {
  for (const tab of [customizeTab, backendTab]) {
    tab.toggleAttribute('data-locked', locked);
    tab.title = locked ? 'Read-only during the call' : '';
  }
  for (const fields of document.querySelectorAll('.config-fields')) fields.disabled = locked;
  for (const button of defaultButtons) button.disabled = locked;
  for (const message of configMessages) {
    message.textContent = locked ? 'Configuration is locked for this call.' : nextCallMessage;
  }
}

for (const button of defaultButtons) {
  button.addEventListener('click', () => {
    if (start.disabled) return;
    let message;
    try {
      const settings = currentSettings();
      validateDefault(settings);
      localStorage.setItem(defaultKey, JSON.stringify(settings));
      savedDefault = settings;
      updateDraft();
      message = 'Saved as the default for new conversations.';
    } catch {
      message = 'Could not save this configuration as the default.';
    }
    for (const note of configMessages) note.textContent = message;
  });
}

const payloadFields = {
  voice: new Set([
    'session.audio', 'session.audio.output', 'session.audio.output.voice',
    'session.input', 'session.input.content', 'session.input.content.text',
    'openingGreeting', 'openingGreeting.content',
  ]),
  backend: new Set([
    'session.delegation', 'session.delegation.responses', 'session.delegation.responses.instructions',
    'session.delegation.responses.tools', 'session.delegation.responses.tools.type', 'session.delegation.responses.tools.name',
    'editor', 'editor.catalogTriggerThreshold',
  ]),
};

function draftScope(view, promptBoundary) {
  const voice = view === 'voice';
  return {
    fieldState(path) {
      if (path === 'session') return;
      if (path === 'session.instructions') return !voice || promptBoundary > 0 ? 'highlight' : 'muted';
      if (path === 'session.triggers' || path.startsWith('session.triggers.')) return voice ? 'muted' : 'highlight';
      const field = path.replace(/\.\d+(?=\.|$)/g, '');
      return payloadFields[view].has(field) ? 'highlight' : 'muted';
    },
    splitString(path, text) {
      if (path !== 'session.instructions') return;
      return [
        { text: text.slice(0, promptBoundary), state: voice ? 'highlight' : 'muted' },
        { text: text.slice(promptBoundary), state: voice ? 'muted' : 'highlight' },
      ];
    },
  };
}

function updateDraft() {
  const settings = currentSettings();
  for (const message of configMessages) message.textContent = nextCallMessage;
  const { session, editor } = prepareSession(settings);
  const enabled = Boolean(session.delegation);
  const payload = agentPayload({
    session,
    editor,
    transport: { type: 'webrtc', sdp: '<browser SDP offer added at connection>' },
    openingGreeting: buildGreeting(settings.greeting),
  });
  const promptBoundary = voicePromptBoundary(payload.session.instructions);
  renderJson(draftPayload, payload, '', draftScope('voice', promptBoundary));
  renderJson(get('backend-payload'), payload, '', draftScope('backend', promptBoundary));
  get('backend-options').disabled = !enabled;
  get('catalog-payload-note').hidden = !settings.catalogTrigger;
  get('backend-payload-note').hidden = settings.catalogTrigger;
  const badge = get('backend-badge');
  badge.textContent = enabled ? 'Responses on' : 'Responses off';
  badge.dataset.enabled = String(enabled);
}

const savedSectionLabels = new Map([
  ['editor.catalogTriggerThreshold', 'Decision cutoff'],
  ['session.model', 'Model'],
  ['session.audio', 'Audio'],
  ['session.audio.output.voice', 'Voice'],
  ['session.instructions', 'System prompt'],
  ['session.input', 'Starting context'],
  ['session.delegation', 'Backend'],
  ['session.delegation.responses.tools', 'Tools'],
  ['session.triggers', 'Catalog trigger'],
  ['openingGreeting', 'Opening greeting'],
]);

function renderSavedConfiguration(setup) {
  const payload = get('saved-config-payload');
  const sections = get('saved-config-sections');
  sections.replaceChildren();
  sections.hidden = true;
  payload.hidden = !setup;
  get('saved-config-empty').hidden = Boolean(setup);
  if (!setup) {
    payload.replaceChildren();
    return;
  }
  let selected;
  let highlighted;
  renderJson(payload, agentPayload(setup), '', {
    onKey(path, target, value) {
      const label = savedSectionLabels.get(path);
      if (!label || value == null || (path === 'session.audio' && value.output?.voice)) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.setAttribute('aria-controls', payload.id);
      button.setAttribute('aria-pressed', 'false');
      button.addEventListener('click', () => {
        selected?.setAttribute('aria-pressed', 'false');
        highlighted?.classList.remove('json-highlight');
        selected = button;
        highlighted = target;
        button.setAttribute('aria-pressed', 'true');
        target.classList.add('json-highlight');
        payload.scrollTop += target.getBoundingClientRect().top - payload.getBoundingClientRect().top - 8;
      });
      sections.append(button);
    },
  });
  sections.hidden = !sections.childElementCount;
  payload.scrollTop = 0;
}
settingsForm.addEventListener('input', updateDraft);

function syncPreset(field) {
  const choices = presets[field];
  const value = settingsForm.elements.namedItem(field).value;
  get(`${field}-preset`).value = Object.keys(choices).find(name => choices[name] === value) ?? (value.trim() ? 'custom' : '');
}

for (const [field, choices] of Object.entries(presets)) {
  const select = get(`${field}-preset`);
  const text = settingsForm.elements.namedItem(field);
  for (const name of Object.keys(choices)) select.add(new Option(name), select.lastElementChild);
  syncPreset(field);
  select.addEventListener('change', () => {
    text.value = choices[select.value] ?? '';
    updateDraft();
  });
  text.addEventListener('input', () => syncPreset(field));
}

applySettings(savedDefault ?? builtInSettings);

const stages = [
  ['microphone', testMode ? 'Test audio input' : 'Microphone access', 'Browser'],
  ['media', 'Audio tracks and data channel', 'Browser'],
  ['offer', 'SDP offer', 'Browser'],
  ['submit', 'Send offer to app server', 'Browser → Server'],
  ['request', 'Create GPT-Live session', 'Server → OpenAI'],
  ['answer', 'Return SDP answer', 'OpenAI → Server → Browser'],
  ['apply', 'Apply remote description', 'Browser'],
  ['ready', 'Open event channel and start session', 'OpenAI → Browser'],
];
const rows = new Map(stages.map(([id, title, route]) => {
  const row = document.createElement('li');
  row.className = 'step';
  row.innerHTML = `
    <span class="step-icon" aria-hidden="true"></span>
    <div>
      <div class="step-title"><strong>${title}</strong><span>${route}</span></div>
      <p></p>
      <details hidden><summary></summary><pre tabindex="0"></pre></details>
    </div>`;
  steps.append(row);
  return [id, row];
}));
const markers = { waiting: '○', running: '◉', done: '✓', error: '!', cancelled: '○' };
let call;
let captureUrls = [];
let savedTraceId;
let historyRequest;
const newConversation = get('new-conversation');
let deletingHistory = false;
let historyRefresh = 0;
function sessionUrl(id, tab) {
  const url = new URL(location.href);
  url.searchParams.delete('page');
  if (id) url.searchParams.set('session', id);
  else url.searchParams.delete('session');
  if (id && tab === configurationTab) url.searchParams.set('view', 'configuration');
  else url.searchParams.delete('view');
  return url;
}

function setSessionUrl(id, tab = conversationTab, replace = false) {
  const url = sessionUrl(id, tab);
  if (url.href !== location.href) history[replace ? 'replaceState' : 'pushState'](null, '', url);
  renderSettingsPage(false);
}

function renderSettingsPage(open) {
  if (settingsView.hidden === !open) return;
  settingsView.hidden = !open;
  settingsBack.hidden = !open;
  main.classList.toggle('settings-open', open);
  get('page-title').textContent = open ? 'Settings' : 'Voice lab';
  if (open) {
    settingsButton.setAttribute('aria-current', 'page');
    stopVoicePreview();
    duplex.pause();
    traceList.close();
    void refreshConfig();
  } else {
    settingsButton.removeAttribute('aria-current');
  }
}

function navigateSettings(open) {
  if (start.disabled || deletingHistory || settingsView.hidden === !open) return;
  const url = new URL(location.href);
  if (open) url.searchParams.set('page', 'settings');
  else url.searchParams.delete('page');
  history.pushState(null, '', url);
  renderSettingsPage(open);
  (open ? get('page-title') : settingsButton).focus();
}
settingsButton.addEventListener('click', () => navigateSettings(true));
keySetupLink.addEventListener('click', () => navigateSettings(true));
settingsBack.addEventListener('click', () => navigateSettings(false));
get('check-api-key').addEventListener('click', () => void refreshConfig());

const traceList = createTraceList({
  names: ['recordings'],
  narrowAt: 840,
  urlFor: id => sessionUrl(id, conversationTab).href,
  onSelect: id => void loadHistory(id),
  onDelete: (id, label) => void deleteHistory(id, label),
  enabled: () => !startReview.open,
});
function lockHistory(locked) {
  locked ||= deletingHistory;
  newConversation.disabled = locked;
  settingsButton.disabled = locked;
  updateKeySetup();
  traceList.lock(locked);
}
async function refreshHistory() {
  const revision = ++historyRefresh;
  try {
    const response = await fetch('/api/traces');
    if (!response.ok) throw new Error();
    const traces = await response.json();
    if (revision !== historyRefresh) return;
    traceList.show(traces);
    if (savedTraceId && !traceList.find(savedTraceId)) {
      clearConversation();
      setSessionUrl(undefined, conversationTab, true);
      status('Ready', 'ready');
    }
    lockHistory(start.disabled);
  } catch {
    if (revision === historyRefresh) traceList.setStatus('Could not load the saved calls.');
  }
}
let sidebandState;
let startedDelegation;
function renderBackendStatus() {
  const badge = get('backend-status');
  const enabled = review.setup?.session.delegation?.type === 'responses';
  let label;
  if (!savedTraceId && enabled) {
    label = startedDelegation === 'client' ? 'Backend unavailable · client mode' : ({
      unavailable: 'Backend sideband unavailable',
      disconnected: 'Backend sideband disconnected',
    })[sidebandState];
  }
  badge.hidden = !label;
  if (label && badge.textContent !== label) {
    badge.dataset.state = 'error';
    badge.textContent = label;
  }
}

function setSavedMode(saved) {
  renderBackendStatus();
  updateKeySetup();
  start.hidden = saved;
  stop.hidden = true;
  sendTestAudio.hidden = !testMode || saved;
  customizeTab.hidden = backendTab.hidden = saved;
  configurationTab.hidden = !saved;
  forkSession.hidden = !saved || !review.setup;
  if (tabs.some(tab => tab.hidden && tab.getAttribute('aria-selected') === 'true')) {
    selectTab(conversationTab);
  }
  if (saved) renderSavedConfiguration(review.setup);
}

function clearConversation() {
  historyRequest?.abort();
  historyRequest = undefined;
  for (const url of captureUrls) URL.revokeObjectURL(url);
  captureUrls = [];
  savedTraceId = undefined;
  sidebandState = undefined;
  startedDelegation = undefined;
  review.reset();
  setSavedMode(false);
  traceList.select(savedTraceId);
  captureStatus.hidden = true;
  captureStatus.textContent = '';
  connectionDetails.open = false;
  steps.hidden = false;
  savedSetupNote.hidden = true;
  setConnectionStatus('ready', 'Ready');
  for (const [id] of stages) trace(id, 'waiting');
}

async function deleteHistory(id, label) {
  if (start.disabled || deletingHistory) return;
  const target = id ? `the recording from ${label}` : 'all your recordings';
  if (!window.confirm(`Permanently delete ${target}? Notes are kept.`)) return;
  deletingHistory = true;
  historyRefresh++;
  historyRequest?.abort();
  historyRequest = undefined;
  lockHistory(true);
  try {
    const response = await fetch(id ? `/api/captures/${id}` : '/api/captures', { method: 'DELETE' });
    if (!response.ok) throw new Error();
    await refreshHistory();
  } catch {
    await refreshHistory();
    traceList.setStatus('Could not finish deleting your recordings.');
  } finally {
    deletingHistory = false;
    lockHistory(start.disabled);
    newConversation.focus();
  }
}

newConversation.addEventListener('click', () => {
  clearConversation();
  setSessionUrl();
  applySettings(savedDefault ?? builtInSettings);
  traceList.setStatus();
  status('Ready', 'ready');
  selectTab(conversationTab);
  traceList.close();
  start.focus();
});

forkSession.addEventListener('click', () => {
  if (!savedTraceId || !review.setup || deletingHistory || historyRequest) return;
  let settings;
  try {
    settings = forkSettings(review.setup.session, review.setup.editor);
    prepareSession(settings);
  } catch {
    captureStatus.textContent = 'This saved configuration could not be copied into the current editor.';
    captureStatus.hidden = false;
    return;
  }
  clearConversation();
  setSessionUrl();
  applySettings(settings);
  status('Ready', 'ready');
  selectTab(customizeTab);
  customizeTab.focus();
});

function restoreSessionUrl() {
  if (start.disabled || deletingHistory) {
    setSessionUrl(savedTraceId);
    return;
  }
  if (startReview.open) startReview.close();
  const params = new URLSearchParams(location.search);
  const showSettings = params.get('page') === 'settings';
  const switchingPage = settingsView.hidden === showSettings;
  renderSettingsPage(showSettings);
  const id = params.get('session');
  if (id === null) {
    if (savedTraceId || historyRequest || (!switchingPage && get('status').dataset.state === 'error')) {
      clearConversation();
      status('Ready', 'ready');
      traceList.setStatus();
    }
    return;
  }
  const tab = params.get('view') === 'configuration' ? configurationTab : conversationTab;
  void loadHistory(id, tab, true);
}

async function loadHistory(id, tab = conversationTab, fromUrl = false) {
  if (start.disabled) return;
  historyRequest?.abort();
  historyRequest = undefined;
  if (id === savedTraceId) {
    selectTab(tab);
    if (!fromUrl) setSessionUrl(id, tab);
    traceList.setStatus();
    traceList.close();
    return;
  }
  if (!captureId.test(id)) {
    if (fromUrl) clearConversation();
    status('Saved conversation not found.', 'error');
    return;
  }
  const request = historyRequest = new AbortController();
  traceList.setStatus('Loading…');
  try {
    const data = await fetchSavedCall(id, request.signal);
    if (historyRequest !== request || start.disabled) return;
    historyRequest = undefined;
    clearConversation();
    review.load(data);
    savedTraceId = id;
    setSavedMode(true);
    steps.hidden = true;
    savedSetupNote.hidden = false;
    setConnectionStatus(data.connected ? 'done' : 'idle', data.connected ? 'Setup complete' : 'No setup record');
    traceList.select(savedTraceId);
    traceList.setStatus();
    status('');
    selectTab(tab);
    if (!fromUrl) setSessionUrl(id, tab);
    traceList.close();
    if (!fromUrl) timeline.focus();
  } catch (error) {
    if (request.signal.aborted) return;
    const message = error.message === 'Saved conversation not found.' ? error.message : 'Could not open that session.';
    if (fromUrl) {
      clearConversation();
      traceList.setStatus();
      status(message, 'error');
    } else {
      traceList.setStatus(message);
    }
  } finally {
    if (historyRequest === request) historyRequest = undefined;
  }
}

const review = createCallReview(get('conversation-view'), {
  layout: [main.querySelector('header'), main.querySelector('.lab-navigation')],
  onEvent(payload, direction) {
    if (direction === 'received' && payload.type === 'session.started') startedDelegation = payload.session?.delegation?.type;
    else if (direction === 'backend' && payload.type === 'backend.sideband') sidebandState = payload.state;
    else return;
    renderBackendStatus();
  },
});
const duplex = review.player;
if (location.hash === '#connection-details') connectionDetails.open = true;
bindThemeToggle(get('theme-toggle'), duplex.redraw);
bindPlaybackKeys(duplex, () => settingsView.hidden && !startReview.open);

function recordTraffic(current, payload, elapsed, direction) {
  current.capture.addEvent(payload, elapsed, direction);
  review.addEvent(payload, elapsed, direction);
}

async function showCapture(current, drain) {
  captureStatus.hidden = false;
  captureStatus.textContent = 'Finishing capture…';
  try {
    const files = await current.capture.finish(drain);
    review.finish();
    if (!files.length) {
      duplex.setTracks({}, 'No recording.');
      captureStatus.textContent = 'No transcript or audio was captured.';
      return;
    }
    const form = new FormData();
    form.append('traceId', current.traceId);
    const links = [];
    const tracks = {};
    for (const { label, filename, blob, track, startMs } of files) {
      form.append('files', blob, filename);
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      captureUrls.push(link.href);
      link.download = filename;
      link.textContent = label;
      links.push(link);
      if (track) tracks[track] = { url: link.href, startMs };
    }
    duplex.setTracks(tracks, 'No recording for this channel.');
    captureStatus.textContent = 'Saving capture to the project…';
    try {
      const response = await fetch('/api/capture', { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      savedTraceId = current.traceId;
      setSavedMode(true);
      selectTab(conversationTab);
      setSessionUrl(savedTraceId);
      if (get('status').dataset.state !== 'error') status('');
      void refreshHistory();
      captureStatus.textContent = '';
      captureStatus.hidden = true;
    } catch {
      captureStatus.replaceChildren('Could not save to the project. Download the capture before closing this tab. ', ...links);
    }
  } catch {
    duplex.setTracks({}, 'Recording unavailable.');
    captureStatus.textContent = 'The browser could not finish the capture.';
  } finally {
    unlockAfterCall();
  }
}

function trace(id, state, message = 'Waiting', detail) {
  const row = rows.get(id);
  row.dataset.state = state;
  row.querySelector('.step-icon').textContent = markers[state];
  row.querySelector('p').textContent = message;
  const inspect = row.querySelector('details');
  inspect.hidden = !detail;
  inspect.querySelector('summary').textContent = detail?.label ?? '';
  const pre = inspect.querySelector('pre');
  if (detail?.payload) renderJson(pre, detail.payload, detail.text);
  else {
    pre.classList.remove('json-code');
    pre.textContent = detail?.text ?? '';
  }
  if (!detail) inspect.open = false;
}
for (const [id] of stages) trace(id, 'waiting');

function status(message, state = 'idle') {
  const label = get('status');
  label.textContent = message;
  label.dataset.state = state;
  label.hidden = !message;
}

function showConnectionDetails() {
  selectTab(conversationTab);
  connectionDetails.open = true;
  connectionDetails.scrollIntoView({ block: 'nearest' });
}

function setConnectionStatus(state, label) {
  connectionStatus.dataset.state = state;
  connectionStatus.textContent = label;
}

function updateKeySetup() {
  keySetupLink.hidden = !needsApiKey || Boolean(savedTraceId) || settingsButton.disabled;
}

async function refreshConfig() {
  const check = ++configCheck;
  let config;
  try {
    const response = await fetch('/api/config', { cache: 'no-store' });
    if (response.ok) config = await response.json();
  } catch {
    // The server may be offline while Settings is open.
  }
  if (check !== configCheck) return;
  if (config?.model) get('model').textContent = config.model;
  needsApiKey = config?.configured === false;
  apiKeyStatus.dataset.state = config?.configured ? 'done' : needsApiKey ? 'error' : 'idle';
  apiKeyStatus.textContent = config?.configured ? 'Configured' : needsApiKey ? 'Missing' : 'Status unavailable';
  updateKeySetup();
}

async function createSdpOffer(peer, signal) {
  signal.throwIfAborted();
  const offer = await peer.createOffer();
  signal.throwIfAborted();
  await peer.setLocalDescription(offer);
  await waitForIce(peer, signal);
  signal.throwIfAborted();
  const sdp = peer.localDescription?.sdp;
  if (!sdp) throw new Error('The browser did not produce an SDP offer.');
  return sdp;
}

function stopCallAudio(current) {
  current.capture.stop();
  current.microphone?.getTracks().forEach(track => track.stop());
  if (current.testAudio) {
    void current.testAudio.context.close().catch(() => {});
    current.testAudio = undefined;
    setTestAudioStatus();
  }
  speaker.pause();
  review.endLive();
}

function warnBeforeUnload(event) {
  event.preventDefault();
  event.returnValue = '';
}

function unlockAfterCall() {
  window.removeEventListener('beforeunload', warnBeforeUnload);
  start.disabled = false;
  if (!savedTraceId) start.hidden = false;
  setConfigLocked(false);
  lockHistory(false);
}

function cleanup(current, save = current.ready) {
  if (call !== current) return;
  const returnFocus = document.activeElement === stop;
  call = undefined;
  if (!save) get('backend-status').hidden = true;
  clearTimeout(current.timer);
  stopCallAudio(current);
  let drain;
  if (save && current.graceful && current.backendDone) {
    // The server may still be retrieving the hosted tool's results.
    const timer = setTimeout(() => current.abort.abort(), 4500);
    drain = current.backendDone.then(() => {
      clearTimeout(timer);
      current.abort.abort();
    });
  } else {
    current.abort.abort();
  }
  current.channel?.close();
  current.peer?.close();
  speaker.srcObject = null;
  get('playback').hidden = true;
  get('playback-note').hidden = true;
  stop.disabled = true;
  stop.hidden = true;
  if (save) void showCapture(current, drain);
  else {
    review.finish();
    duplex.setTracks({}, 'No recording.');
    unlockAfterCall();
    if (returnFocus) start.focus({ preventScroll: true });
  }
}

function fail(current, message) {
  if (call !== current) return;
  const stage = stages.find(([id]) => rows.get(id).dataset.state === 'running');
  if (stage) trace(stage[0], 'error', message);
  if (!current.ready) {
    setConnectionStatus('error', 'Setup failed');
    showConnectionDetails();
  }
  status(message, 'error');
  cleanup(current);
}

function waitForIce(peer, signal) {
  if (peer.iceGatheringState === 'complete') return;
  return new Promise((resolve, reject) => {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    function finish(error) {
      peer.removeEventListener('icegatheringstatechange', check);
      timeout.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    }
    function check() {
      if (peer.iceGatheringState === 'complete') finish();
    }
    function onAbort() {
      finish(new Error('ICE candidate gathering ended before completion.'));
    }
    if (timeout.aborted) return onAbort();
    timeout.addEventListener('abort', onAbort);
    peer.addEventListener('icegatheringstatechange', check);
    check();
  });
}

function recordSetup(current) {
  const { session, openingGreeting, editor } = current;
  current.capture.setSession(session, openingGreeting, editor);
  review.setSetup({ session, openingGreeting, editor });
  renderBackendStatus();
}

function requestSession(sdp, settings, signal, onEvent, onEnd) {
  return new Promise((resolve, reject) => {
    let answered = false;
    async function read() {
      const response = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sdp, settings }),
        signal,
      });
      if (!response.ok) throw new Error((await response.json()).error);
      for await (const event of readJsonLines(response.body)) {
        signal.throwIfAborted();
        if (event.type === 'error') throw new Error(event.message);
        onEvent?.(event);
        if (event.type === 'session.answer' && event.sdp) {
          answered = true;
          resolve(event.sdp);
        }
      }
      if (!answered) throw new Error('The app server did not return an SDP answer.');
    }
    void read().catch(error => {
      if (!answered) reject(error);
      else if (!signal.aborted) onEvent?.({
        type: 'backend.event',
        payload: { type: 'backend.sideband', state: 'disconnected', message: error.message },
      });
    }).finally(onEnd);
  });
}

function exchangeOffer(current, sdp) {
  const backend = current.settings.backend.enabled ? Promise.withResolvers() : undefined;
  current.backendDone = backend?.promise;
  return requestSession(sdp, current.settings, current.abort.signal, event => {
    if (event.type === 'offer.received') {
      trace('submit', 'done', `App server received ${event.bytes} bytes of SDP.`);
      trace('request', 'running', 'Preparing the session request…');
    } else if (event.type === 'session.request') {
      current.session = event.session;
      current.editor = event.editor;
      recordSetup(current);
      trace('request', 'done', 'POST /v1/live/sessions sent by the app server.', {
        label: 'Inspect session request',
        text: event.method + ' ' + event.url + '\n\n',
        payload: {
          session: event.session,
          transport: { ...event.transport, sdp: '(see SDP offer above)' },
        },
      });
      trace('answer', 'running', 'Waiting for OpenAI’s SDP answer…');
    } else if (event.type === 'session.answer') {
      trace('answer', 'done', `HTTP ${event.status} · ${event.id}`, { label: 'Inspect SDP answer', text: event.sdp });
    } else if (event.type === 'backend.event') {
      recordTraffic(current, event.payload, Math.round(performance.now() - current.startedAt), 'backend');
    }
  }, backend?.resolve).catch(error => {
    if (!current.abort.signal.aborted) void refreshConfig();
    throw error;
  });
}

const previewButton = get('preview-voice');
const previewStatus = get('preview-status');
const previewAudio = get('preview-audio');
let voicePreview;

function parseChannelEvent(data) {
  try {
    const event = JSON.parse(data);
    if (typeof event?.type === 'string') return event;
  } catch {
    // Ignore malformed data-channel messages.
  }
}

function createSilentInput(context) {
  const input = context.createMediaStreamDestination();
  // A destination with no source may send no audio frames at all.
  const silence = context.createConstantSource();
  silence.offset.value = 0;
  silence.connect(input);
  silence.start();
  return input;
}

async function openCallInput(current) {
  if (!testMode) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone access requires localhost or HTTPS.');
    return navigator.mediaDevices.getUserMedia({ audio: true });
  }
  const context = new AudioContext();
  const testAudio = current.testAudio = { context };
  const input = testAudio.input = createSilentInput(context);
  current.microphone = input.stream;
  await context.resume();
  return input.stream;
}

function setTestAudioStatus(sending = false, error = '') {
  sendTestAudio.disabled = sending || !call?.ready || stop.disabled;
  sendTestAudio.textContent = sending ? 'Sending test audio…' : 'Send test audio';
  testAudioError.textContent = error;
  testAudioError.hidden = !error;
}

sendTestAudio.addEventListener('click', () => testAudioFile.click());
testAudioFile.addEventListener('change', async () => {
  const file = testAudioFile.files[0];
  testAudioFile.value = '';
  const current = call;
  if (!file || !current?.testAudio || sendTestAudio.disabled) return;
  const { context, input } = current.testAudio;
  setTestAudioStatus(true);
  const stillLive = () => call === current && !stop.disabled;
  try {
    const buffer = await context.decodeAudioData(await file.arrayBuffer());
    if (!stillLive()) return;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(input);
    source.onended = () => {
      source.disconnect();
      if (stillLive()) setTestAudioStatus();
    };
    source.start();
  } catch {
    if (stillLive()) setTestAudioStatus(false, 'Could not read that audio file.');
  }
});

function stopVoicePreview(message = '') {
  const preview = voicePreview;
  if (!preview) return;
  voicePreview = undefined;
  preview.abort.abort();
  clearTimeout(preview.timer);
  previewAudio.pause();
  previewAudio.srcObject = null;
  previewAudio.hidden = true;
  preview.stream?.getTracks().forEach(track => track.stop());
  if (preview.context) void preview.context.close().catch(() => {});
  if (preview.channel?.readyState === 'open') {
    try { preview.channel.send(JSON.stringify({ type: 'session.close' })); } catch {}
    // Give GPT-Live a moment to acknowledge before closing the peer.
    const close = () => preview.peer.close();
    preview.channel.addEventListener('message', ({ data }) => {
      if (parseChannelEvent(data)?.type === 'session.closed') close();
    });
    setTimeout(close, 1500);
  } else {
    preview.peer?.close();
  }
  previewButton.textContent = 'Preview voice';
  previewStatus.textContent = message;
}

function requestVoiceSample(preview) {
  if (!preview.started || !preview.playable || preview.requested) return;
  preview.requested = true;
  const greeting = buildGreeting('Hello! This is what my voice sounds like. What would you like to talk about?');
  try {
    preview.channel.send(JSON.stringify(greeting));
    previewStatus.textContent = 'Waiting for voice sample…';
    clearTimeout(preview.timer);
    preview.timer = setTimeout(() => stopVoicePreview('GPT-Live did not send a voice sample.'), 12000);
  } catch {
    stopVoicePreview('Could not send the voice preview greeting.');
  }
}

previewAudio.addEventListener('playing', () => {
  if (!voicePreview || !previewAudio.srcObject) return;
  voicePreview.playable = true;
  requestVoiceSample(voicePreview);
});

previewButton.addEventListener('click', async () => {
  if (voicePreview) return stopVoicePreview();
  const preview = voicePreview = { abort: new AbortController() };
  previewButton.textContent = 'Stop preview';
  previewStatus.textContent = 'Connecting…';
  preview.timer = setTimeout(() => stopVoicePreview('Voice preview timed out.'), 25000);
  try {
    const voice = get('agent-voice').value;
    const context = preview.context = new AudioContext();
    const resumed = context.resume();
    const input = createSilentInput(context);
    preview.stream = input.stream;
    const peer = preview.peer = new RTCPeerConnection();
    peer.addTrack(input.stream.getAudioTracks()[0], input.stream);
    peer.addEventListener('track', ({ track }) => {
      if (voicePreview === preview && track.kind === 'audio') {
        previewAudio.srcObject = new MediaStream([track]);
        void previewAudio.play().catch(() => {
          if (voicePreview !== preview) return;
          previewAudio.hidden = false;
          previewStatus.textContent = 'Select Play to hear the sample.';
        });
      }
    });
    const channel = preview.channel = peer.createDataChannel('oai-events');
    channel.addEventListener('message', ({ data }) => {
      if (voicePreview !== preview) return;
      const event = parseChannelEvent(data);
      if (!event) return;
      if (event.type === 'session.started') {
        preview.started = true;
        requestVoiceSample(preview);
      } else if (event.type === 'session.output_transcript.delta' && event.delta && !preview.speaking) {
        preview.speaking = true;
        previewStatus.textContent = 'Playing voice sample…';
        clearTimeout(preview.timer);
        preview.timer = setTimeout(() => stopVoicePreview(), 9000);
      } else if (event.type === 'error' || event.type === 'session.closed') {
        stopVoicePreview(event.type === 'error' ? 'Could not preview this voice.' : '');
      }
    });
    await resumed;
    const sdp = await createSdpOffer(peer, preview.abort.signal);
    const settings = {
      voice,
      instructions: 'Speak once when prompted, then stay silent.',
      greeting: '',
      context: '', backchannels: '', interruptions: '',
    };
    const answer = await requestSession(sdp, settings, preview.abort.signal);
    preview.abort.signal.throwIfAborted();
    await peer.setRemoteDescription({ type: 'answer', sdp: answer });
  } catch (error) {
    if (voicePreview === preview) stopVoicePreview(error.message || 'Could not preview this voice.');
  }
});
get('agent-voice').addEventListener('change', () => stopVoicePreview());

function onData(current, data) {
  if (call !== current) return;
  const event = parseChannelEvent(data);
  if (!event || (event.type === 'session.started' && current.ready)) return;
  const elapsed = Math.round(performance.now() - current.startedAt);
  current.capture.receive(event, elapsed);
  recordTraffic(current, event, elapsed, 'received');
  if (event.type === 'session.started') {
    const greeting = buildGreeting(current.settings.greeting);
    if (greeting) {
      try {
        current.channel.send(JSON.stringify(greeting));
      } catch {
        fail(current, 'Could not send the opening greeting.');
        return;
      }
      recordTraffic(current, greeting, elapsed, 'sent');
      current.openingGreeting = greeting;
      recordSetup(current);
    }
    current.ready = true;
    clearTimeout(current.timer);
    trace('ready', 'done', 'Received session.started on oai-events.');
    setConnectionStatus('done', 'Setup complete');
    connectionDetails.open = false;
    selectTab(conversationTab);
    timeline.focus({ preventScroll: true });
    timeline.scrollIntoView({ block: 'start' });
    status('Connected', 'connected');
    stop.textContent = 'End conversation';
    stop.dataset.mode = 'end';
    if (current.testAudio) setTestAudioStatus();
  } else if (event.type === 'session.delegation.created' && !stop.disabled && event.delegation?.target === 'client' &&
      event.delegation.id && current.channel.readyState === 'open') {
    const reply = {
      type: 'session.commentary.append',
      event_id: crypto.randomUUID(),
      delegation_id: event.delegation.id,
      content: 'No backend is available for this request. The lookup did not run.',
    };
    try {
      current.channel.send(JSON.stringify(reply));
      recordTraffic(current, reply, elapsed, 'sent');
    } catch {
      status('Could not return the lookup status to GPT-Live.', 'error');
    }
  } else if (event.type === 'session.closed') {
    trace('ready', 'done', 'Received session.closed on oai-events.');
    status('Conversation ended.');
    current.graceful = true;
    cleanup(current);
  } else if (event.type === 'error') {
    fail(current, event.error?.message || 'GPT-Live reported a session error.');
  }
}

start.addEventListener('click', () => {
  if (savedTraceId || historyRequest || deletingHistory || start.disabled || call) return;
  get('start-review-settings').textContent = usesDefaultSettings(currentSettings())
    ? 'Using default settings.'
    : 'Using custom settings.';
  startReview.showModal();
});

get('change-settings').addEventListener('click', () => {
  startReview.close();
  if (customizeTab.getAttribute('aria-selected') !== 'true' && backendTab.getAttribute('aria-selected') !== 'true') {
    selectTab(customizeTab);
  }
  const selected = tabs.find(tab => tab.getAttribute('aria-selected') === 'true');
  selected.focus();
});

confirmStart.addEventListener('click', async () => {
  startReview.close();
  if (savedTraceId || historyRequest || deletingHistory || start.disabled || call) return;
  const current = {
    abort: new AbortController(),
    traceId: crypto.randomUUID(),
    startedAt: performance.now(),
    settings: currentSettings(),
  };
  stopVoicePreview();
  clearConversation();
  setSessionUrl(undefined, conversationTab, true);
  traceList.setStatus();
  current.capture = captureCall(current.traceId, review.addSegment);
  call = current;
  window.addEventListener('beforeunload', warnBeforeUnload);
  selectTab(conversationTab);
  start.disabled = true;
  setConfigLocked(true);
  lockHistory(true);
  start.hidden = true;
  stop.disabled = false;
  stop.hidden = false;
  stop.textContent = 'Cancel setup';
  delete stop.dataset.mode;
  stop.focus({ preventScroll: true });
  status('Connecting', 'connecting');
  duplex.startLive(current.startedAt);
  trace('microphone', 'running', testMode ? 'Preparing test audio…' : 'Waiting for microphone permission…');
  setConnectionStatus('connecting', 'Connecting');
  showConnectionDetails();
  try {
    const microphone = await openCallInput(current);
    if (call !== current) {
      microphone.getTracks().forEach((track) => track.stop());
      return;
    }
    current.microphone = microphone;
    duplex.attachLive('Microphone', microphone);
    current.capture.record('Microphone', microphone, Math.round(performance.now() - current.startedAt));
    trace('microphone', 'done', testMode ? 'Test audio input ready.' : 'Microphone ready.');

    const peer = current.peer = new RTCPeerConnection();
    const audioTrack = microphone.getAudioTracks()[0];
    if (!audioTrack) throw new Error('The selected device did not provide an audio track.');
    peer.addTrack(audioTrack, microphone);
    audioTrack.addEventListener('ended', () => fail(current, 'Microphone access ended.'));
    peer.addEventListener('track', ({ track }) => {
      if (call !== current || stop.disabled || track.kind !== 'audio') return;
      speaker.srcObject = new MediaStream([track]);
      duplex.attachLive('GPT-Live', speaker.srcObject);
      current.capture.record('GPT-Live', speaker.srcObject, Math.round(performance.now() - current.startedAt));
      speaker.play().catch(() => {
        if (call !== current) return;
        get('playback').hidden = false;
        get('playback-note').hidden = false;
      });
    });
    peer.addEventListener('connectionstatechange', () => {
      if (call === current && peer.connectionState === 'failed') fail(current, 'The WebRTC connection failed.');
    });
    const channel = current.channel = peer.createDataChannel('oai-events');
    channel.addEventListener('message', ({ data }) => onData(current, data));
    channel.addEventListener('open', () => {
      if (call !== current) return;
      if (!current.ready) trace('ready', 'running', 'Channel opened. Waiting for session.started…');
    });
    channel.addEventListener('close', () => fail(current, 'The data channel closed before session.closed.'));
    trace('media', 'done', `${testMode ? 'Test audio' : 'Microphone'} track attached. oai-events created.`);

    trace('offer', 'running', 'Generating the SDP offer and gathering ICE candidates…');
    const sdp = await createSdpOffer(peer, current.abort.signal);
    trace('offer', 'done', 'Local description set. ICE gathering complete.', { label: 'Inspect SDP offer', text: sdp });
    trace('submit', 'running', 'POST /api/session…');
    const answer = await exchangeOffer(current, sdp);
    if (call !== current) return;
    trace('apply', 'running', 'Setting the remote SDP answer…');
    await peer.setRemoteDescription({ type: 'answer', sdp: answer });
    if (call !== current) return;
    trace('apply', 'done', 'Remote description set.');
    if (!current.ready) {
      trace('ready', 'running', channel.readyState === 'open'
        ? 'Channel opened. Waiting for session.started…'
        : 'Waiting for oai-events to open…');
      current.timer = setTimeout(() => fail(current, 'Timed out waiting for session.started.'), 20_000);
    }
  } catch (error) {
    const message = error.name === 'NotAllowedError' ? 'Allow microphone access in your browser, then try again.'
      : error.name === 'NotFoundError' ? 'Connect or select a microphone, then try again.'
      : error.message;
    fail(current, message);
  }
});

stop.addEventListener('click', () => {
  const current = call;
  if (!current) return;
  if (!current.ready) {
    const stage = stages.find(([id]) => rows.get(id).dataset.state === 'running');
    if (stage) trace(stage[0], 'cancelled', 'Cancelled');
    setConnectionStatus('cancelled', 'Setup cancelled');
    status('Connection cancelled.');
    cleanup(current);
    return;
  }
  stop.disabled = true;
  status('Ending conversation…');
  stopCallAudio(current);
  try {
    const event = { type: 'session.close' };
    current.channel.send(JSON.stringify(event));
    recordTraffic(current, event, Math.round(performance.now() - current.startedAt), 'sent');
    current.timer = setTimeout(() => fail(current, 'Timed out waiting for session.closed.'), 15_000);
  } catch {
    fail(current, 'Could not send session.close.');
  }
});

speaker.addEventListener('playing', () => { get('playback-note').hidden = true; });
window.addEventListener('pagehide', () => { stopVoicePreview(); if (call) cleanup(call, false); });
void refreshHistory();
window.addEventListener('popstate', restoreSessionUrl);
restoreSessionUrl();
if (settingsView.hidden) void refreshConfig();

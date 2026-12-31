import assert from 'node:assert/strict';
import { mkdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { backendDefaults, defaults, prepareSession } from './agent.mjs';
import { captureId, captureNames } from '../shared/trace.mjs';
import { createBrowser } from '../shared/qa-browser.mjs';
import { traceJson } from '../shared/redact.mjs';

const origin = `http://localhost:${Number(process.env.PORT || 3210)}`;
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  preview: { type: 'boolean' }, catalog: { type: 'boolean' },
} });
const audio = positionals[0];
const fixture = values.catalog ? '../test/catalog-question.ogg' : '../test/jfk.ogg';
const clip = audio ? resolve(audio) : fileURLToPath(new URL(fixture, import.meta.url));
const browser = createBrowser('smoke');
const artifacts = process.env.VOICE_LAB_ARTIFACTS && resolve(process.env.VOICE_LAB_ARTIFACTS);

const appError = `document.querySelector('#status[data-state="error"], #test-audio-error:not([hidden])')`;
async function waitFor(condition) {
  await browser('wait', '--fn', `Boolean((${condition}) || ${appError})`);
  const { result } = await browser('eval', `Boolean(${condition})`);
  assert(result, 'The app reported an error.');
}

async function get(path) {
  const response = await fetch(origin + path, { signal: AbortSignal.timeout(5_000) }).catch(error => {
    throw new Error(`Could not reach ${origin} (${error.cause?.code ?? error.message}).`);
  });
  assert(response.ok, `${path} returned HTTP ${response.status}`);
  return response;
}

async function readRows(path) {
  return (await (await get(path)).text()).trim().split('\n').map(JSON.parse);
}

const turnText = track => `Array.from(document.querySelectorAll('[data-track="${track}"] .turn-text'),
  el => el.textContent).join(' ').trim()`;
const testButton = `document.querySelector('#send-test-audio:enabled')`;
const saved = `document.querySelector('#configuration-tab:not([hidden])') && !${appError}`;
const replayReady = `${saved} && document.querySelector('[data-play]:enabled') &&
  document.querySelectorAll('#duplex [data-plot]:not([hidden])').length === 2`;
const catalogPoint = '.activity-span[data-kind="tool"][aria-label^="Search catalog at"]';
const catalogTimeline = `document.querySelector('#timeline-activity:not([hidden]) .activity-span[data-kind="delegation"]:not([data-point])') &&
  document.querySelector(${JSON.stringify(catalogPoint)})`;
const catalogResult = `Array.from(document.querySelectorAll('[data-tool] .activity-state'), el => el.textContent)
  .some(state => /match(?:es)?$/.test(state))`;
const callerText = turnText('Microphone');
const agentText = turnText('GPT-Live');
const heardCaller = audio ? callerText : values.catalog
  ? `/backpack/i.test(${callerText}) && /(?:sixty|60)/i.test(${callerText})`
  : `/fellow\\s+americans/i.test(${callerText})`;
const heardReply = !audio && values.catalog
  ? `/day\\s*break/i.test(${agentText}) && /(?:49|forty[\\s-]*nine)/i.test(${agentText})`
  : agentText;
let stage = 'audio input';
let url;
let opened = false;
let recording = false;

try {
  assert((await stat(clip)).isFile(), 'Choose an audio file.');
  stage = 'app server';
  const { model, configured } = await (await get('/api/config')).json();
  assert(configured, 'The voice lab needs an OpenAI API key.');

  stage = 'open test mode';
  await browser('open', origin + '/?test=1');
  opened = true;
  await browser('wait', '#send-test-audio');
  if (artifacts) {
    await mkdir(artifacts, { recursive: true });
    await browser('set', 'viewport', '1440', '1000');
    await browser('record', 'start', join(artifacts, 'live-call.webm'));
    recording = true;
  }
  await browser('wait', '--fn', `document.querySelector('#model')?.textContent === ${JSON.stringify(model)}`);

  if (values.preview) {
    stage = 'preview voice';
    await browser('batch', '--bail', 'click #customize-tab', 'click #preview-voice');
    const speaking = `document.querySelector('#preview-status')?.textContent === 'Playing voice sample…'`;
    await browser('wait', '--fn', `Boolean((${speaking}) || document.querySelector('#preview-voice')?.textContent === 'Preview voice')`);
    const { result } = await browser('eval', `Boolean(${speaking})`);
    assert(result, 'The voice preview never started playing.');
    await browser('click', '#preview-voice');
  }

  // Leave the opening greeting blank so the reply must follow caller audio.
  stage = 'connect';
  await browser('batch', '--bail', 'click #customize-tab', 'fill #agent-greeting ""');
  if (values.catalog) {
    await browser('batch', '--bail', 'click #backend-tab', 'check #backend-enabled',
      'uncheck #backend-web-search', 'check #backend-catalog');
  }
  await browser('batch', '--bail', 'click #start', 'click #confirm-start');
  await waitFor(`${testButton} && document.querySelector('#status[data-state="connected"]')`);
  assert.equal((await browser('eval', 'document.querySelector("#connection-details").open')).result,
    false, 'The setup panel stayed open after connecting.');

  stage = 'send audio and receive a reply';
  await browser('upload', '#test-audio-file', clip);
  if (values.catalog) {
    stage = 'live catalog event';
    await waitFor(`document.querySelector('#duplex[data-mode="live"]') && (${catalogTimeline}) && (${catalogResult})`);
  }
  await waitFor(`${testButton} && (${heardCaller}) && (${heardReply})`);
  if (values.catalog) await waitFor(`!document.querySelector('[data-lane="GPT-Live"][data-speaking]')`);
  if (artifacts) await browser('screenshot', join(artifacts, 'live-transcript.png'));

  stage = 'save capture';
  await browser('click', '#stop');
  await waitFor(saved);
  const id = new URL((await browser('get', 'url')).url).searchParams.get('session');
  assert(captureId.test(id), 'The capture has no session permalink.');
  url = `${origin}/?session=${id}`;
  const path = `/api/captures/${id}`;
  const [trace, events] = await Promise.all([readRows(path), readRows(`${path}/${captureNames(id).events}`)]);
  if (values.catalog) {
    stage = 'select the saved catalog event';
    const expected = prepareSession({ ...defaults, backend: { ...backendDefaults, enabled: true, webSearch: false } }).session;
    const setup = trace.find(row => row.event === 'session.setup')?.session;
    assert.equal(setup?.instructions, expected.instructions, 'The catalog test changed the voice prompt.');
    const toolEvents = events.filter(({ payload }) => payload?.type === 'response.event' &&
      ['response.output_item.added', 'response.output_item.done'].includes(payload.event?.type) &&
      payload.event.item?.name === 'search_catalog');
    assert(toolEvents.length, 'The catalog call is missing from the saved data-channel events.');
    if (!audio) {
      const toolInput = toolEvents.find(({ payload }) => payload.event.type === 'response.output_item.done');
      assert.deepEqual(JSON.parse(toolInput?.payload.event.item.arguments ?? '{}'), { category: 'backpack', max_price: 60 });
    }
    await waitFor(`${replayReady} && (${catalogTimeline})`);
    await browser('click', catalogPoint);
    await browser('wait', '[data-timeline-selection][data-tool] .tool-lifecycle');
    const selected = (await browser('eval', `({
      position: Number(document.querySelector('[data-scrub]').value) * 1000,
      lifecycle: document.querySelector('[data-timeline-selection][data-tool] .tool-lifecycle').textContent,
    })`)).result;
    assert(Math.abs(selected.position - Math.min(...toolEvents.map(row => row.elapsedMs))) < 2,
      'The playhead did not seek to the recorded tool time.');
    assert.match(selected.lifecycle, /Result sent/);
    if (recording) await delay(3000);
  }
  if (recording) {
    await browser('record', 'stop');
    recording = false;
  }

  stage = 'reopen capture';
  await browser('open', url);
  await waitFor(values.catalog ? `${replayReady} && (${catalogTimeline}) && (${catalogResult})` : replayReady);
  for (const track of ['Microphone', 'GPT-Live']) {
    assert(trace.some(row => row.event === 'transcript.segment' && row.track === track && row.text.trim()),
      `The saved transcript is missing the ${track} turn.`);
  }
  for (const type of ['session.started', 'session.closed']) {
    assert(events.some(row => row.payload?.type === type), `The capture is missing ${type}.`);
  }
  console.log(traceJson({ ok: true, model, url, eventCount: events.length, audioTracks: 2,
    preview: values.preview, catalog: values.catalog }));
} catch (error) {
  const diagnostics = opened && await browser('eval', `Array.from(document.querySelectorAll(
    '#status, #preview-status, #test-audio-error:not([hidden]), #capture-files:not([hidden])'),
    el => el.textContent.trim()).filter(Boolean).join(' · ')`).catch(() => null);
  console.log(traceJson({ ok: false, stage, error: error.message, appStatus: diagnostics?.result, url }));
  process.exitCode = 1;
} finally {
  if (recording) await browser('record', 'stop').catch(() => {});
  if (opened) await browser('close').catch(() => {});
}

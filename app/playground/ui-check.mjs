import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { calls, startFixtureLab } from '../test/lab.mjs';
import { createBrowser, createBrowserHelpers } from '../shared/qa-browser.mjs';
import { traceJson } from '../shared/redact.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { case: { type: 'string' } } });
const artifacts = positionals[0] && resolve(positionals[0]);
let browser;
const checks = [];
let lab;

const { page, until, wait, click, press, text, value, exists, count, shown, viewport, shot, url } =
  createBrowserHelpers((...args) => browser(...args), { screenshots: artifacts });

async function open(path = '/') {
  await browser('open', lab.origin + path);
}

async function savedCall(kind = 'delegated', view = 'conversation') {
  await open(`/?session=${calls[kind]}&view=${view}`);
  await wait('#configuration-tab:not([hidden])');
  if (kind !== 'incomplete' && view === 'conversation') await waitForReplay();
}

function waitForReplay() {
  return until(() => document.querySelectorAll('#duplex [data-plot]:not([hidden])').length === 2 &&
    !!document.querySelector('#duplex [data-play]:enabled'));
}

async function seek(seconds) {
  await page(seconds => {
    const scrub = document.querySelector('[data-scrub]');
    scrub.value = seconds;
    scrub.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }, seconds);
}

async function theme(dark) {
  if (await exists('#theme-toggle[aria-pressed="true"]') !== dark) await click('#theme-toggle');
  await until(dark => (document.documentElement.dataset.theme === 'dark') === dark, dark);
}

function luminance(hex) {
  const rgb = hex.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255);
  const linear = rgb.map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

async function contrast() {
  const pairs = [
    ['ink', 'surface'], ['ink', 'page'], ['ink', 'rail'], ['muted', 'surface'], ['muted', 'page'], ['muted', 'rail'],
    ['mic', 'page'], ['voice', 'page'], ['voice', 'rail'], ['error', 'rail'], ['progress', 'rail'],
    ['success', 'page'], ['success', 'rail'], ['success', 'success-tint'], ['success', 'code-surface'], ['muted', 'soft'],
    ['ink', 'code-highlight'], ['mic', 'code-highlight'], ['voice', 'code-highlight'], ['muted', 'code-highlight'],
    ['error', 'surface'], ['progress', 'surface'], ['accent-ink', 'accent'], ['voice', 'voice-tint'],
    ['ink', 'player-surface'], ['muted', 'player-surface'], ['mic', 'player-surface'], ['voice', 'player-surface'],
    ['progress', 'player-surface'], ['error', 'player-surface'], ['delegation', 'player-surface'], ['tool-marker', 'player-surface'],
    ['control-line', 'player-surface', 3],
    ['focus', 'page', 3], ['focus', 'player-surface', 3], ['focus', 'rail', 3],
  ];
  const tokens = [...new Set(pairs.flatMap(([ink, paper]) => [ink, paper]))];
  const values = await page(keys => Object.fromEntries(keys.map(key =>
    [key, getComputedStyle(document.documentElement).getPropertyValue('--' + key).trim()])), tokens);
  for (const [ink, paper, minimum = 4.5] of pairs) {
    assert(/^#[0-9a-f]{6}$/i.test(values[ink]) && /^#[0-9a-f]{6}$/i.test(values[paper]),
      `The contrast check expects a hex color for ${ink} and ${paper}`);
    const levels = [luminance(values[ink]), luminance(values[paper])].sort((a, b) => a - b);
    const ratio = (levels[1] + 0.05) / (levels[0] + 0.05);
    assert(ratio >= minimum, `${ink} on ${paper} is ${ratio.toFixed(2)}:1, below ${minimum}:1`);
  }
}

async function test(name, run, { light = true } = {}) {
  if (values.case && !name.toLowerCase().includes(values.case.toLowerCase())) return;
  browser = createBrowser('ui', 10_000);
  try {
    await viewport(1440, 1000);
    await open();
    if (light) await theme(false);
    await run();
    checks.push({ name, ok: true });
    console.error(`PASS ${name}`);
  } catch (error) {
    checks.push({ name, ok: false, error: error.message });
    console.error(`FAIL ${name} ${traceJson(error.message)}`);
    if (artifacts) await shot(`failure-${checks.length}`).catch(() => {});
  } finally {
    await browser('close').catch(() => {});
  }
}

try {
  lab = await startFixtureLab();
  const config = await (await fetch(lab.origin + '/api/config')).json();
  assert.equal(config.configured, false, 'The fixture server must have an empty API key.');
  if (artifacts) await mkdir(artifacts, { recursive: true });
  await test('Desktop, tablet and phone layout in both themes', async () => {
    assert.equal(await page(() => getComputedStyle(document.documentElement).colorScheme), 'dark', 'Dark mode should be the default');
    const sizes = [['desktop', 1440, 1000], ['tablet', 768, 980], ['phone', 390, 844], ['compact phone', 320, 700]];
    for (const [name, width, height] of sizes) {
      await viewport(width, height);
      await savedCall();
      assert(await shown('#navbar #theme-toggle'), 'The theme toggle is missing from the header');
      assert.equal(await shown('#open-key-setup'), false, 'A saved call does not require API key setup');
      assert(await page(() => {
        const controls = [...document.querySelectorAll('.lab-navigation button:not([hidden])')];
        const tops = controls.map(control => control.getBoundingClientRect().top);
        return controls.length === 3 && Math.max(...tops) - Math.min(...tops) < 2;
      }), 'The saved-call tabs and actions should share one row');
      for (const dark of [false, true]) {
        await theme(dark);
        await seek(4.3);
        assert.equal(await page(() => document.documentElement.scrollWidth > innerWidth), false,
          `${name} has horizontal overflow`);
        assert.equal(await page(() => getComputedStyle(document.querySelector('.track-column')).position), 'sticky');
        assert(await page(() => getComputedStyle(document.querySelector('.track-column')).backgroundColor !==
          getComputedStyle(document.documentElement).backgroundColor), 'The player should have its own surface');
        assert.equal(await page(() => getComputedStyle(document.querySelector('#trace-timeline')).backgroundColor),
          'rgba(0, 0, 0, 0)');
        assert(await page(() => {
          const diagnostics = document.querySelector('#call-diagnostics');
          return diagnostics.querySelector('#traffic-panel') && diagnostics.querySelector('#connection-details') &&
            diagnostics.getBoundingClientRect().top > document.querySelector('#trace-timeline').getBoundingClientRect().bottom;
        }), 'Call diagnostics should share a section below the transcript');
        assert(await page(() => document.querySelector('#transcript-scroll').clientHeight >= 200));
        await contrast();
        if (name === 'desktop' || name === 'phone') await shot(`${name}-${dark ? 'dark' : 'light'}`);
      }
    }
    await theme(false);
    await browser('reload');
    await wait('#configuration-tab:not([hidden])');
    assert(await exists('#theme-toggle[aria-pressed="false"]'), 'The light preference did not survive reload');
  }, { light: false });

  await test('Phone history drawer and saved-call navigation', async () => {
    await viewport(390, 844);
    try {
      await savedCall();
      assert.equal(await shown('#trace-nav'), false);
      await click('#sidebar-toggle');
      assert(await shown('#trace-nav'));
      assert(await page(() => {
        const rect = document.querySelector('#trace-nav').getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.width > 180;
      }));
      await click(`#trace-items [data-id="${calls.plain}"]`);
      await until(id => new URLSearchParams(location.search).get('session') === id, calls.plain);
      assert.equal(await shown('#trace-nav'), false);
      assert.equal(await page(() => document.documentElement.scrollWidth > innerWidth), false);
    } finally {
      await viewport(1440, 1000);
    }
  });

  await test('API key Settings, configuration status and navigation', async () => {
    await open('/?test=1');
    await wait('#open-key-setup:not([hidden])');
    assert.equal(await shown('#settings-view'), false);
    await click('#open-key-setup');
    await wait('#settings-view:not([hidden])');
    assert.equal(await text('#page-title'), 'Settings');
    assert.equal(await shown('#trace-timeline'), false);
    assert.equal(await shown('#start'), false);
    assert.equal(await text('#settings-view pre'), 'OPENAI_API_KEY=your_project_key');
    assert.equal(await exists('#settings-view input'), false);
    await wait('#api-key-status[data-state="error"]');
    assert.equal(await text('#api-key-status'), 'Missing');
    await shot('settings-desktop-light');
    const envFile = join(lab.directory, '.env.local');
    const fixtureKey = 'fixture-only-key';
    try {
      await writeFile(envFile, `OPENAI_API_KEY=${fixtureKey}\n`);
      await click('#check-api-key');
      await wait('#api-key-status[data-state="done"]');
      assert.equal(await text('#api-key-status'), 'Configured');
      assert.deepEqual(await (await fetch(lab.origin + '/api/config')).json(), { ...config, configured: true });
      assert.equal((await text('body')).includes(fixtureKey), false);
    } finally {
      await rm(envFile, { force: true });
    }
    await browser('reload');
    await wait('#api-key-status[data-state="error"]');
    assert(await shown('#settings-view'));
    await click('#back-to-lab');
    assert(await shown('#send-test-audio'));
    assert.equal(await shown('#settings-view'), false);
    await savedCall('delegated', 'configuration');
    await click('#open-settings');
    assert.equal(await shown('#configuration-view'), false);
    await browser('back');
    assert(await shown('#configuration-view'));
    await browser('forward');
    assert(await shown('#settings-view'));
    await click(`#trace-items [data-id="${calls.plain}"]`);
    await until(id => new URLSearchParams(location.search).get('session') === id &&
      !new URLSearchParams(location.search).has('page'), calls.plain);
    await waitForReplay();
    await click('[data-play]');
    await wait('[data-play][data-playing]');
    await click('#open-settings');
    assert.equal(await exists('[data-play][data-playing]'), false);
    await viewport(390, 844);
    try {
      await theme(true);
      assert(await shown('#open-settings'));
      assert.equal(await page(() => document.documentElement.scrollWidth > innerWidth), false);
      await shot('settings-phone-dark');
    } finally {
      await viewport(1440, 1000);
      await theme(false);
    }
  });

  await test('Call review, setup cancellation and locked controls', async () => {
    await open('/?test=1');
    await wait('#send-test-audio:disabled');
    await click('#start');
    await wait('#start-review[open]');
    assert.equal(await text('#start-review-settings'), 'Using default settings.');
    await press('Escape');
    assert.equal(await shown('#start-review'), false);
    await click('#backend-tab');
    await browser('check', '#catalog-trigger-enabled');
    await browser('fill', '#catalog-trigger-cutoff', '76');
    await page(() => {
      const fetch = window.fetch.bind(window);
      window.fetch = (resource, options) => {
        if (resource !== '/api/session') return fetch(resource, options);
        window.testSessionSettings = JSON.parse(options.body).settings;
        return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
      };
      return true;
    });
    await click('#start');
    assert.equal(await text('#start-review-settings'), 'Using custom settings.');
    await click('#confirm-start');
    await wait('#connection-details[open]');
    await until(() => Boolean(window.testSessionSettings));
    assert.equal(await page(() => window.testSessionSettings.catalogTriggerThreshold), 0.76);
    assert(await exists('#customize-tab[data-locked]'));
    assert(await exists('#backend-settings fieldset:disabled'));
    assert(await exists('#catalog-trigger-enabled:disabled'));
    assert(await exists('#catalog-trigger-cutoff:disabled'));
    assert(await exists('#open-settings:disabled'));
    await browser('focus', '#trace-timeline');
    await press('Space');
    assert.equal(await text('#status'), 'Connecting');
    await page(() => { window.scrollTo({ top: 0, behavior: 'instant' }); return true; });
    await click('#stop');
    await wait('#start:enabled');
    assert.equal(await text('#connection-status'), 'Setup cancelled');
    assert.equal(await exists('#customize-tab[data-locked]'), false);
  });

  await test('Setup failure stays visible and permits retry', async () => {
    await open('/?test=1');
    await click('#start');
    await click('#confirm-start');
    await wait('#connection-details[open] #connection-status[data-state="error"]');
    assert(await shown('#steps .step[data-state="error"]'));
    assert.equal(await text('#status'), 'Open Settings to set up the API key.');
    assert(await shown('#start:enabled'));
    assert(await exists('#send-test-audio:disabled'));
    await shot('failed-setup');
  });

  await test('Voice, greeting, presets, backend tools and saved defaults', async () => {
    await open();
    assert.equal(await shown('#send-test-audio'), false);
    await click('#customize-tab');
    const nextVoice = await page(() => [...document.querySelector('#agent-voice').options]
      .find(option => option.value && !option.selected)?.value);
    await browser('select', '#agent-voice', nextVoice);
    await browser('fill', '#agent-greeting', 'Welcome to the trail desk.');
    await browser('fill', '#agent-context', 'The caller is preparing for a day hike.');
    await browser('select', '#backchannels-preset', 'Quiet listener');
    const voicePayload = JSON.parse(await text('#draft-payload'));
    assert.equal(voicePayload.session.audio.output.voice, nextVoice);
    assert.match(voicePayload.openingGreeting.content, /<say>[\s\S]*Welcome to the trail desk\.[\s\S]*<\/say>/);
    assert.match(voicePayload.session.instructions, /Listen silently/);
    assert(voicePayload.session.input.some(item => item.content.some(part => part.text.includes('day hike'))));
    await click('#backend-tab');
    assert.equal(await text('#backend-badge'), 'Responses off');
    await browser('check', '#backend-enabled');
    await browser('uncheck', '#backend-web-search');
    const backendPayload = JSON.parse(await text('#backend-payload'));
    assert.equal(backendPayload.session.audio.output.voice, nextVoice);
    assert.deepEqual(backendPayload.session.delegation.responses.tools.map(tool => tool.name), ['search_catalog']);
    assert((await page(() => [...document.querySelectorAll('#backend-payload .json-highlight')]
      .map(node => node.textContent).join(' '))).includes('delegation'));
    assert.equal(await text('#backend-badge'), 'Responses on');
    await shot('backend-payload');
    await click('#backend-view [data-save-default]');
    await open();
    assert.equal(await value('#agent-voice'), nextVoice);
    assert(await exists('#backend-enabled:checked'));
    await click('#start');
    assert.equal(await text('#start-review-settings'), 'Using default settings.');
    await click('#change-settings');
    await browser('fill', '#agent-greeting', '');
    assert.equal(JSON.parse(await text('#draft-payload')).openingGreeting ?? null, null);
    await click('#start');
    assert.equal(await text('#start-review-settings'), 'Using custom settings.');
    await press('Escape');
    await open('/catalog');
    assert.match(await text('main'), /Daybreak 18 L/);
  });

  await test('Catalog trigger configuration, playback and rewind', async () => {
    await open();
    await click('#backend-tab');
    const trigger = '#catalog-trigger-enabled';
    const cutoff = '#catalog-trigger-cutoff';
    const readout = '#catalog-readout';
    const score = '#catalog-readout-score';
    const state = '#catalog-readout-label';
    const payload = async () => JSON.parse(await text('#backend-payload'));
    assert(await exists(`${trigger}:enabled:not(:checked)`));
    assert(await shown(cutoff));
    assert.equal(await value(cutoff), '75');
    const baseline = await payload();
    await browser('fill', cutoff, '80');
    assert.deepEqual(await payload(), baseline);
    await browser('check', trigger);
    assert.equal(await text('#backend-badge'), 'Responses off');
    const active = await payload();
    assert.equal(active.session.triggers[0].event_type, 'session.input_transcript.delta');
    assert.deepEqual({ ...active.session, triggers: undefined }, { ...baseline.session, triggers: undefined });
    assert.equal(active.editor.catalogTriggerThreshold, 0.8);
    await browser('fill', cutoff, '99');
    await press('ArrowUp');
    assert.equal(await value(cutoff), '100');
    assert.equal((await payload()).editor.catalogTriggerThreshold, 1);
    await press('ArrowUp');
    assert.equal(await value(cutoff), '100');
    await browser('fill', cutoff, '0');
    await press('ArrowDown');
    assert.equal(await value(cutoff), '0');
    assert.equal((await payload()).editor.catalogTriggerThreshold, 0);
    await browser('fill', cutoff, '95');
    for (const invalid of ['101', '74.5', '-1']) {
      await browser('fill', cutoff, invalid);
      assert.equal(await value(cutoff), '95');
      assert.equal((await payload()).editor.catalogTriggerThreshold, 0.95);
    }
    await browser('fill', cutoff, '');
    assert.equal(await value(cutoff), '');
    await press('Tab');
    assert.equal(await value(cutoff), '95');
    assert.equal((await payload()).editor.catalogTriggerThreshold, 0.95);
    assert.deepEqual((await payload()).session, active.session);
    assert(await page(() => [...document.querySelectorAll('#backend-payload .json-key.json-highlight')]
      .some(node => node.textContent === '"triggers"')));
    assert(await page(() => [...document.querySelectorAll('#backend-payload .json-key.json-highlight')]
      .some(node => node.textContent === '"catalogTriggerThreshold"')));
    assert(await page(() => [...document.querySelectorAll('#draft-payload .json-key.json-muted')]
      .some(node => node.textContent === '"triggers"')));
    assert.equal(await exists(`${readout}:not([hidden])`), false);
    await click('#backend-view [data-save-default]');
    await browser('reload');
    await click('#backend-tab');
    assert.equal(await value(cutoff), '95');
    assert.equal((await payload()).editor.catalogTriggerThreshold, 0.95);
    await shot('catalog-trigger-configuration');
    await browser('uncheck', trigger);
    assert.deepEqual(await payload(), baseline);

    await savedCall();
    assert(await shown(readout));
    assert.equal(await text(score), 'Listening');
    await seek(1);
    assert.equal(await text(score), 'Listening');
    await seek(1.001);
    assert.equal(await text(score), '82%');
    assert.equal(await text(state), 'Catalog trigger');
    await seek(2.749);
    assert.equal(await text(state), 'Catalog trigger');
    await seek(2.75);
    assert.equal(await text(state), 'Catalog ready');
    await seek(3.25);
    assert.equal(await text(score), '88%', 'A stale decision changed the score');
    assert.equal(await text(state), 'Catalog ready');
    assert.equal(await text('#catalog-readout-note'), 'Observe only. 85% cutoff.');
    assert.equal(await text('#catalog-announcement'), '');
    await shot('catalog-trigger-desktop-light');
    await theme(true);
    await shot('catalog-trigger-desktop-dark');
    await seek(10.49);
    assert.equal(await text(score), '88%');
    await click('[data-play]');
    await until(() => document.querySelector('#catalog-readout-score').textContent === '26%');
    if (await exists('[data-play][data-playing]')) await click('[data-play]');
    assert.equal(await text(score), '26%');
    assert.equal(await text(state), 'Catalog trigger');
    await seek(0);
    assert.equal(await text(score), 'Listening');

    await viewport(320, 700);
    try {
      await seek(3.25);
      await browser('focus', '#transcript-scroll');
      await press('End');
      await wait('#follow-playback');
      assert.equal(await page(() => document.documentElement.scrollWidth > innerWidth), false);
      assert.equal(await page(() => getComputedStyle(document.querySelector('#transcript-scroll')).outlineOffset), '-2px');
      await shot('catalog-trigger-phone-dark');
    } finally {
      await viewport(1440, 1000);
      await theme(false);
    }
    await savedCall('plain');
    assert.equal(await shown(readout), false);
  });

  await test('Tool points, transcript seeking and follow playback', async () => {
    await savedCall();
    const video = artifacts && join(artifacts, 'replay-interactions.webm');
    if (video) await browser('record', 'start', video);
    try {
      if (video) await waitForReplay();
      assert.equal(await shown('#start'), false);
      assert.equal(await shown('#status'), false);
      await wait('.activity-span[data-kind="tool"]');
      assert.equal(await shown('[data-playhead]'), false);
      const markers = await page(() => [...document.querySelectorAll('.activity-span')].map(mark => mark.dataset.kind));
      assert.deepEqual(markers.sort(), ['delegation', 'tool', 'tool'], 'A delegation without a tool call is hidden');
      const names = () => page(() => [...document.querySelectorAll('.activity-span[data-kind="tool"] .activity-caption')]
        .filter(name => name.checkVisibility({ visibilityProperty: true })).map(name => name.textContent));
      assert.deepEqual(await names(), [], 'Tool names stay hidden until you point at a dot');
      await browser('hover', '.activity-span[data-kind="tool"]');
      assert.deepEqual(await names(), ['Web search']);
      assert.equal(await exists('.activity-span[data-kind="tool"][title]'), false);
      await browser('hover', '#conversation-transcript');
      assert.deepEqual(await names(), []);
      const group = '#conversation-transcript > .backend-turn > details:has(> .activity-children > [data-tool])';
      assert.equal(await exists(`${group}[open]`), false, 'Delegations start collapsed');
      await click(`${group} > summary`);
      const collapsedDetails = `${group}[open] > .activity-children > li > details:not([open]) > summary .backend-title`;
      assert.deepEqual(await page(selector => [...document.querySelectorAll(selector)]
        .map(title => title.textContent), collapsedDetails), ['Web search', 'Search catalog', 'Backend reply']);
      const reply = `${group} > .activity-children > li:last-child > details`;
      const replyText = 'The Daybreak 18 L costs $49 and the main trail is open.';
      assert.equal(await text(`${reply} .activity-preview`), replyText);
      await click(`${reply} > summary`);
      await wait(`${reply}[open] .activity-payload p`);
      assert.equal(await text(`${reply} .activity-payload p`), replyText);
      assert.equal(await shown(`${reply} .activity-preview`), false);
      await click(`${reply} > summary`);
      await click(`${group} > summary`);
      assert.equal(await exists(`${group}[open]`), false);
      await click('.activity-span[data-kind="tool"]');
      await wait('[data-timeline-selection][data-tool] > details[open]');
      assert(await shown('[data-playhead]'));
      assert(Math.abs(Number(await value('[data-scrub]')) - 3.81) < .02);
      assert.match(await text('[data-timeline-selection][data-tool] > details > summary'), /main trail current conditions/i);
      await shot('tool-detail');
      if (video) await delay(1400);

      await browser('find', 'text', 'What about the ridge trail?', 'click', '--exact');
      await wait('[data-play][data-playing][aria-label="Pause"]');
      const position = Number(await value('[data-scrub]'));
      await page(() => {
        window.scrollTo({ top: 0, behavior: 'instant' });
        document.querySelector('#transcript-scroll').focus({ preventScroll: true });
        return true;
      });
      await press('Home');
      await wait('#follow-playback');
      await until(position => {
        const playhead = Number(document.querySelector('[data-scrub]').value);
        return playhead >= 8.08 && playhead > position;
      }, position);
      assert(await page(() => document.querySelector('#transcript-scroll').scrollTop < 3), 'Playback moved the manually scrolled transcript');
      assert(await page(() => {
        const player = document.querySelector('.track-column').getBoundingClientRect();
        return player.top >= -1 && player.bottom <= innerHeight;
      }), 'The player scrolled out of view');
      if (video) await delay(650);
      await click('#follow-playback');
      assert.equal(await shown('#follow-playback'), false);
      await until(() => {
        const row = document.querySelector('#conversation-transcript [aria-current="true"]');
        const view = document.querySelector('#transcript-scroll').getBoundingClientRect();
        return row && row.getBoundingClientRect().top >= view.top - 1 && row.getBoundingClientRect().bottom <= view.bottom + 1;
      });
      if (video) await delay(650);
      await press('Space');
      await wait('[data-play]:not([data-playing])[aria-label="Play"]');
      const microphoneMute = '[data-mute][aria-label="Mute your microphone"]';
      await click(microphoneMute);
      assert(await exists(`${microphoneMute}[aria-pressed="true"]`));
      assert(await shown(`${microphoneMute} .sound-off`));
      assert(await exists('[data-mute][aria-label="Mute GPT-Live"][aria-pressed="false"]'));
      await click(microphoneMute);
      assert(await shown(`${microphoneMute} .sound-on`));
      if (video) await delay(1000);
    } finally {
      if (video) await browser('record', 'stop');
    }
  });

  await test('Data-channel order, event filtering, synchronization and disclosure persistence', async () => {
    await savedCall();
    assert.equal(await shown('#traffic-content'), false);
    assert.equal(await exists('#connection-details[open]'), false);
    await browser('focus', '#connection-details > summary');
    await press('Enter');
    await wait('#saved-setup-note');
    assert.equal(await shown('#traffic-content'), false);
    await click('#traffic-toggle');
    await wait('#event-type-filter');
    assert(await exists('#connection-details[open]'));
    await click('#connection-details > summary');
    assert(await shown('#traffic-content'));
    const { actual, filters } = await page(() => ({
      actual: [...new Set([...document.querySelectorAll('#traffic-events > li')].map(row => row.dataset.eventType))].sort(),
      filters: [...document.querySelector('#event-type-filter').options].map(option => option.value).slice(1).sort(),
    }));
    assert.deepEqual(filters, actual);
    assert.equal(await page(() => {
      const timestamps = [...document.querySelectorAll('#traffic-events .event-timestamp')].map(node => {
        const [minutes, seconds] = node.textContent.trim().split(':').map(Number);
        return minutes * 60 + seconds;
      });
      return timestamps.every((time, index) => !index || time >= timestamps[index - 1]);
    }), true);
    await seek(4.28);
    assert.match(await text('#traffic-events summary[aria-current="true"] .event-type'), /search_catalog/);
    await seek(4.18);
    assert.match(await text('#traffic-events summary[aria-current="true"] .event-type'), /Transcript in/);
    await browser('select', '#event-type-filter', 'session.input_transcript.delta');
    assert.deepEqual(await page(() => [...new Set([...document.querySelectorAll('#traffic-events > li:not([hidden])')]
      .map(row => row.dataset.eventType))]), ['session.input_transcript.delta']);
    await click('#traffic-events > li:not([hidden]) summary');
    await wait('#traffic-events details[open] pre');
    assert.match(await text('#traffic-events details[open] pre'), /"start_ms"/);
    await shot('filtered-events');
    await browser('reload');
    await wait('#traffic-content');
    await savedCall('plain');
    assert(await shown('#traffic-content'));
    await click('#traffic-toggle');
    await browser('reload');
    await wait('#configuration-tab:not([hidden])');
    assert.equal(await shown('#traffic-content'), false);
  });

  await test('Saved configuration jumps, fork and incomplete capture', async () => {
    await savedCall('delegated', 'configuration');
    assert.equal(await shown('[data-save-default]'), false);
    const sections = await text('#saved-config-sections');
    assert.match(sections, /Catalog trigger/);
    assert.match(sections, /Decision cutoff/);
    assert(sections.includes('Tools') && sections.includes('Opening greeting') && sections.includes('Starting context'));
    assert.equal(JSON.parse(await text('#saved-config-payload')).editor.catalogTriggerThreshold, 0.85);
    await browser('find', 'role', 'button', 'click', '--name', 'Decision cutoff', '--exact');
    assert.match(await text('#saved-config-payload .json-highlight'), /"catalogTriggerThreshold"/);
    await browser('find', 'role', 'button', 'click', '--name', 'Tools', '--exact');
    assert.match(await text('#saved-config-payload .json-highlight'), /"tools"/);
    await savedCall('plain', 'configuration');
    assert.doesNotMatch(await text('#saved-config-sections'), /Backend|Catalog trigger|Opening greeting|Starting context/);
    await savedCall();
    await click('#turn-setup > summary');
    await wait('#turn-setup-prompt[open]');
    await browser('focus', '#turn-setup-json > summary');
    await press('Enter');
    await wait('#turn-setup-json[open]');
    assert.equal(await exists('#turn-setup-prompt[open]'), false);
    await click('#fork-session');
    await wait('#customize-tab[aria-selected="true"]');
    assert.equal(await value('#agent-greeting'), 'Hi! What can I help you find?');
    assert(await exists('#backend-enabled:checked'));
    assert(await exists('#catalog-trigger-enabled:checked'));
    assert.equal(await value('#catalog-trigger-cutoff'), '85');
    assert.equal(new URL(await url()).searchParams.has('session'), false);
    await savedCall('incomplete', 'configuration');
    assert(await shown('#saved-config-empty'));
    await open('/?session=missing');
    await wait('#status[data-state="error"]');
    assert.match(await text('#status'), /not found/);
  });

  await test('History collapse, deletion cancellation, single deletion and Delete all', async () => {
    await savedCall();
    if (!await shown('#trace-nav')) await click('#sidebar-toggle');
    await wait('#trace-items li');
    assert.equal(await count('#trace-items li'), 3);
    await click('#sidebar-toggle');
    assert.equal(await shown('#trace-nav'), false);
    assert(await shown('#navbar #theme-toggle'));
    await click('#sidebar-toggle');
    await click('#delete-all-captures');
    await browser('dialog', 'dismiss');
    assert.equal(await count('#trace-items li'), 3);
    await click('#trace-items li:has([aria-current="true"]) .delete-capture');
    await browser('dialog', 'accept');
    await until(() => document.querySelectorAll('#trace-items li').length === 2);
    assert.equal((await fetch(lab.origin + '/api/captures/' + calls.delegated)).status, 404);
    assert.equal(await text('#status'), 'Ready');
    await click('#delete-all-captures');
    await browser('dialog', 'accept');
    await until(() => !document.querySelector('#trace-items li'));
    assert.deepEqual((await (await fetch(lab.origin + '/api/traces')).json()).filter(trace => trace.dataset === 'recordings'), []);
  });
  assert(checks.length, `No UI scenario matched "${values.case}".`);
} catch (error) {
  checks.push({ name: 'Launch isolated app', ok: false, error: error.message });
} finally {
  await lab?.close();
}

const ok = checks.length > 0 && checks.every(check => check.ok);
console.log(traceJson({ ok, checks, artifacts }));
process.exitCode = ok ? 0 : 1;

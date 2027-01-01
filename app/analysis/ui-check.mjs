// node app/analysis/ui-check.mjs [SCREENSHOT_FOLDER] [--case NAME]
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { calls, startFixtureLab, tau } from '../test/lab.mjs';
import { createBrowser, createBrowserHelpers } from '../shared/qa-browser.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { case: { type: 'string', default: '' } } });
const directory = positionals[0] && resolve(positionals[0]);
if (directory) await mkdir(directory, { recursive: true });
let browser;
let lab;
let failed = false;

const { page, until, wait, click, press, text, texts, value, count, shown, viewport, shot, url } =
  createBrowserHelpers((...args) => browser(...args), { screenshots: directory });
const open = path => browser('open', lab.origin + path);
const session = id => until(id => new URLSearchParams(location.search).get('session') === id
  && document.querySelector('.review-layout:not([hidden])') !== null, id);
const noSideScroll = () => page(() => document.documentElement.scrollWidth <= innerWidth);

async function addNote(message) {
  const before = await count('#note-list li');
  await browser('fill', '#note-input', message);
  await press('Enter');
  await until(count => document.querySelectorAll('#note-list li').length === count, before + 1);
}
async function highlight(words) {
  const [from, to] = await page(words => {
    const node = [...document.querySelectorAll('.message-text')].find(node => node.checkVisibility() && node.textContent.includes(words));
    node.scrollIntoView({ block: 'center' });
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let start = node.textContent.indexOf(words);
    let end = start + words.length;
    const range = document.createRange();
    let started = false;
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (!started && start < text.length) { range.setStart(text, start); started = true; }
      if (end <= text.length) { range.setEnd(text, end); break; }
      start -= text.length;
      end -= text.length;
    }
    const boxes = [...range.getClientRects()];
    const last = boxes.at(-1);
    return [[boxes[0].left + 1, boxes[0].top + boxes[0].height / 2], [last.right, last.top + last.height / 2]].map(point => point.map(Math.round));
  }, words);
  await browser('mouse', 'move', ...from.map(String));
  await browser('mouse', 'down');
  await browser('mouse', 'move', ...to.map(String));
  await browser('mouse', 'up');
}

async function test(name, run, options) {
  if (!name.toLowerCase().includes(values.case.toLowerCase())) return;
  browser = createBrowser('analysis', 10_000);
  try {
    lab = await startFixtureLab(options);
    await viewport(1440, 900);
    await run();
    console.error('PASS ' + name);
  } catch (error) {
    failed = true;
    console.error('FAIL ' + name + '\n' + error.stack);
    await shot('failure-' + name.split(' ')[0].toLowerCase())?.catch(() => {});
  } finally {
    await browser('close').catch(() => {});
    await lab?.close();
  }
}

async function openOptions() {
  await click('#settings-link');
  await wait('#settings-screens [aria-current]');
  await click('#settings-screens [href="#options"]');
  await until(() => document.querySelector('#options-screen').checkVisibility());
}

await test('Voice calls, notes and the sidebar', async () => {
  await open('/analysis/');
  await session(tau.retail);
  assert.equal(await text('#trace-name'), 'Retail text · Task 1');
  assert.equal(await shown('#playground'), false, 'Playground is hidden until turned on in Settings');
  assert.deepEqual(await texts('#trace-dataset option'), ['Retail text', 'Retail voice']);
  assert(await page(() => {
    const toggle = document.querySelector('#sidebar-toggle').getBoundingClientRect();
    const picker = document.querySelector('#trace-dataset').getBoundingClientRect();
    return Math.abs(toggle.top - picker.top) < 8 && picker.left > toggle.right;
  }), 'Dataset dropdown sits on the same row as the sidebar icon');
  await browser('select', '#trace-dataset', 'retail-voice');
  await wait('[data-play]:enabled');
  await session(tau.voice);
  assert.equal(await text('#trace-name'), 'Retail voice · Task 1');
  assert.deepEqual(await texts('.duplex-label strong'), ['Customer', 'Agent']);
  assert.deepEqual(await texts('.turn-speaker'), ['Agent', 'Customer', 'Agent']);
  assert.equal(await count('#duplex [data-plot]:not([hidden])'), 2);
  assert(await page(() => document.querySelector('#duplex').getBoundingClientRect().bottom < innerHeight), 'The waveform should be visible without scrolling');
  assert.equal(await shown('#trace-script dl'), false, 'The script starts hidden');
  assert.match(await text('#trace-script'), /The agent can’t see this[^]*cheaper one/);
  assert.equal(await shown('#conversation-transcript .activity-children'), false, 'Delegations start collapsed');
  assert.equal(await text('#conversation-transcript .tool-summary'), 'Order #W1001 is delivered with a $54.04 kettle.');
  assert.equal(await shown('#conversation-transcript .tool-summary'), true, 'Voice delegation summary is visible while collapsed');
  assert.deepEqual(await texts('#instructor-notes :is(h3, summary)'), ['Instructor Notes', 'Benchmark Grade Fail', 'Auditor Notes']);
  assert.equal(await shown('#instructor-notes details > div'), false, 'The instructor notes start collapsed');
  await click('#benchmark-grade summary');
  assert.match(await text('#benchmark-grade > div'), /\$54\.04[^]*exchange_delivered_order_items/);
  await click('#auditor-notes summary');
  assert.match(await text('#auditor-notes > div'), /Did not check stock/);
  assert.equal(await count('#call-diagnostics, #delete-all-captures:not([hidden]), .delete-capture'), 0);

  // Each lane must draw its own speaker. The agent's channel starts 1.5 seconds late.
  const firstSound = lane => page(lane => {
    const canvas = document.querySelector(`[data-lane="${lane}"] canvas`);
    const { data, width, height } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const row = Math.floor(height / 2) + Math.round(5 * devicePixelRatio);
    for (let x = 0; x < width; x++) if (data[(row * width + x) * 4 + 3] > 60) return x / width;
    return 1;
  }, lane);
  assert(await firstSound('GPT-Live') - await firstSound('Microphone') > 0.05, 'The lanes should show different speakers');

  await page(() => {
    const scrub = document.querySelector('[data-scrub]');
    scrub.value = 6.4;
    scrub.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.equal(await text('#attach-time'), 'Attach time 0:06.4');
  await click('#attach-time');
  assert.equal(await text('#attach-time'), '0:06.4 · Remove');
  await browser('fill', '#note-input', 'Line one');
  await press('Shift+Enter');
  await browser('keyboard', 'type', 'line two');
  await press('Enter');
  await wait('#note-list li');
  assert.equal(await text('#note-list .note-text'), 'Line one\nline two');
  assert.equal(await page(() => document.querySelector('#note-input').value), '');
  assert.equal(await text('#review-action'), 'Reopen');
  await addNote('A note about the whole call');
  assert.equal(await text('#note-list li:nth-child(2) .note-scope'), 'Whole call');
  await until(() => document.querySelector('#review-progress').textContent === '1 of 1 reviewed');
  assert.equal(await text('#trace-items [aria-current] .trace-mark'), '✓ Reviewed · 2 notes');
  await shot('voice-dark');
  await click('#theme-toggle');
  await shot('voice-light');
  await click('#theme-toggle');

  await openOptions();
  assert.equal(await text('#navbar strong'), 'Settings');
  assert.equal(await text('#back'), 'Read traces');
  await click('[name="playground"]');
  await click('#back');
  await session(tau.voice);
  assert.equal(await shown('#playground'), true, 'Turning Playground on shows the navbar link');
  assert.deepEqual(await texts('#trace-dataset option'), ['Retail text', 'Retail voice', 'Playground recordings']);
  await browser('select', '#trace-dataset', 'recordings');
  await session(calls.delegated);
  await wait('[data-play]:enabled');
  assert.deepEqual(await texts('.duplex-label strong'), ['You', 'GPT-Live']);
  assert.equal(await shown('#trace-script'), false);
  assert.equal(await shown('#instructor-notes'), false);
  assert.equal(await shown('#trace-filters'), false);
  await press(']');
  await session(calls.plain);
  await press('p');
  await session(calls.incomplete);
  await press('[');
  await session(calls.plain);
  assert.equal(await text('#review-action'), 'Reopen');
  assert.equal(await count('#note-list li'), 0);
  await press('[');
  await session(calls.delegated);
  await browser('fill', '#note-input', 'Typing [ and ] stays in the note');
  await press('[');
  await press('p');
  assert.equal(new URL(await url()).searchParams.get('session'), calls.delegated);
  await click('#next');
  await session(calls.plain);
  await browser('back');
  await session(calls.delegated);
  assert.match(await page(() => document.querySelector('#note-input').value), /^Typing \[ and \]/, 'The draft should come back');
  await browser('fill', '#note-input', '');

  await open('/analysis/?session=' + calls.incomplete);
  await session(calls.incomplete);
  await click('#attach-time');
  assert.match(await text('#notes-status'), /Playback time is unavailable/);
  await open('/analysis/?session=missing');
  await until(() => document.querySelector('#review-status').textContent === 'Trace not found.');

  await viewport(390, 844);
  await open('/analysis/?session=' + tau.voice);
  await session(tau.voice);
  assert(await noSideScroll());
  assert.equal(await shown('#trace-nav'), false);
  const covered = () => page(() => document.querySelector('#trace-sidebar').getBoundingClientRect().bottom > document.querySelector('main').getBoundingClientRect().top);
  assert.equal(await covered(), false, 'The trace list row should sit above the page');
  await click('#sidebar-toggle');
  assert(await shown('#trace-nav'));
  await shot('voice-phone-list');
  await click('#trace-items a');
  assert.equal(await shown('#trace-nav'), false);
  await click('#notes-jump');
  assert.equal(await page(() => document.activeElement.id), 'notes-title');
  await shot('voice-phone-notes');
});

await test('Filters', async () => {
  await open('/analysis/');
  await session(tau.retail);
  const listed = () => texts('#trace-items .trace-title');
  const chart = () => shown('#turns-chart');
  assert.equal(await shown('[name="failed"]'), false, 'Benchmark failed filter is hidden by default');
  assert.deepEqual(await texts('#trace-filters > label:not([hidden]) .filter-hits'), ['0', '1']);
  await openOptions();
  await click('[name="benchmarkFailed"]');
  await click('#back');
  await session(tau.retail);
  assert.equal(await shown('[name="failed"]'), true, 'Benchmark failed filter appears once enabled');
  assert.deepEqual(await texts('#trace-filters > label:not([hidden]) .filter-hits'), ['0', '1', '1']);
  await click('[name="failed"]');
  assert.deepEqual(await texts('#trace-filters > label:not([hidden]) .filter-hits'), ['0', '0', '1']);
  assert.deepEqual(await listed(), ['Task 1']);
  assert.equal(await text('#filter-count span'), '1 of 2');
  assert.equal(await text('#review-progress'), '0 of 2 reviewed', 'Progress counts the whole dataset');
  await click('[name="failed"]');
  await click('[name="frustrated"]');
  assert.deepEqual(await listed(), ['Task 2']);
  await click('[name="transferred"]');
  assert.deepEqual(await listed(), []);
  assert.equal(await text('#trace-status'), '');
  await click('#filter-count button');
  assert.deepEqual(await listed(), ['Task 1', 'Task 2']);
  assert.equal(await shown('#filter-count button'), false);
  assert.equal(await text('#filter-count span'), '2 conversations');

  // Drag the left handle all the way right, past the end of the sidebar.
  assert.equal(await chart(), false);
  const [x, y, right] = await page(() => {
    const { left, top, height, right } = document.querySelector('#turns-slider').getBoundingClientRect();
    return [left + 9, top + height / 2, right].map(Math.round);
  });
  await browser('mouse', 'move', String(x), String(y));
  await browser('mouse', 'down');
  await browser('mouse', 'move', String(right + 200), String(y));
  assert(await page(() => {
    const { left, top } = document.querySelector('#turns-chart strong').getBoundingClientRect();
    return Boolean(document.elementFromPoint(left + 2, top + 2)?.closest('#turns-chart'));
  }), 'The whole chart shows during a drag');
  assert.deepEqual(await texts('#turns-labels span'), ['6 turns', '6 turns']);
  assert.deepEqual(await page(() => [...document.querySelectorAll('.turns-bar')].map(bar => [bar.title, bar.matches('[data-in]')])),
    [['5 turns: 1 conversation', false], ['6 turns: 1 conversation', true]]);
  await shot('filters');
  await browser('mouse', 'up');
  await until(() => !document.querySelector('#turns-chart').checkVisibility());
  assert.deepEqual(await listed(), ['Task 2']);
  assert.equal(new URL(await url()).searchParams.get('session'), tau.retail, 'Filtering keeps the open trace');
  await press(']');
  await session(tau.refund);

  await browser('focus', '#turns-slider input');
  assert(await chart(), 'The chart shows for the keyboard too');
  await press('ArrowLeft');
  assert.deepEqual(await listed(), ['Task 1', 'Task 2']);
  await press('Escape');
  assert.deepEqual([await chart(), await shown('#trace-nav')], [false, true], 'Escape only closes the chart');
  await openOptions();
  await click('[name="airline"]');
  await click('#back');
  await session(tau.refund);
  await browser('select', '#trace-dataset', 'airline-text');
  await session(tau.airline);
  assert.deepEqual(await texts('#turns-labels span'), ['5 turns', '5 turns'], 'Each dataset has its own range');
  await openOptions();
  await click('[name="airline"]');
  await click('#back');
  await session(tau.retail);
  assert.deepEqual(await texts('#trace-dataset option'), ['Retail text', 'Retail voice'], 'Going back does not show a hidden dataset');
});

await test('Text conversations and highlighted words', async () => {
  await open('/analysis/?session=' + tau.retail);
  await session(tau.retail);
  assert.equal(await text('#trace-items [aria-current] .trace-opening'), 'I want to exchange my kettle for a cheaper one.');
  assert.deepEqual(await texts('.message-speaker'), ['Agent', 'Customer', 'Tool', 'Agent', 'Customer', 'Agent']);
  assert.equal(await text('.message[data-role="tool"] .message-text'), 'get_order_details(order_id: #W1001)');
  assert.equal(await count('.tool-group'), 0, 'A single tool call is not nested');
  assert.equal(await shown('.tool-result .message-text'), false);
  assert.equal(await shown('#agent-policy p'), false);
  assert.equal(await shown('#attach-time'), false);
  assert(await page(() => document.querySelector('.message').getBoundingClientRect().bottom < innerHeight));

  await highlight('free shipping');
  await until(() => document.querySelector('#draft-quote q').textContent === 'free shipping');
  assert.equal(await page(() => document.activeElement.id), 'note-input');
  assert.equal(await text('mark'), 'free shipping');
  await browser('keyboard', 'type', 'The policy says not to offer this.');
  await press('Enter');
  await wait('#note-list .note-quote');
  assert.equal(await text('#note-list .note-quote'), 'free shipping');
  assert.equal(await shown('#draft-quote'), false);

  await click('.tool-result summary');
  await highlight('price: 54.04');
  await until(() => document.querySelector('#draft-quote q').textContent === 'price: 54.04');
  await browser('keyboard', 'type', 'The agent saw the price and never said it.');
  await press('Enter');
  await until(() => document.querySelectorAll('#note-list li').length === 2);
  await highlight('exchange the kettle, and I can also offer free');
  await until(() => document.querySelector('#draft-quote q').textContent === 'exchange the kettle, and I can also offer free');
  await click('#remove-quote');
  await addNote('A note about all of it');
  assert.equal(await text('#note-list li:nth-child(3) .note-scope'), 'Whole conversation');
  await shot('text-dark');
  await click('#theme-toggle');
  await shot('text-light');

  await page(() => {
    const [first, second] = document.querySelectorAll('.message-text');
    document.getSelection().setBaseAndExtent(first.firstChild, 3, second.firstChild, 8);
  });
  await until(() => /one message at a time/.test(document.querySelector('#notes-status').textContent));
  await page(() => document.getSelection().removeAllRanges());

  await browser('reload');
  await session(tau.retail);
  assert.deepEqual(await texts('mark'), ['price', ':', '54.04', 'free shipping']);
  assert.equal(await shown('.tool-result .message-text'), false);
  await click('#note-list li:nth-child(2) .note-quote');
  assert(await shown('.tool-result .message-text'), 'Going to a highlight opens the folded result');
  assert.equal(await page(() => [...document.querySelectorAll('mark[data-active]')].map(mark => mark.textContent).join('')), 'price: 54.04');
  await page(() => [...document.querySelectorAll('mark')].at(-1).click());
  assert.equal(await text('#note-list li[data-active] .note-text'), 'The policy says not to offer this.');

  await click('#note-list li:first-child [data-edit-note]');
  await browser('fill', '#note-input', '<b>Offered free shipping</b>');
  await click('#submit-note');
  await until(() => document.querySelector('.note-text').textContent === '<b>Offered free shipping</b>');
  await click('#note-list li:nth-child(3) [data-delete-note]');
  await browser('dialog', 'accept');
  await until(() => document.querySelectorAll('#note-list li').length === 2);

  assert.equal(await text('.message:last-child strong'), 'done');
  await highlight('exchange is done');
  await until(() => document.querySelector('#draft-quote q').textContent === 'exchange is done');
  await addNote('It never confirmed the new kettle.');
  await highlight('Kettle$14.04');
  await until(() => document.querySelector('#draft-quote q').textContent === 'Kettle | $14.04');
  await addNote('Wrong refund.');
  await browser('reload');
  await session(tau.retail);
  assert.deepEqual((await texts('mark')).slice(-4), ['exchange is', 'done', 'Kettle', '$14.04'], 'Highlights cover bold words and table cells');

  // Consecutive tool calls collapse into one group with a dynamic count, and jumping opens both levels.
  await open('/analysis/?session=' + tau.refund);
  await session(tau.refund);
  assert.deepEqual(await texts('.message-speaker'), ['Agent', 'Customer', 'Tool', 'Agent', 'Customer', 'Agent', 'Customer']);
  assert.equal(await text('.message:last-child .message-text'), 'Thanks!');
  assert.equal(await text('.tool-group-count'), '3 tool calls');
  assert.equal(await text('.message[data-role="tool"] .tool-summary'), 'Found delivered order #W1001 with a $54.04 kettle, and a $40 replacement is in stock.');
  assert.equal(await shown('.message[data-role="tool"] .tool-summary'), true, 'Text tool summary is visible while collapsed');
  assert.equal(await shown('.tool-group .tool-call'), false, 'Tool call groups start collapsed');
  await shot('text-tool-group-collapsed');
  await click('.tool-group > summary');
  assert.equal(await count('.tool-group .tool-call'), 3);
  await click('.tool-group .tool-call:nth-child(2) .tool-result summary');
  await highlight('price: 54.04');
  await until(() => document.querySelector('#draft-quote q').textContent === 'price: 54.04');
  await addNote('Price inside grouped tool result.');
  await shot('text-tool-group-open');
  await browser('reload');
  await session(tau.refund);
  assert.equal(await shown('.tool-group .tool-call'), false);
  await click('#note-list li:first-child .note-quote');
  assert(await shown('.tool-group .tool-call:nth-child(2) .tool-result .message-text'), 'Jumping to a highlight opens the tool group and result');
  assert.equal(await page(() => [...document.querySelectorAll('mark[data-active]')].map(mark => mark.textContent).join('')), 'price: 54.04');

  for (const width of [390, 320]) {
    await viewport(width, 780);
    assert(await noSideScroll(), 'No sideways scrolling at ' + width);
    assert(await page(() => [...document.querySelectorAll('#navbar a')].filter(link => link.checkVisibility())
      .every(link => link.getClientRects().length === 1 && link.offsetHeight < 40) &&
      document.querySelector('#theme-toggle').getBoundingClientRect().right <= innerWidth), 'The top bar should fit on one line at ' + width);
  }
  await shot('text-phone');
});

await test('Opening without the dataset', async () => {
  await open('/analysis/');
  await wait('#trace-status');
  assert.equal(await page(() => document.querySelector('#trace-dataset').value), 'retail-text');
  assert.match(await text('#trace-status'), /hasn’t been downloaded/);
  await openOptions();
  await click('[name="playground"]');
  await click('#back');
  await session(calls.delegated);
  assert.equal(await page(() => document.querySelector('#trace-dataset').value), 'recordings');
  await browser('select', '#trace-dataset', 'retail-text');
  assert.match(await text('#trace-status'), /hasn’t been downloaded/);
}, { dataset: false });

await test('Codes: treemap, runs and changes by hand', async () => {
  const save = (trace, texts) => page(async (trace, texts) => {
    const notes = texts.map(text => ({ id: crypto.randomUUID(), text }));
    const response = await fetch('/api/annotations/' + trace, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: 0, reviewed: false, notes }) });
    return response.status;
  }, trace, texts);
  await open('/analysis/codes?dataset=retail-text');
  await wait('#codes-layout:not([hidden])');
  assert.match(await text('#codes-status'), /\.local\/\.env\.local/);
  assert.match(await text('#treemap'), /A category names a kind of failure/);
  assert.equal(await page(() => document.querySelector('#treemap a').search), '?dataset=retail-text');
  assert.equal(await shown('#treemap-caption'), false);
  await save(tau.retail, ['Offered shipping {Broke policy}', 'Also a discount {Broke policy too}', 'Never gave the refund {Missing amount}']);
  await save(tau.refund, ['Offered it again {Broke policy}', '[pause] Fine {Not a failure}']);
  await writeFile(join(lab.directory, '.env.local'), 'OPENAI_API_KEY=fixture-only-key\n');
  await browser('reload');
  await wait('#code-new:enabled');
  assert.equal(await text('#code-new'), 'Categorize 5 notes with AI');
  assert.equal(await text('#infer-again'), 'Redo the categories');
  assert.equal(await page(() => document.querySelector('#edit-prompt').getAttribute('href')), '/analysis/settings?dataset=retail-text#categorize-prompt');
  assert(await page(() => document.querySelector('#treemap').getBoundingClientRect().bottom < innerHeight));

  await click('#code-new');
  await until(() => document.querySelector('#codes-status').textContent.includes('batch 1 of 1'));
  assert.equal(await text('#treemap'), 'The AI is categorizing your notes…');
  await click('#stop-run');
  await until(() => document.querySelector('#codes-status').textContent === 'Stopped. Nothing changed.');
  await wait('#code-new:enabled');
  await writeFile(join(lab.directory, 'release-model'), '');

  await click('#edit-prompt');
  await until(() => document.querySelector('#categorize-prompt-text')?.value.startsWith('Name the kind of failure'));
  assert.equal(await page(() => document.querySelector('#categorize-dataset').value), 'retail-text');
  assert.match(await page(() => document.querySelector('#suggest-prompt-text').value), /^You are helping a human reviewer/);
  await browser('fill', '#categorize-prompt-text', 'Use plain words.');
  await click('#categorize-prompt [type="submit"]');
  await until(() => document.querySelector('#categorize-prompt .prompt-status').textContent === 'Saved.');
  assert(await shown('#categorize-prompt [type="button"]'), 'An edited prompt can be reset');
  await browser('fill', '#suggest-prompt-text', 'Find only clear problems.');
  await click('#suggest-prompt [type="submit"]');
  await until(() => document.querySelector('#suggest-prompt .prompt-status').textContent === 'Saved.');
  await click('#suggest-prompt [type="button"]');
  await browser('dialog', 'accept');
  await until(() => document.querySelector('#suggest-prompt .prompt-status').textContent === 'Back to the default.');
  assert.match(await page(() => document.querySelector('#suggest-prompt-text').value), /^You are helping a human reviewer/);
  await shot('settings-prompts-dark');
  assert.equal(await shown('#options-screen'), false, 'Settings opens on Prompts');
  const promptDatasets = () => texts('#categorize-dataset option');
  assert.deepEqual(await promptDatasets(), ['Retail text', 'Retail voice']);
  await browser('fill', '#suggest-prompt-text', 'Not saved yet.');
  await click('#settings-screens [href="#options"]');
  await until(() => !document.querySelector('#prompts-screen').checkVisibility());
  await shot('settings-options-dark');
  await click('[name="airline"]');
  await click('#settings-screens [href="#prompts"]');
  assert.deepEqual(await promptDatasets(), ['Retail text', 'Retail voice', 'Airline text']);
  assert.equal(await page(() => document.querySelector('#suggest-prompt-text').value), 'Not saved yet.', 'Switching screens keeps an unsaved edit');
  await click('#back');
  await wait('#code-new:enabled');
  await click('#code-new');
  await until(() => document.querySelector('#codes-progress').textContent === '5 of 5 notes categorized');
  const rows = () => page(() => [...document.querySelectorAll('.code-row')].map(row => row.innerText.split('\n').join(' ')));
  assert.deepEqual(await rows(), ['Broke policy 2', 'Missing amount 1', 'Not a failure 1', 'Uncategorized 0']);
  await click('#sort-codes');
  assert.deepEqual(await rows(), ['Uncategorized 0', 'Missing amount 1', 'Not a failure 1', 'Broke policy 2']);
  await click('#sort-codes');
  assert.deepEqual(await texts('.tile-name'), ['Broke policy', 'Missing amount'], '"Not a failure" is only in the list');
  assert.deepEqual(await texts('.tile-count'), ['2', '1']);
  assert(await shown('#treemap-caption'));
  const [big, small] = await page(() => [...document.querySelectorAll('.tile')].map(tile => tile.offsetWidth * tile.offsetHeight));
  assert(Math.abs(big / small - 2) < 0.05, 'A tile’s area follows its number of conversations');
  await shot('codes-dark');
  await browser('hover', '.tile:last-of-type');
  assert(await shown('#treemap-tooltip'));
  assert.equal(await text('#treemap-tooltip'), await text('.tile:last-of-type .tile-name'));
  await browser('hover', '#treemap-caption');
  assert.equal(await shown('#treemap-tooltip'), false);

  await click('.tile');
  assert.equal(await text('#coded-title'), 'Broke policy');
  assert.equal(await count('#coded-notes li'), 3);
  await click('#code-list [aria-pressed="true"]');
  assert.equal(await text('#coded-title'), 'All notes');
  assert.equal(await count('#coded-notes li'), 5);
  await click('.tile');
  assert.deepEqual(await texts('.placed-by'), Array(3).fill('Placed by AI'));
  await browser('select', '#coded-notes li:first-child select', 'new');
  await browser('fill', '.note-place input', 'Free shipping');
  await press('Enter');
  await until(() => document.querySelectorAll('.code-row').length === 5);
  assert.equal(await text('#coded-status'), 'Moved to Free shipping.');
  assert.equal(await shown('#undo-run'), false);
  const pencil = '#code-list [data-selected] .code-pencil';
  const rename = '.code-name-edit input';
  assert.equal(await shown(rename), false);
  await click(pencil);
  assert.equal(await value(rename), 'Broke policy');
  assert.equal(await count('.code-rename button'), 0);
  await browser('fill', rename, 'Discard this draft');
  await press('Escape');
  assert.equal(await text('#code-list [data-selected] .code-name'), 'Broke policy');
  assert(await page(() => document.activeElement.matches('.code-pencil')));
  await click(pencil);
  await browser('fill', rename, 'Ignored policy');
  await click('#treemap-caption');
  await until(() => document.querySelector('#coded-title').textContent === 'Ignored policy');
  assert.match(await text('#codes-status'), /Use "Ignored policy" instead of "Broke policy"\./);
  assert.equal(await text('#coded-status'), '', 'The next action clears the message');
  await shot('codes-selected-dark');
  const mergeInto = async name => browser('select', '.merge-code select',
    await page(name => [...document.querySelector('.merge-code select').options].find(option => option.text === name).value, name));
  const merge = '.merge-code button';
  await mergeInto('Free shipping');
  assert.equal(await shown(rename), false);
  await click(merge);
  assert.equal(await value(rename), 'Free shipping');
  await click('.code-name-edit button[type="button"]');
  assert.equal(await text('#coded-title'), 'Ignored policy');
  assert.equal(await count('#coded-notes li'), 2);
  await mergeInto('Missing amount');
  await click(merge);
  assert.equal(await value(rename), 'Missing amount');
  await browser('fill', rename, 'Refund details missing');
  await click('#treemap-caption');
  assert.equal(await text('#coded-title'), 'Ignored policy');
  await click('.code-name-edit button:first-of-type');
  await until(() => document.querySelector('#coded-title').textContent === 'Refund details missing');
  assert.equal(await count('#coded-notes li'), 3);
  await click('.delete-code');
  assert.equal(await text('.delete-code'), 'Delete and uncategorize 3 notes?');
  await click('.delete-code');
  await until(() => document.querySelector('#coded-title').textContent === 'Uncategorized');
  await browser('fill', '#new-code-name', 'My own code');
  await press('Enter');
  await until(() => document.querySelector('#code-list').textContent.includes('My own code'));
  assert.equal(await text('#infer-again'), 'Redo the categories (4 notes)');
  await click('#infer-again');
  await wait('#undo-run:not([hidden])');
  assert.deepEqual(await rows(), ['Broke policy 2', 'Free shipping 1', 'Missing amount 1', 'Not a failure 1', 'My own code 0', 'Uncategorized 0']);
  await click('#undo-run');
  await until(() => document.querySelector('#codes-progress').textContent === '2 of 5 notes categorized');

  // Enough codes to make the list scroll. The last one's tools should still show in full.
  await viewport(1280, 720);
  for (const name of ['One', 'Two', 'Three', 'Four', 'Five', 'Six']) {
    await browser('fill', '#new-code-name', name);
    await press('Enter');
    await until(name => document.querySelector('#code-list').textContent.includes(name), name);
  }
  await page(() => {
    scrollTo(0, 0);
    document.querySelector('#code-list').scrollTop = 1e6;
  });
  await click('#code-list li:last-child .code-row');
  const hidden = () => page(() => {
    const list = document.querySelector('#code-list').getBoundingClientRect();
    const chosen = document.querySelector('.code-tools').parentElement.getBoundingClientRect();
    return { above: chosen.top < list.top - 1, below: chosen.bottom > list.bottom + 1, page: scrollY };
  });
  assert.deepEqual(await hidden(), { above: false, below: false, page: 0 });
  await click(pencil);
  await browser('fill', rename, 'A new name');
  await press('Enter');
  await until(() => document.querySelector('#coded-title').textContent === 'A new name');
  assert.deepEqual(await hidden(), { above: false, below: false, page: 0 }, 'A chosen code stays in view when it moves');

  // With the category cleared, the list stays where the student left it.
  await page(() => { document.querySelector('#code-list').scrollTop = 0; });
  await click('#code-list [aria-pressed="true"]');
  const categoryScroll = await page(() => {
    const list = document.querySelector('#code-list');
    list.scrollTop = 60;
    return list.scrollTop;
  });
  assert(categoryScroll > 0);
  await browser('fill', '#new-code-name', 'Zero');
  await press('Enter');
  await until(() => document.querySelector('#code-list').textContent.includes('Zero'));
  assert.equal(await page(() => document.querySelector('#code-list').scrollTop), categoryScroll);
  await viewport(1440, 900);

  await page(() => document.querySelector('#theme-toggle').click());
  await page(() => { document.querySelector('#code-list').scrollTop = 0; });
  assert.equal(await text('#coded-title'), 'All notes');
  await shot('codes-light');
  await viewport(390, 844);
  assert(await noSideScroll());
  await shot('codes-phone');
  await click('#coded-notes li:last-child .note-link');
  await session(tau.refund);
  assert.match(await text('#note-list li[data-active] .note-text'), /Fine/);

  await viewport(1440, 900);
  await open('/analysis/codes?dataset=retail-text');
  await wait('.tile');
  await page(() => [...document.querySelectorAll('.tile')].find(tile => tile.textContent.includes('Free shipping')).click());
  await click('#coded-notes .note-link');
  await session(tau.retail);
  assert.equal(await text('#note-list li[data-active] .note-code'), 'Free shipping');
  assert.equal(await count('.note-code'), 1, 'A note without a code has no link');
  await addNote('One more');
  assert.equal(await count('.note-code'), 1, 'Saving a note keeps the link');
  await shot('note-code');
  await click('.note-code');
  await until(() => document.querySelector('#coded-title')?.textContent === 'Free shipping');
  assert.equal(await page(() => document.querySelector('#codes-dataset').value), 'retail-text');

  await save(calls.plain, ['All good']);
  await openOptions();
  await click('[name="playground"]');
  await open('/analysis/codes?dataset=recordings');
  await browser('select', '.note-place select', 'new');
  await browser('fill', '.note-place input', 'Not a failure');
  await press('Enter');
  await until(() => document.querySelector('#codes-progress').textContent === '1 of 1 note categorized');
  assert.equal(await text('#treemap'), 'No note describes a failure yet.');
}, { preload: new URL('../test/mock-model.mjs', import.meta.url).href });

await test('Suggest notes: sidebar button, in-situ and bulk review', async () => {
  await writeFile(join(lab.directory, '.env.local'), 'OPENAI_API_KEY=fixture-only-key\n');
  await open('/analysis/');
  await session(tau.retail);
  assert.equal(await shown('#suggest-row'), false, 'Suggest notes waits for a first note');
  assert.equal(await shown('#queue-filter-row'), false);
  await openOptions();
  assert.equal(await page(() => document.querySelector('[name="ultrafast"]').checked), true, 'Ultrafast AI starts on');
  await click('#back');
  await session(tau.retail);

  // Adding a note marks the source trace Reviewed. Suggest notes searches other traces when clicked.
  await addNote('Offered free shipping against policy.');
  await until(() => document.querySelector('#suggest-notes')?.getAttribute('aria-disabled') === 'false');
  assert.equal(await page(() => document.querySelector('#suggest-notes').title), 'Find problems based on your annotations so far');
  assert.equal(await shown('#queue-filter-row'), false, 'The filter waits for suggestions');
  await until(() => document.querySelector('#review-progress').textContent === '1 of 2 reviewed');
  const { tabs: [traceTab] } = await browser('tab', 'list');
  await browser('tab', 'new', '--label', 'review', lab.origin + '/analysis/queue?dataset=retail-text');
  await wait('#queue-empty:not([hidden])');
  await browser('tab', traceTab.tabId);
  await page(() => {
    const items = document.querySelector('#trace-items');
    items.style.maxHeight = '40px';
    items.scrollTop = items.scrollHeight;
  });
  await click('#suggest-notes');
  await until(() => document.querySelector('#queue-filter-row')?.checkVisibility());
  assert(await page(() => document.querySelector('#trace-items').scrollTop > 0), 'Redrawing suggestions does not jump sidebar scroll');
  await page(() => { document.querySelector('#trace-items').style.maxHeight = ''; });
  assert.equal(await text('#queue-filter-row .filter-hits'), '1');
  await until(() => document.querySelector('#suggest-notes').getAttribute('aria-disabled') === 'true');
  assert.equal(await page(() => document.querySelector('#suggest-notes').title), 'Write another note to search again.');
  await shot('suggest-sidebar-dark');
  await browser('tab', 'review');
  await wait('#queue-list li');
  assert.equal(await text('#queue-list p'), 'Offered extra perk without checking policy.');
  assert.equal(await text('#queue-list a'), 'Task 2', 'The reviewed trace is not checked');
  await shot('queue-bulk-dark');

  // Dismiss and Clear all can be undone.
  await click('#queue-list [data-action="dismiss"]');
  await until(() => !document.querySelector('#queue-list li'));
  await click('#queue-undo');
  await wait('#queue-list li');
  await click('#queue-clear');
  await until(() => !document.querySelector('#queue-list li'));
  await click('#queue-undo');
  await wait('#queue-list li');

  // Keep more than one suggestion pending so both review views can advance after accepting.
  const queueFile = join(lab.directory, 'annotations', 'queue-retail-text.json');
  const queue = JSON.parse(await readFile(queueFile, 'utf8'));
  const next = { id: '0000000000000001', traceId: tau.refund, text: 'Second suggestion. {Order lookup}', atMs: null };
  const last = { id: '0000000000000002', traceId: tau.retail, text: 'Third suggestion.', atMs: null };
  await writeFile(queueFile, JSON.stringify({ ...queue, items: [...queue.items, next, last] }));
  await browser('reload');
  const lastRow = `#queue-list [data-id="${last.id}"]`;
  await wait(lastRow);
  await press('ArrowDown');
  await until(id => document.querySelector('#queue-list li[aria-current="true"]')?.dataset.id === id, next.id);
  await press('d');
  await until(id => !document.querySelector(`#queue-list li[data-id="${id}"]`), next.id);
  await click('#queue-undo');
  await wait(`#queue-list li[data-id="${next.id}"]`);
  await click('#queue-group-ai');
  await wait('#queue-group:not([hidden])');
  assert.equal(await text('#queue-group-ai'), 'Categorize with AI');
  const lookup = await page(() => [...document.querySelector('#queue-group').options]
    .find(option => option.text === 'Order lookup (1)').value);
  await browser('select', '#queue-group', lookup);
  assert.equal(await text('#queue-accept-group'), 'Accept group (1)');
  assert.equal(await count('#queue-list li'), 1);
  await browser('select', '#queue-group', 'all');
  const lastAccept = lastRow + ' [data-action="accept"]';
  const lastEdit = lastRow + ' [data-action="edit"]';
  const lastInput = lastRow + ' textarea';
  await click(lastEdit);
  assert.equal(await value(lastInput), last.text);
  await browser('fill', lastInput, 'Cancel this edit.');
  await click(lastRow + ' [data-action="cancel"]');
  assert.equal(await text(lastRow + ' p'), last.text);
  await click(lastEdit);
  const edited = 'More specific third suggestion.';
  await browser('fill', lastInput, edited);
  assert.equal(await text(lastAccept + ' kbd'), 'A');
  await page(selector => document.querySelector(selector).focus(), lastAccept);
  await press('a');
  await until(() => document.activeElement.matches('#queue-list li:first-child [data-action="accept"]') &&
    document.querySelectorAll('#queue-list li').length === 2);
  const source = await page(async (id, text) => (await (await fetch('/api/annotations/' + id)).json()).notes
    .find(note => note.text === text)?.source, tau.retail, edited);
  assert.equal(source, 'suggested');

  await click('#queue-list li:first-child a');
  await session(tau.refund);
  await wait('#proposed-list li');
  assert.equal(await text('#proposed-list .note-text'), 'Offered extra perk without checking policy.');
  await wait('mark[data-proposed][data-active]');
  assert.equal(await count('#proposed-list li[data-active]'), 1, 'The link opens the highlighted words');
  assert.equal(await count('mark[data-proposed]'), 1, 'Proposed highlight has dashed purple styling');
  await shot('proposed-in-situ-dark');
  await click('[name="suggestedCount"]');
  await press('a');
  await until(id => document.querySelector('#proposed-list li[data-active]')?.dataset.id === id, next.id);
  assert.equal(new URL(await url()).searchParams.get('note'), next.id);
  assert.equal(await count('#note-list li'), 1);
  assert.equal(await text('#note-list .note-text'), 'Offered extra perk without checking policy. Suggested');
  assert.equal(await count('mark[data-proposed]'), 0);
  assert.equal(await count('mark'), 1);
  const { tabs } = await browser('tab', 'list');
  const openedTrace = tabs.find(tab => tab.active);
  await browser('tab', 'review');
  await until(() => document.querySelectorAll('#queue-list li').length === 1);
  await browser('tab', openedTrace.tabId);
  await click('#proposed-list [data-dismiss-proposal]');
  await until(() => !document.querySelector('#queue-filter-row').checkVisibility());
  const suggestOff = () => page(() => document.querySelector('#suggest-notes').getAttribute('aria-disabled'));
  assert.equal(await suggestOff(), 'true', 'An accepted suggestion is not a new note');

  // Editing an accepted note keeps it a suggestion.
  await click('#note-list [data-edit-note]');
  await browser('fill', '#note-input', 'Offered a perk the policy does not allow.');
  await press('Enter');
  await until(() => document.querySelector('#note-list .note-text')?.textContent === 'Offered a perk the policy does not allow. Suggested');
  await delay(300);
  assert.equal(await suggestOff(), 'true', 'An edited suggestion is not a new note');

  // The same words on another conversation are a new note. Edit then Save on a suggestion keeps it a suggestion.
  await click(`#trace-items a[href*="${tau.retail}"]`);
  await session(tau.retail);
  await addNote('Offered free shipping against policy.');
  await until(() => document.querySelector('#suggest-notes').getAttribute('aria-disabled') === 'false');
  await click('#suggest-notes');
  await until(() => document.querySelector('#queue-filter-row')?.checkVisibility());
  await click(`#trace-items a[href*="${tau.refund}"]`);
  await session(tau.refund);
  await wait('#proposed-list li');
  await click('#proposed-list [data-dismiss-proposal]');
  await wait('[data-undo-dismiss]');
  assert.equal(await shown('#proposed-section'), false);
  await shot('dismiss-undo-dark');
  await click('[data-undo-dismiss]');
  await wait('#proposed-list li');
  assert.equal(await shown('#notes-status'), false, 'Undo clears the message');
  await click('#proposed-list [data-edit-proposal]');
  assert.equal(await shown('#proposed-section'), false, 'The box holds the suggestion while you edit it');
  await browser('fill', '#note-input', 'Offered free shipping without asking.');
  await press('Enter');
  await until(() => document.querySelectorAll('#note-list li').length === 2);
  assert.deepEqual(await page(() => [...document.querySelectorAll('#note-list .note-text')].map(item => item.textContent)),
    ['Offered a perk the policy does not allow. Suggested', 'Offered free shipping without asking. Suggested']);
  await delay(300);
  assert.equal(await suggestOff(), 'true');

  await addNote('Now reject the key.');
  await click('#review-action');
  await until(() => document.querySelector('#review-action:enabled')?.textContent === 'Pass (P)');
  await until(() => document.querySelector('#suggest-notes').getAttribute('aria-disabled') === 'false');
  await click('#suggest-notes');
  await until(() => /^OpenAI rejected your key/.test(document.querySelector('#toast:popover-open')?.textContent));
  await shot('toast-dark');
  await press('Escape');
  assert.equal(await count('#toast:popover-open'), 0, 'Escape dismisses the toast');
  assert.equal(await page(() => document.querySelector('#trace-nav').hidden), false, 'Escape on toast keeps the sidebar open');
  assert.equal(await suggestOff(), 'false', 'A failed search can run again');
}, { preload: new URL('../test/mock-model.mjs', import.meta.url).href });

await test('Find similar failures opens its group ready to accept', async () => {
  await writeFile(join(lab.directory, '.env.local'), 'OPENAI_API_KEY=fixture-only-key\n');
  await open('/analysis/?session=' + tau.refund);
  await session(tau.refund);
  const { tabs: [traceTab] } = await browser('tab', 'list');
  await browser('tab', 'new', lab.origin + '/analysis/?session=' + tau.retail);
  await session(tau.retail);
  assert.equal(await shown('#find-similar'), false);
  await addNote('Offered free shipping against policy. [pause] {Unauthorized free shipping offer}');
  await browser('tab', traceTab.tabId);
  await click(`#trace-items a[data-id="${tau.retail}"]`);
  await session(tau.retail);
  await browser('fill', '#note-input', 'Unsaved draft');
  await click('#find-similar');
  assert.match(await text('#notes-status'), /Save or clear your draft/);
  await browser('fill', '#note-input', '');

  await writeFile(join(lab.directory, 'fail-decision'), '');
  await click('#find-similar');
  await until(() => /Checking \d+ of 1/.test(document.querySelector('#queue-status')?.textContent));
  assert.equal(new URL(await url()).searchParams.get('group'), null, 'Active scan keeps group unset');
  assert.equal(await shown('#queue-accept-group'), false);
  await writeFile(join(lab.directory, 'release-model'), '');
  await wait('#queue-retry:not([hidden])');
  assert.equal(await text('#queue-empty'), 'No results to review.');
  assert.equal(new URL(await url()).searchParams.get('group'), null, 'Failed empty scan keeps group unset');

  await click('#queue-retry');
  await wait('#queue-accept-group:not([hidden])');
  assert.equal(await shown('#queue-retry'), false);
  const match = await value('#queue-group');
  assert.notEqual(match, 'all');
  assert.equal(await text('#queue-group option:checked'), 'Unauthorized free shipping (1)');
  assert.equal(await text('.queue-item-group'), 'Unauthorized free shipping');

  await browser('select', '#queue-group', 'all');
  assert.equal(await shown('#queue-accept-group'), false);
  await browser('reload');
  await wait('#queue-group:not([hidden])');
  assert.equal(await value('#queue-group'), 'all');

  await page(id => fetch('/api/annotations/' + id, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: 0, reviewed: true, notes: [] }),
  }), tau.refund);
  await click('#back');
  await session(tau.retail);
  await click('#find-similar');
  await wait('#queue-accept-group:not([hidden])');
  assert.equal(await value('#queue-group'), match);
  await click('#queue-accept-group');
  await wait('#queue-empty:not([hidden])');
  const saved = await page(async id => (await (await fetch('/api/annotations/' + id)).json()).notes, tau.refund);
  assert.equal(saved.length, 1);

  await click('#back');
  await session(tau.retail);
  await click('#find-similar');
  await until(() => /no unreviewed conversations/.test(document.querySelector('#notes-status')?.textContent));
}, { preload: new URL('../test/mock-model.mjs', import.meta.url).href });

if (failed) process.exitCode = 1;

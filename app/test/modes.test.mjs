import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { calls, startFixtureLab, tau } from './lab.mjs';

async function open(t, options) {
  const lab = await startFixtureLab(options);
  t.after(lab.close);
  return { ...lab, get: (path, init) => fetch(lab.origin + path, { redirect: 'manual', ...init }) };
}
const statuses = async ({ get }, paths) => Object.fromEntries(await Promise.all(paths.map(async path => [path, (await get(path)).status])));

test('each command serves its own app, and npm start links the two', async t => {
  const paths = ['/', '/analysis/', '/analysis/queue', '/analysis/settings', '/analysis/app.js', '/playground/app.js', '/api/traces', '/api/annotations', '/api/config'];
  const [analysis, playground, both] = await Promise.all([open(t, { mode: 'analysis' }), open(t, { mode: 'playground' }), open(t)]);
  assert.deepEqual(await statuses(analysis, paths), {
    '/': 302, '/analysis/': 200, '/analysis/queue': 200, '/analysis/settings': 200, '/analysis/app.js': 200, '/playground/app.js': 404, '/api/traces': 200, '/api/annotations': 200, '/api/config': 404 });
  assert.deepEqual(await statuses(playground, paths), {
    '/': 200, '/analysis/': 404, '/analysis/queue': 404, '/analysis/settings': 404, '/analysis/app.js': 404, '/playground/app.js': 200, '/api/traces': 200, '/api/annotations': 404, '/api/config': 200 });
  assert.deepEqual([...new Set(Object.values(await statuses(both, paths)))], [200]);
  const html = async (lab, path) => (await lab.get(path)).text();
  const links = async (lab, path) => [...((await html(lab, path)).match(/<header id="navbar">[^]*?<\/header>/)?.[0] ?? '')
    .matchAll(/<a id="[^"]+"(?: class="[^"]+")? href="([^"]+)"( aria-current="page")?/g)]
    .map(([, href, current]) => href + (current ? ' current' : ''));
  assert.deepEqual(await links(both, '/analysis/'), ['/analysis/ current', '/analysis/codes', '/', '/analysis/settings']);
  assert.deepEqual(await links(both, '/analysis/codes'), ['/analysis/', '/analysis/codes current', '/', '/analysis/settings']);
  assert.deepEqual(await links(both, '/analysis/queue'), ['/analysis/']);
  assert.match(await html(both, '/analysis/queue'), /<strong>Suggested notes<\/strong>/);
  assert.deepEqual(await links(both, '/analysis/settings'), ['/analysis/']);
  assert.match(await html(both, '/analysis/settings'), /<strong>Settings<\/strong>/);
  assert.doesNotMatch(await html(both, '/analysis/settings'), /Read traces|Analysis|id="settings-link"/);
  assert.deepEqual(await links(both, '/'), ['/analysis/']);
  assert.match(await html(both, '/'), /<strong>Playground<\/strong>/);
  assert.doesNotMatch(await html(both, '/'), /Read traces|Analysis/);
  assert.deepEqual(await links(analysis, '/analysis/'), ['/analysis/ current', '/analysis/codes', '/analysis/settings']);
  assert.deepEqual(await links(playground, '/'), []);
  assert.match(await html(playground, '/'), /<strong>Playground<\/strong>/);
  for (const page of [await html(analysis, '/analysis/'), await html(playground, '/')]) assert.doesNotMatch(page, /<!-- /);
});

test('the app numbers every trace that isn’t archived from 1 and never deletes a tau call', async t => {
  const lab = await open(t);
  const traces = await (await lab.get('/api/traces')).json();
  const filters = trace => ['transferred', 'frustrated', 'failed'].filter(name => trace[name]).join(' ');
  assert.deepEqual(traces.slice(0, 4).map(trace => [trace.id, trace.dataset, trace.title, trace.detail, trace.turns, filters(trace)]), [
    [tau.voice, 'retail-voice', 'Task 1', '0:11 · 3 turns', 3, 'transferred failed'], [tau.retail, 'retail-text', 'Task 1', '5 turns', 5, 'failed'],
    [tau.refund, 'retail-text', 'Task 2', '6 turns', 6, 'frustrated'], [tau.airline, 'airline-text', 'Task 1', '5 turns', 5, 'transferred failed'],
  ]);
  assert.equal((await (await lab.get('/api/traces/' + tau.refund)).json()).messages.at(-1).content, 'Thanks!');
  assert.equal((await (await lab.get('/api/traces/' + tau.airline)).json()).messages.length, 9);
  assert.deepEqual(traces.slice(4).map(({ id }) => id), Object.values(calls));
  assert.equal(traces[1].opening, 'I want to exchange my kettle for a cheaper one.');

  const audio = await lab.get(`/api/captures/${tau.voice}/call.m4a`, { headers: { Range: 'bytes=0-99' } });
  assert.deepEqual([audio.status, audio.headers.get('content-type'), (await audio.arrayBuffer()).byteLength], [206, 'audio/mp4', 100]);
  const file = join(lab.directory, 'dataset/voice', tau.voice, 'call.m4a');
  const before = await readFile(file);
  const remove = path => lab.get(path, { method: 'DELETE', headers: { Origin: lab.origin } });
  await remove('/api/captures/' + tau.voice);
  assert.equal((await remove('/api/captures')).status, 204);
  assert.deepEqual(await readFile(file), before);
  await assert.rejects(access(join(lab.directory, 'captures', calls.plain, calls.plain + '.jsonl')));
  assert.equal((await lab.get('/api/traces/' + tau.voice)).status, 200);
});

test('the app opens without the dataset', async t => {
  const lab = await open(t, { dataset: false });
  assert.deepEqual((await (await lab.get('/api/traces')).json()).map(({ id }) => id), Object.values(calls));
});

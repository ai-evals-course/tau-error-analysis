import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { datasetFolder, downloadDataset } from './dataset.mjs';

const [older, version] = ['a'.repeat(40), 'b'.repeat(40)];

// A stand-in for uvx that records its arguments and writes the files it's told to.
async function setup(t, { exit = 0, files = ['voice/metadata.jsonl', 'text/retail.json', 'text/airline.json', '.cache/huggingface/x'] } = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'tau-dataset-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const data = join(folder, 'data');
  const command = join(folder, 'uvx');
  await writeFile(command, `#!${process.execPath}
const fs = require('fs'), path = require('path'), args = process.argv.slice(2), out = args[args.indexOf('--local-dir') + 1];
fs.writeFileSync(${JSON.stringify(join(folder, 'args.json'))}, JSON.stringify(args));
for (const file of ${JSON.stringify(files)}) { fs.mkdirSync(path.dirname(path.join(out, file)), { recursive: true }); fs.writeFileSync(path.join(out, file), 'x'); }
process.exit(${exit});`);
  await chmod(command, 0o755);
  await mkdir(join(data, older), { recursive: true });
  await writeFile(join(data, 'notes.txt'), 'mine');
  const lines = [];
  return { folder, data, lines, options: { data, version, command, env: { PATH: process.env.PATH }, log: line => lines.push(line) } };
}

test('a new version downloads into its own folder, and then the old one goes', async t => {
  const { folder, data, lines, options } = await setup(t);
  await downloadDataset(options);
  assert.deepEqual((await readdir(data)).sort(), [version, 'notes.txt']);
  assert.deepEqual((await readdir(join(data, version))).sort(), ['text', 'voice']);
  const args = JSON.parse(await readFile(join(folder, 'args.json'), 'utf8'));
  assert.equal(args[args.indexOf('--revision') + 1], version);
  assert.equal(datasetFolder({ data, version, override: '' }), join(data, version));
  assert.equal(lines.length, 1);
  await downloadDataset({ ...options, command: 'must-not-run' });
  assert.equal(lines.length, 1, 'Nothing to do the second time');
});

test('a failed download says why and keeps the version you have', async t => {
  for (const [change, setupOptions, message] of [
    [{ command: 'no-such-uvx' }, {}, /uv isn’t installed/],
    [{ env: { PATH: process.env.PATH, HF_TOKEN: 'secret-value', HUGGING_FACE_HUB_TOKEN: 'secret-value' } }, { exit: 1 }, /unset HF_TOKEN HUGGING_FACE_HUB_TOKEN/],
    [{}, { exit: 1 }, /picks up where it stopped/],
    [{}, { files: ['text/retail.json'] }, /Opening with what you have/],
  ]) {
    const { data, lines, options } = await setup(t, setupOptions);
    await downloadDataset({ ...options, ...change });
    assert.match(lines.at(-1), message);
    assert(!lines.join().includes('secret-value'));
    assert((await readdir(data)).includes(older));
    assert.equal(datasetFolder({ data, version, override: '' }), join(data, older));
  }
});

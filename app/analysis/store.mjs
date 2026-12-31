import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { traceJson } from '../shared/redact.mjs';
import { localRoot } from '../shared/storage.mjs';
import { captureId } from '../shared/trace.mjs';

const root = join(localRoot, 'annotations');
let pendingWrite = Promise.resolve();

export function queueAnnotationOperation(operation) {
  const write = pendingWrite.then(operation);
  pendingWrite = write.then(() => {}, () => {});
  return write;
}

export async function readStoredJson(name, fallback) {
  try {
    return JSON.parse(await readFile(join(root, name), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return fallback;
  }
}

export async function writeStoredJson(name, value, key, signal) {
  const contents = traceJson(value, key);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const file = join(root, '.saving-' + randomUUID());
  try {
    await writeFile(file, contents + '\n', { mode: 0o600, signal });
    signal?.throwIfAborted();
    await rename(file, join(root, name));
    return JSON.parse(contents);
  } catch (error) {
    await unlink(file).catch(() => {});
    throw error;
  }
}

export function loadReview(traceId) {
  return readStoredJson(traceId + '.json', { traceId, revision: 0, reviewed: false, notes: [] });
}

export async function listReviews() {
  const files = await readdir(root).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return Promise.all(files.filter(file => file.endsWith('.json') && captureId.test(file.slice(0, -5)))
    .sort().map(file => loadReview(file.slice(0, -5))));
}

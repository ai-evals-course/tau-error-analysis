import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { captureId, captureNames } from '../shared/trace.mjs';
import { captureRoot } from '../shared/storage.mjs';

const maxBytes = 128 * 1024 * 1024;

export async function saveCapture(request, key) {
  const type = request.headers['content-type'];
  if (!type?.startsWith('multipart/form-data;')) return { status: 415, error: 'Expected call capture files.' };
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxBytes) return { status: 413, error: 'The capture exceeds the 128 MB local save limit.' };
    chunks.push(chunk);
  }
  let form;
  try {
    form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': type } }).formData();
  } catch {
    return { status: 400, error: 'Could not read the capture files.' };
  }
  const id = form.get('traceId');
  if (typeof id !== 'string' || !captureId.test(id)) return { status: 400, error: 'Invalid capture ID.' };
  const { trace: traceName, events: eventsName, audio: audioName } = captureNames(id);
  const files = new Map();
  const roles = new Set();
  for (const file of form.getAll('files')) {
    if (typeof file === 'string' || !file.size || files.has(file.name)) return { status: 400, error: 'Invalid capture files.' };
    if (file.name !== traceName && file.name !== eventsName) {
      const track = audioName.exec(file.name)?.[1];
      if (!track || roles.has(track)) return { status: 400, error: 'Invalid audio recording for this call.' };
      roles.add(track);
    }
    files.set(file.name, Buffer.from(await file.arrayBuffer()));
  }

  const jsonl = [traceName, ...(files.has(eventsName) ? [eventsName] : [])];
  try {
    for (const name of jsonl) {
      const text = files.get(name)?.toString('utf8');
      if (!text?.trim() || (key && text.includes(key))) throw new Error();
      for (const line of text.trimEnd().split('\n')) {
        const row = JSON.parse(line);
        if (row?.traceId !== id) throw new Error();
        if (name === eventsName && !['data_channel.received', 'data_channel.sent', 'backend.event'].includes(row.event)) {
          throw new Error();
        }
      }
    }
  } catch {
    return { status: 400, error: 'Invalid or unredacted capture JSONL.' };
  }

  await mkdir(captureRoot, { recursive: true, mode: 0o700 });
  const destination = join(captureRoot, id);
  const staging = await mkdtemp(join(captureRoot, '.saving-'));
  try {
    await Promise.all([...files].map(([name, content]) => writeFile(join(staging, name), content, { mode: 0o600 })));
    try {
      await rename(staging, destination);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      const existing = await readdir(destination);
      const identical = existing.length === files.size && (await Promise.all(existing.map(async name => {
        if (!files.has(name)) return false;
        const path = join(destination, name);
        const details = await lstat(path);
        return details.isFile() && details.size === files.get(name).length && files.get(name).equals(await readFile(path));
      }))).every(Boolean);
      if (!identical) return { status: 409, error: 'This call already has a different saved capture.' };
    }
    return { status: 200, folder: `.local/captures/${id}/` };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

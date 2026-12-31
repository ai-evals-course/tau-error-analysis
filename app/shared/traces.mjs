import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isArchived } from './archived-tasks.mjs';
import { json } from './http.mjs';
import { traceJson } from './redact.mjs';
import { captureId, captureNames, formatTime, parseCaptureRows } from './trace.mjs';
import { datasetFolder } from './dataset.mjs';
import { captureRoot, getKey } from './storage.mjs';

const audioTypes = { webm: 'audio/webm', ogg: 'audio/ogg', m4a: 'audio/mp4' };
const publishedAudio = 'call.m4a';
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
// tau2's user simulator ends chats with these markers.
const tauEnd = /\s*###(?:STOP|TRANSFER)###\s*$/;

export function cleanMessages(messages) {
  return messages.map(({ role, content, tool_calls: calls, id: callId, error }) => ({
    role, content: typeof content === 'string' ? content.replace(tauEnd, '') : content,
    error: error || undefined, callId: role === 'tool' ? callId : undefined,
    toolCalls: calls?.map(({ id, name, arguments: input }) => ({ id, name, input })),
  })).filter(message => message.role === 'tool' || message.toolCalls?.length || message.content);
}

function ignoreMissing(error) {
  if (error.code !== 'ENOENT') throw error;
}

// What a model wrote about each trace, from generate/. A copy in the dataset wins.
async function readGenerated(name) {
  const raw = await readFile(join(datasetFolder(), name), 'utf8').catch(ignoreMissing)
    ?? await readFile(new URL('./' + name, import.meta.url), 'utf8').catch(ignoreMissing);
  return raw ? JSON.parse(raw) : {};
}

async function readCalls() {
  const rows = await readFile(join(datasetFolder(), 'voice/metadata.jsonl'), 'utf8').catch(ignoreMissing) ?? '';
  return rows.split('\n').filter(Boolean).map(line => {
    const { id, task, seconds, turns, transcript, opening, script, persona, customer_voice: voice, grade, audit, store_bug: storeBug } = JSON.parse(line);
    return {
      id, dataset: 'retail-voice', task, opening,
      detail: formatTime(seconds * 1000).split('.')[0] + ' · ' + turns + ' turns',
      turns, transcript, transferred: / TOOL +transfer_to_human_agents/.test(transcript),
      script, persona, voice, grade, audit, storeBug,
    };
  });
}

async function readConversations(dataset, file) {
  const content = await readFile(join(datasetFolder(), 'text', file), 'utf8').catch(ignoreMissing);
  if (!content) return [];
  const { tasks, simulations } = JSON.parse(content);
  const scripts = new Map(tasks.map(task => [task.id, task.user_scenario.instructions]));
  return simulations.map(({ id, task_id: task, messages, policy, reward_info: grade }) => {
    const cleaned = cleanMessages(messages);
    const spoken = cleaned.filter(message => message.role !== 'tool' && message.content);
    return {
      id, dataset, task: Number(task), detail: spoken.length + ' turns',
      opening: spoken.find(message => message.role === 'user')?.content ?? '',
      turns: spoken.length, transferred: cleaned.some(({ toolCalls }) => toolCalls?.some(({ name }) => name === 'transfer_to_human_agents')),
      script: scripts.get(task), grade, policy,
      storeBug: messages.some(({ tool_calls: calls }) =>
        calls?.some(call => call.name === 'modify_pending_order_items' && call.arguments.item_ids?.length > 1)),
      messages: cleaned,
    };
  });
}

let published;
// The tau traces don't change while the app runs, so read them once.
// `task` is tau2's number. The title counts from 1 within each dataset.
function loadPublished() {
  published ??= Promise.all([
    readGenerated('tool-summaries.json'), readGenerated('frustration.json'),
    readCalls(), readConversations('retail-text', 'retail.json'), readConversations('airline-text', 'airline.json'),
  ]).then(([summaries, frustration, ...lists]) => new Map(lists.flatMap(list =>
    list.filter(trace => !isArchived(trace)).sort((a, b) => a.task - b.task).map((trace, index) => [trace.id, {
      ...trace, title: 'Task ' + (index + 1), toolSummaries: summaries[trace.id],
      failed: trace.grade.reward !== 1, frustrated: Boolean(frustration[trace.id]),
    }]))));
  return published;
}

async function findFile(root, id, filename) {
  const folder = join(root, id);
  const path = join(folder, filename);
  try {
    if (!(await lstat(folder)).isDirectory()) return;
    const stat = await lstat(path);
    if (stat.isFile()) return { path, stat };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

const findRecording = (id, filename = captureNames(id).trace) => findFile(captureRoot, id, filename);

async function listRecordings() {
  const entries = await readdir(captureRoot).catch(ignoreMissing) ?? [];
  const records = await Promise.all(entries.filter(id => captureId.test(id)).map(async id => {
    const file = await findRecording(id);
    if (file) return { id, dataset: 'recordings', title: dates.format(file.stat.mtime), createdAt: file.stat.mtime.toISOString() };
  }));
  return records.filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function listTraces() {
  const [recordings, tau] = await Promise.all([listRecordings(), loadPublished()]);
  return [...[...tau.values()].map(({ id, dataset, title, detail, opening, turns, transferred, frustrated, failed }) =>
    ({ id, dataset, title, detail, opening, turns, transferred, frustrated, failed })), ...recordings];
}

export async function listDatasetTraces(dataset) {
  return [...(await loadPublished()).values()].filter(trace => trace.dataset === dataset);
}

export async function findTrace(id) {
  if (!captureId.test(id)) return;
  return (await loadPublished()).get(id) ?? (await findRecording(id) && { id, dataset: 'recordings' });
}

async function deleteCapture(id) {
  const file = await findRecording(id);
  if (!file) return;
  const folder = join(captureRoot, id);
  const files = await readdir(folder).catch(ignoreMissing) ?? [];
  const { audio, events } = captureNames(id);
  for (const name of files.filter(name => audio.test(name) || name === events)) {
    const recording = await findRecording(id, name);
    if (recording) await unlink(recording.path).catch(ignoreMissing);
  }
  await unlink(file.path).catch(ignoreMissing);
  await rmdir(folder).catch(error => {
    if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
  });
}

// DELETE only ever touches your own recordings.
export async function serveCaptures(request, response) {
  const [, , , id, filename, extra] = request.url.split('?')[0].split('/');
  const notFound = () => json(response, 404, { error: 'Capture not found.' });
  if (request.method === 'DELETE') {
    if (filename !== undefined || (id && !captureId.test(id))) return notFound();
    if (id) {
      await deleteCapture(id);
    } else {
      const recordings = await listRecordings();
      const results = await Promise.allSettled(recordings.map(({ id }) => deleteCapture(id)));
      if (results.some(result => result.status === 'rejected')) {
        return json(response, 500, { error: 'Some saved sessions could not be deleted.' });
      }
    }
    response.writeHead(204).end();
    return;
  }
  if (!captureId.test(id) || extra !== undefined) return notFound();
  const names = captureNames(id);
  const findCaptureFile = async name => await findRecording(id, name) ?? findFile(join(datasetFolder(), 'voice'), id, name);
  if (!filename || filename === names.events) {
    const file = await findCaptureFile(filename || names.trace);
    if (!file) return notFound();
    const [content, key] = await Promise.all([readFile(file.path, 'utf8'), getKey()]);
    const rows = Array.from(parseCaptureRows(content), row => traceJson(row, key));
    if (!rows.length) return json(response, 422, { error: 'The capture contains no readable events.' });
    response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
    response.end(rows.join('\n'));
    return;
  }

  if (!names.audio.test(filename) && filename !== publishedAudio) return notFound();
  const file = await findCaptureFile(filename);
  if (!file) return notFound();
  const size = file.stat.size;
  const headers = { 'Content-Type': audioTypes[filename.split('.').at(-1)], 'Accept-Ranges': 'bytes' };
  let start = 0;
  let end = size - 1;
  const range = request.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match?.[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    } else if (match?.[2]) {
      start = Math.max(0, size - Number(match[2]));
    } else {
      start = size;
    }
    if (start > end) {
      response.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = end - start + 1;
  response.writeHead(range ? 206 : 200, headers);
  if (!size) return response.end();
  await pipeline(createReadStream(file.path, { start, end }), response);
}

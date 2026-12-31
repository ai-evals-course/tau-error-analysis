import { traceJson } from './redact.mjs';
import { hasCatalogTrigger, resolveCatalogTriggerThreshold } from './catalog-trigger.mjs';
import { captureId, captureNames, parseCaptureRows } from './trace.mjs';

export const audioTracks = { Microphone: 'You', 'GPT-Live': 'GPT-Live' };
export const voiceLabel = name => ({ compas: 'Compás', luciernaga: 'Luciérnaga' }[name] ?? name[0].toUpperCase() + name.slice(1));
export function agentPayload({ session, openingGreeting, editor, transport }) {
  return JSON.parse(traceJson({
    ...(hasCatalogTrigger(session) && {
      editor: { catalogTriggerThreshold: resolveCatalogTriggerThreshold(editor?.catalogTriggerThreshold) },
    }),
    session, transport, openingGreeting,
  }));
}


export async function fetchSavedCall(id, signal) {
  if (!captureId.test(id)) throw new Error('Saved conversation not found.');
  const path = '/api/captures/' + id;
  const [trace, events] = await Promise.all([
    fetch(path, { signal }),
    fetch(path + '/' + captureNames(id).events, { signal }),
  ]);
  if (!trace.ok || (!events.ok && events.status !== 404)) {
    throw new Error(trace.status === 404 ? 'Saved conversation not found.' : 'Could not open that session.');
  }
  const rows = Array.from(parseCaptureRows(await trace.text()));
  const eventRows = events.ok ? Array.from(parseCaptureRows(await events.text())) : rows;
  const data = { segments: [], tracks: {}, events: [], connected: false };
  for (const row of rows) {
    if (row.event === 'session.setup' && row.session) {
      data.setup = { session: row.session, openingGreeting: row.openingGreeting, editor: row.editor };
    } else if (row.event === 'transcript.segment') {
      data.segments.push(row);
    } else if (row.event === 'audio.track' && Object.hasOwn(audioTracks, row.track) && row.filename) {
      // A tau call keeps both speakers in one stereo file, one per channel.
      data.tracks[row.track] = {
        startMs: row.startMs,
        url: path + '/' + encodeURIComponent(row.filename),
        channel: row.channel,
      };
      if (row.speaker) data.speakers = { ...data.speakers, [row.track]: row.speaker };
    }
  }
  for (const row of eventRows) {
    if (!row.payload || !['data_channel.received', 'data_channel.sent', 'backend.event'].includes(row.event)) continue;
    const direction = row.event === 'backend.event' ? 'backend' : row.event.split('.')[1];
    const { payload, elapsedMs } = row;
    data.events.push({ payload, elapsedMs, direction });
    if (direction === 'received' && payload.type === 'session.started') data.connected = true;
  }
  return data;
}

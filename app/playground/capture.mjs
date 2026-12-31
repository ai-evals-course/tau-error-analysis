import { traceJson } from '../shared/redact.mjs';
import { captureNames, createEventTimeline } from '../shared/trace.mjs';

function jsonlFile(label, filename, rows) {
  return { label, filename, blob: new Blob(rows.map(row => traceJson(row) + '\n'), { type: 'application/x-ndjson' }) };
}

function collectTranscript() {
  const lastByTrack = new Map();
  let last;
  const eventTime = createEventTimeline();
  return ({ payload, elapsedMs, traceId }) => {
    const { track, startMs, endMs, timed } = eventTime(payload, elapsedMs);
    if (!track || typeof payload.delta !== 'string' || !payload.delta) return;
    let segment = lastByTrack.get(track);
    const interveningTurn = last && last !== segment && last.startMs >= segment?.endMs && last.endMs <= startMs;
    const added = !segment || (timed && Number.isFinite(segment.endMs)
      ? interveningTurn || startMs > segment.endMs + 1000
      : last !== segment);
    if (added) {
      segment = {
        event: 'transcript.segment', traceId, track, startMs, endMs, text: '',
      };
      lastByTrack.set(track, segment);
    }
    segment.text += payload.delta;
    if (Number.isFinite(endMs)) segment.endMs = Math.max(segment.endMs ?? endMs, endMs);
    last = segment;
    return { segment, added };
  };
}

export function captureCall(traceId, onSegment) {
  const turns = [];
  const events = [];
  let setup;
  const recordings = new Map();
  const transcript = collectTranscript();
  function stop() {
    for (const { recorder } of recordings.values()) {
      if (recorder.state !== 'inactive') recorder.stop();
    }
  }
  return {
    stop,
    setSession(session, openingGreeting, editor) {
      setup = { event: 'session.setup', traceId, session, openingGreeting, editor };
    },
    addEvent(payload, elapsedMs, direction) {
      const event = direction === 'backend' ? 'backend.event' : `data_channel.${direction}`;
      events.push({ event, traceId, elapsedMs, payload: JSON.parse(traceJson(payload)) });
    },
    receive(payload, elapsedMs) {
      const speech = transcript({ traceId, payload, elapsedMs });
      if (!speech) return;
      if (speech.added) turns.push(speech.segment);
      onSegment(speech.segment);
    },
    record(label, stream, startMs) {
      if (recordings.has(label)) return;
      try {
        const recorder = new MediaRecorder(stream);
        const chunks = [];
        const finished = new Promise(resolve => {
          recorder.addEventListener('dataavailable', ({ data }) => {
            if (data.size) chunks.push(data);
          });
          recorder.addEventListener('stop', () => {
            const type = recorder.mimeType || chunks[0]?.type || '';
            const extension = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
            const blob = new Blob(chunks, { type });
            const filename = blob.size ? `${traceId}-${label.toLowerCase()}.${extension}` : null;
            resolve(filename ? { track: label, label: `${label} audio`, filename, startMs, blob } : null);
          }, { once: true });
        });
        recorder.start(1000);
        recordings.set(label, { recorder, finished });
      } catch (error) {
        console.warn(`Could not record ${label} audio.`, error.name);
      }
    },
    async finish(drain) {
      stop();
      const audio = (await Promise.all([...recordings.values()].map(({ finished }) => finished))).filter(Boolean);
      await drain;
      const tracks = audio.map(({ track, filename, startMs }) => ({ event: 'audio.track', traceId, track, filename, startMs }));
      const rows = [...(setup ? [setup] : []), ...tracks, ...turns.sort((a, b) => a.startMs - b.startMs)];
      if (!rows.length) return [];
      const names = captureNames(traceId);
      return [
        jsonlFile('Call trace (.jsonl)', names.trace, rows),
        ...(events.length ? [jsonlFile('Data-channel events (.jsonl)', names.events, events)] : []),
        ...audio,
      ];
    },
  };
}

export const captureId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export const datasets = [
  { id: 'retail-text', name: 'Retail text', kind: 'text' },
  { id: 'retail-voice', name: 'Retail voice', kind: 'voice' },
  { id: 'airline-text', name: 'Airline text', kind: 'text' },
  { id: 'recordings', name: 'Playground recordings', kind: 'voice' },
];

const transcriptTracks = {
  'session.input_transcript.delta': 'Microphone',
  'session.output_transcript.delta': 'GPT-Live',
};

export function captureNames(id) {
  return {
    trace: `${id}.jsonl`,
    events: `${id}-events.jsonl`,
    audio: new RegExp(`^${id}-(microphone|gpt-live)\\.(webm|ogg|m4a)$`),
  };
}

export function formatTime(ms) {
  if (!Number.isFinite(ms)) return '—';
  const tenths = Math.round(Math.max(0, ms) / 100);
  return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}`;
}

// Speech events use the session clock. Captures and playback use the call clock.
export function createEventTimeline() {
  let sessionOffset;
  return (payload, elapsedMs) => {
    if (payload?.type === 'session.started') sessionOffset = elapsedMs;
    const track = transcriptTracks[payload?.type];
    const timed = track && Number.isFinite(sessionOffset) && Number.isFinite(payload.start_ms);
    const startMs = timed ? sessionOffset + payload.start_ms : elapsedMs;
    const endMs = timed && Number.isFinite(payload.end_ms) ? sessionOffset + payload.end_ms : startMs;
    return { track, startMs, endMs, timed };
  };
}

export function* parseCaptureRows(content) {
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row.event === 'string') yield row;
    } catch {
      // Older local traces can contain a partial JSONL row.
    }
  }
}

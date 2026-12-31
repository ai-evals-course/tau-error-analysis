import { formatTime } from './trace.mjs';

function waveform(buffer) {
  const points = Math.min(1200, buffer.length);
  const samples = buffer.getChannelData(0);
  return Array.from({ length: points }, (_, bin) => {
    const start = Math.floor(bin * samples.length / points);
    const end = Math.floor((bin + 1) * samples.length / points);
    const stride = Math.max(1, Math.floor((end - start) / 96));
    let low = 0;
    let high = 0;
    for (let i = start; i < end; i += stride) {
      low = Math.min(low, samples[i]);
      high = Math.max(high, samples[i]);
    }
    return [low, high];
  });
}

export function createDuplexPlayer(root, onAvailability, onPosition) {
  const toggle = root.querySelector('[data-play]');
  const scrub = root.querySelector('[data-scrub]');
  const clock = root.querySelector('[data-clock]');
  const ruler = root.querySelector('[data-time-ruler]');
  const playhead = root.querySelector('[data-playhead]');
  const message = root.querySelector('[data-message]');
  const lanes = new Map([...root.querySelectorAll('[data-lane]')].map(node => [node.dataset.lane, {
    node,
    plot: node.querySelector('[data-plot]'),
    canvas: node.querySelector('canvas'),
    mute: node.querySelector('[data-mute]'),
    fallback: node.querySelector('audio'),
    status: node.querySelector('[data-track-status]'),
    speaking: node.querySelector('[data-speaking-label]'),
    start: 0,
  }]));
  let decoder;
  let context;
  let sources = [];
  let duration = 0;
  let activityEnd = 0;
  let rulerSpan;
  let position = 0;
  let queuedSeek;
  let anchor = null;
  let frame = 0;
  let revision = 0;
  let pending = false;
  let live;
  let preparing = false;
  const volume = lane => lane.mute.getAttribute('aria-pressed') === 'true' ? 0 : 0.5;

  function isLoading() {
    return preparing || [...lanes.values()].some(lane => lane.loading);
  }

  function at() {
    return anchor === null ? position : Math.min(duration, position + Math.max(0, context.currentTime - anchor));
  }

  function timelineWidth() {
    return live ? Math.max(10, duration) : duration;
  }

  function update(seeked = false) {
    const current = at();
    scrub.value = current;
    scrub.setAttribute('aria-valuetext', formatTime(current * 1000));
    clock.textContent = `${formatTime(current * 1000)} / ${formatTime(duration * 1000)}`;
    const width = timelineWidth();
    if (rulerSpan !== width) {
      rulerSpan = width;
      ruler.hidden = !width;
      for (const [index, tick] of [...ruler.children].entries()) {
        const label = formatTime(width * index * 250);
        if (tick.textContent !== label) tick.textContent = label;
      }
    }
    const percent = width ? current / width * 100 : 0;
    root.style.setProperty('--played', `${percent}%`);
    playhead.hidden = percent <= 0;
    const replayReady = !live && !scrub.disabled;
    onPosition?.(current, replayReady, seeked, width, Boolean(live));
  }

  function pauseFallbacks(except) {
    for (const { fallback } of lanes.values()) {
      if (fallback !== except && !fallback.paused) fallback.pause();
    }
  }

  function setPlaying(playing) {
    const label = playing ? 'Pause' : 'Play';
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    toggle.toggleAttribute('data-playing', playing);
  }

  function pause(except) {
    revision += 1;
    pending = false;
    position = at();
    anchor = null;
    cancelAnimationFrame(frame);
    pauseFallbacks(except);
    for (const { source, gain, lane } of sources) {
      source.stop();
      source.disconnect();
      gain.disconnect();
      lane.gain = null;
    }
    sources = [];
    setPlaying(false);
    update();
  }

  function tick() {
    if (at() >= duration) {
      pause();
      return;
    }
    update();
    frame = requestAnimationFrame(tick);
  }

  async function play() {
    if (toggle.disabled || anchor !== null || pending) return;
    const attempt = ++revision;
    pending = true;
    try {
      context ??= new AudioContext();
      await context.resume();
      if (attempt !== revision) return;
      pauseFallbacks();
      if (position >= duration) position = 0;
      anchor = context.currentTime + 0.025;
      for (const lane of lanes.values()) {
        if (!lane.buffer) continue;
        const offset = Math.max(0, position - lane.start);
        if (offset >= lane.buffer.duration) continue;
        const source = context.createBufferSource();
        const gain = context.createGain();
        source.buffer = lane.buffer;
        gain.gain.value = volume(lane);
        source.connect(gain).connect(context.destination);
        source.start(anchor + Math.max(0, lane.start - position), offset);
        lane.gain = gain;
        sources.push({ source, gain, lane });
      }
      setPlaying(true);
      message.textContent = '';
      tick();
    } catch {
      if (attempt === revision) {
        pause();
        message.textContent = 'Playback could not start. Try Play again.';
      }
    } finally {
      if (attempt === revision) pending = false;
    }
  }

  function seek(seconds) {
    if (live) return;
    if (isLoading()) {
      queuedSeek = seconds;
      return;
    }
    if (scrub.disabled) return;
    const wasPlaying = anchor !== null || pending;
    pause();
    position = Math.max(0, Math.min(duration, seconds));
    update(true);
    if (wasPlaying && position < duration) void play();
  }

  function togglePlayback() {
    if (toggle.disabled) return false;
    if (anchor !== null || pending) pause();
    else void play();
    return true;
  }

  function draw(lane) {
    const { canvas, buffer, peaks } = lane;
    const width = Math.round(canvas.clientWidth * devicePixelRatio);
    const height = Math.round(canvas.clientHeight * devicePixelRatio);
    if (!width || !height) return;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const brush = canvas.getContext('2d');
    if (!brush) return;
    brush.clearRect(0, 0, width, height);
    brush.strokeStyle = getComputedStyle(lane.node).getPropertyValue('--wave-color');
    brush.globalAlpha = 0.25;
    brush.beginPath();
    brush.moveTo(0, height / 2);
    brush.lineTo(width, height / 2);
    brush.stroke();
    if (!duration || (!buffer && !live)) return;
    brush.globalAlpha = 1;
    brush.lineWidth = devicePixelRatio;
    brush.beginPath();
    const bars = live ? lane.livePeaks : peaks;
    for (const [i, [low, high]] of bars.entries()) {
      if (!low && !high) continue;
      const time = live ? i * live.binWidth : lane.start + i / peaks.length * buffer.duration;
      const x = time / timelineWidth() * width;
      brush.moveTo(x, height * (0.5 - high * 0.46));
      brush.lineTo(x, height * (0.5 - low * 0.46) + devicePixelRatio);
    }
    brush.stroke();
  }

  function sampleLive() {
    const now = performance.now();
    const elapsed = Math.max(0, (now - live.startedAt) / 1000);
    while (elapsed / live.binWidth >= 1000) {
      for (const lane of lanes.values()) {
        const compact = [];
        for (let i = 0; i < lane.livePeaks.length; i += 2) {
          const [a, b] = lane.livePeaks[i];
          const [c, d] = lane.livePeaks[i + 1] ?? [0, 0];
          compact.push([Math.min(a, c), Math.max(b, d)]);
        }
        lane.livePeaks = compact;
      }
      live.binWidth *= 2;
    }
    duration = elapsed;
    position = elapsed;
    scrub.max = timelineWidth();
    const bin = Math.floor(elapsed / live.binWidth);
    for (const lane of lanes.values()) {
      if (lane.analyser) {
        lane.analyser.getFloatTimeDomainData(lane.samples);
        let low = 0;
        let high = 0;
        let power = 0;
        for (const sample of lane.samples) {
          low = Math.min(low, sample);
          high = Math.max(high, sample);
          power += sample * sample;
        }
        const rms = Math.sqrt(power / lane.samples.length);
        if (rms >= 0.01) lane.lastSpeech = now;
        const speaking = now - lane.lastSpeech < 230;
        if (speaking !== lane.isSpeaking) {
          lane.isSpeaking = speaking;
          lane.node.toggleAttribute('data-speaking', speaking);
          lane.speaking.hidden = !speaking;
        }
        while (lane.livePeaks.length <= bin) lane.livePeaks.push([0, 0]);
        const peak = lane.livePeaks[bin];
        peak[0] = Math.min(peak[0], low);
        peak[1] = Math.max(peak[1], high);
      }
      draw(lane);
    }
    update();
    clock.textContent = formatTime(elapsed * 1000);
  }

  function startLive(startedAt) {
    pause();
    root.dataset.mode = 'live';
    toggle.disabled = true;
    scrub.disabled = true;
    message.textContent = '';
    for (const lane of lanes.values()) {
      lane.livePeaks = [];
      lane.lastSpeech = -Infinity;
      lane.isSpeaking = false;
      lane.plot.hidden = false;
      lane.mute.disabled = true;
      lane.status.textContent = 'Waiting for audio…';
    }
    live = { startedAt, binWidth: 0.05, timer: setInterval(sampleLive, 50) };
    sampleLive();
    try {
      context ??= new AudioContext();
      void context.resume().catch(() => {});
    } catch {
      message.textContent = 'Live waveforms are unavailable in this browser.';
    }
  }

  function attachLive(track, stream) {
    const lane = lanes.get(track);
    if (!live || !lane || !context || lane.analyser) return;
    try {
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      lane.liveSource = source;
      lane.analyser = analyser;
      lane.samples = new Float32Array(analyser.fftSize);
      lane.status.textContent = '';
    } catch {
      lane.status.textContent = 'Live waveform unavailable for this track.';
    }
  }

  function endLive() {
    if (!live) return;
    clearInterval(live.timer);
    live = undefined;
    preparing = true;
    delete root.dataset.mode;
    for (const lane of lanes.values()) {
      lane.liveSource?.disconnect();
      lane.liveSource = lane.analyser = lane.samples = lane.livePeaks = undefined;
      lane.node.removeAttribute('data-speaking');
      lane.speaking.hidden = true;
      lane.isSpeaking = false;
      lane.status.textContent = 'Preparing recording…';
    }
    pause();
    updateTracks();
  }

  function updateTracks() {
    const audioEnd = Math.max(0, ...[...lanes.values()].map(lane => lane.buffer ? lane.start + lane.buffer.duration : 0));
    duration = Math.max(audioEnd, activityEnd);
    const loading = isLoading();
    const seeked = !loading && queuedSeek !== undefined;
    if (seeked) {
      position = queuedSeek;
      queuedSeek = undefined;
    }
    position = Math.max(0, Math.min(position, duration));
    toggle.disabled = !audioEnd || loading;
    scrub.disabled = !duration || loading;
    scrub.max = duration;
    for (const lane of lanes.values()) {
      lane.mute.disabled = !lane.buffer || loading;
      lane.plot.hidden = !lane.url;
      draw(lane);
    }
    update(seeked);
    onAvailability();
  }

  async function decode(url, signal) {
    decoder ??= new OfflineAudioContext(1, 1, 44100);
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error('Could not read audio');
    return decoder.decodeAudioData(await response.arrayBuffer());
  }

  async function load(lane, url, channel, { decoded, abort: { signal } }) {
    try {
      const audio = await decoded;
      if (signal.aborted) return;
      let buffer = audio;
      if (channel !== undefined) {
        buffer = new AudioBuffer({ length: audio.length, sampleRate: audio.sampleRate });
        buffer.copyToChannel(audio.getChannelData(channel), 0);
      }
      pause();
      lane.buffer = buffer;
      lane.peaks = waveform(buffer);
      lane.status.textContent = '';
    } catch {
      if (signal.aborted) return;
      if (channel) {
        lane.status.textContent = 'Both speakers are in the player above.';
      } else {
        lane.status.textContent = 'This recording needs its own player.';
        lane.fallback.src = url;
        lane.fallback.hidden = false;
      }
    }
    lane.loading = false;
    updateTracks();
  }

  function redraw() {
    for (const lane of lanes.values()) draw(lane);
  }

  const resize = new ResizeObserver(redraw);
  for (const lane of lanes.values()) {
    resize.observe(lane.canvas);
    lane.fallback.addEventListener('play', () => pause(lane.fallback));
    lane.mute.addEventListener('click', () => {
      const muted = lane.mute.getAttribute('aria-pressed') !== 'true';
      lane.mute.setAttribute('aria-pressed', String(muted));
      if (lane.gain) lane.gain.gain.value = volume(lane);
    });
    lane.canvas.addEventListener('click', event => {
      const bounds = lane.canvas.getBoundingClientRect();
      if (duration && bounds.width) seek((event.clientX - bounds.left) / bounds.width * duration);
    });
  }
  toggle.addEventListener('click', togglePlayback);
  scrub.addEventListener('input', () => seek(Number(scrub.value)));

  return {
    togglePlayback,
    pause,
    redraw,
    startLive,
    attachLive,
    endLive,
    seek,
    setActivityEnd(seconds) {
      if (activityEnd === seconds) return;
      activityEnd = seconds;
      if (!live) updateTracks();
    },
    setTracks(tracks, emptyMessage) {
      if (live) return;
      let changed = preparing;
      preparing = false;
      const files = new Map();
      for (const [name, lane] of lanes) {
        const { url, channel, startMs = 0 } = tracks[name] ?? {};
        const start = startMs / 1000;
        if (!url) lane.status.textContent = emptyMessage;
        if (url === lane.url && start === lane.start) continue;
        changed = true;
        if (url !== lane.url) {
          lane.loadAbort?.abort();
          lane.url = url;
          lane.buffer = null;
          lane.loading = Boolean(url);
          lane.fallback.hidden = true;
          lane.fallback.removeAttribute('src');
          lane.fallback.load();
          lane.mute.setAttribute('aria-pressed', 'false');
          lane.loadAbort = undefined;
          if (url) {
            lane.status.textContent = 'Loading recording…';
            if (!files.has(url)) {
              const abort = new AbortController();
              files.set(url, { abort, decoded: decode(url, abort.signal) });
            }
            const file = files.get(url);
            lane.loadAbort = file.abort;
            void load(lane, url, channel, file);
          }
        }
        lane.start = start;
      }
      if (changed) {
        pause();
        position = 0;
        queuedSeek = undefined;
        updateTracks();
      }
    },
    canPlay(track, seconds) {
      const lane = lanes.get(track);
      return !live && !isLoading() && Boolean(lane?.buffer
        ? seconds < lane.start + lane.buffer.duration
        : lane?.url && !lane.fallback.hidden);
    },
    playAt(track, seconds) {
      const lane = lanes.get(track);
      if (lane?.buffer) {
        seek(seconds);
        void play();
      } else if (lane && !lane.fallback.hidden) {
        pause();
        lane.fallback.currentTime = Math.max(0, seconds - lane.start);
        void lane.fallback.play().catch(() => {});
      }
    },
  };
}

import { createDuplexPlayer } from './duplex.mjs';
import { createActivityView } from './activity.mjs';
import { createTrafficLog, renderJson } from './traffic.mjs';
import { createCatalogDecisionLog, hasCatalogTrigger } from './catalog-trigger.mjs';
import { agentPayload, audioTracks, voiceLabel } from './review-data.mjs';
import { formatTime } from './trace.mjs';
import { isTyping, readPreference, rememberPreference } from './preferences.mjs';

export function bindPlaybackKeys(player, enabled = () => true) {
  window.addEventListener('keydown', event => {
    if (!enabled() || event.defaultPrevented || event.repeat || event.isComposing) return;
    const target = event.target instanceof Element ? event.target : document.body;
    if (isTyping(target)) return;
    if (event.code !== 'Space' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (target.closest('button:not([data-play], .transcript-turn), summary, a, input')?.matches(':focus-visible')) return;
    if (player.togglePlayback()) event.preventDefault();
  });
}

export function createCallReview(root, { layout = [], onEvent, onPosition } = {}) {
  const get = id => root.querySelector('#' + id);
  const timeline = get('trace-timeline');
  const turnSetup = get('turn-setup');
  const turnSetupPrompt = get('turn-setup-prompt');
  const turnSetupJson = get('turn-setup-json');
  const catalogPercent = new Intl.NumberFormat('en', { style: 'percent', roundingMode: 'floor', maximumFractionDigits: 0 });
  let setup;
  let speakers = audioTracks;
  let playheadMs = 0;
  const playback = get('duplex');
  const isLive = () => playback.dataset.mode === 'live';

  // Only the playground shows the Diagnostics section.
  const trafficLog = get('traffic-toggle') && createTrafficLog(root);
  const transcriptList = get('conversation-transcript');
  const transcriptScroll = get('transcript-scroll');
  const transcriptEmpty = get('transcript-empty');
  const followButton = get('follow-playback');
  const catalogReadout = get('catalog-readout');
  const catalogLabel = get('catalog-readout-label');
  const catalogScore = get('catalog-readout-score');
  const catalogReadoutNote = get('catalog-readout-note');
  const catalogAnnouncement = get('catalog-announcement');
  let catalogDecisions;
  const duplex = createDuplexPlayer(playback, () => refreshTranscriptButtons(), showPlaybackTurn);
  const activityView = createActivityView(get('timeline-activity'), {
    place: insertTranscriptRow,
    select(time, row) {
      if (!isLive()) setFollowPlayback(false);
      duplex.seek(time / 1000);
      transcriptScroll.scrollTop += row.getBoundingClientRect().top - transcriptScroll.getBoundingClientRect().top - 4;
      lastTranscriptScroll = transcriptScroll.scrollTop;
    },
  });
  let transcriptRows = new Map();
  let currentTurn;
  let followPlayback = true;
  let replayReady = false;
  let lastTranscriptScroll = 0;

  const trafficToggle = get('traffic-toggle');
  const trafficContent = get('traffic-content');
  const trafficPreference = 'voice-lab-events-expanded';
  function setTrafficExpanded(expanded) {
    trafficContent.hidden = !expanded;
    trafficToggle.setAttribute('aria-expanded', String(expanded));
    if (expanded && followPlayback) trafficLog?.reveal();
  }
  if (trafficLog) {
    setTrafficExpanded(readPreference(trafficPreference) === 'true');
    trafficToggle.addEventListener('click', () => {
      const expanded = trafficContent.hidden;
      setTrafficExpanded(expanded);
      rememberPreference(trafficPreference, String(expanded));
    });
  }

  function followingLiveTranscript() {
    return isLive() && transcriptScroll.scrollHeight - transcriptScroll.clientHeight - transcriptScroll.scrollTop < 24;
  }

  function sizeTranscript() {
    if (!transcriptScroll.getClientRects().length) return;
    const transcript = transcriptScroll.getBoundingClientRect();
    const bottomPadding = parseFloat(getComputedStyle(transcriptScroll.parentElement).paddingBlockEnd);
    const available = Math.floor(window.innerHeight - (transcript.top + window.scrollY) - bottomPadding);
    const height = `${Math.max(0, available)}px`;
    if (transcriptScroll.style.getPropertyValue('--transcript-space') === height) return;
    const wasAtBottom = followingLiveTranscript();
    transcriptScroll.style.setProperty('--transcript-space', height);
    if (wasAtBottom) transcriptScroll.scrollTop = transcriptScroll.scrollHeight;
    if (followPlayback) revealTurn();
    lastTranscriptScroll = transcriptScroll.scrollTop;
  }

  const layoutObserver = new ResizeObserver(sizeTranscript);
  for (const element of [...layout,
    timeline.querySelector('.track-column'), followButton.parentElement]) {
    layoutObserver.observe(element);
  }
  window.addEventListener('resize', sizeTranscript);

  function turnAt(ms) {
    let latest;
    let active;
    for (const segment of transcriptRows.keys()) {
      if (!Number.isFinite(segment.startMs) || segment.startMs > ms) continue;
      if (!latest || segment.startMs >= latest.startMs) latest = segment;
      if (segment.endMs > ms && (!active || segment.startMs >= active.startMs)) active = segment;
    }
    return latest && !(latest.endMs > latest.startMs) ? latest : active;
  }

  function revealTurn() {
    if (!currentTurn) return;
    const viewport = transcriptScroll.getBoundingClientRect();
    const row = currentTurn.getBoundingClientRect();
    if (row.top >= viewport.top && row.bottom <= viewport.bottom) return;
    const delta = row.top < viewport.top || row.height > viewport.height
      ? row.top - viewport.top
      : row.bottom - viewport.bottom;
    transcriptScroll.scrollTop += delta;
    lastTranscriptScroll = transcriptScroll.scrollTop;
  }

  function syncCatalogReadout(elapsedMs, announce = false) {
    if (!catalogDecisions) return;
    const probability = catalogDecisions.at(elapsedMs);
    const state = probability >= catalogDecisions.threshold ? 'ready' : 'listening';
    if (catalogLabel.dataset.state !== state) {
      catalogLabel.dataset.state = state;
      catalogLabel.textContent = state === 'ready' ? 'Catalog ready' : 'Catalog trigger';
      if (announce) catalogAnnouncement.textContent = state === 'ready' ? 'Catalog ready' : 'Catalog below cutoff';
    }
    const score = probability === undefined ? 'Listening' : catalogPercent.format(probability);
    if (catalogScore.textContent !== score) catalogScore.textContent = score;
  }

  function showPlaybackTurn(seconds, ready, seeked, span, live) {
    playheadMs = Math.round(seconds * 1000);
    syncCatalogReadout(live ? Infinity : Math.round(seconds * 1000), live);
    activityView.clock(span * 1000, live ? seconds * 1000 : undefined);
    replayReady = ready;
    onPosition?.();
    const elapsed = ready ? seconds * 1000 : undefined;
    const turn = ready ? turnAt(elapsed) : undefined;
    trafficLog?.sync(elapsed, turn, followPlayback, seeked);
    const next = transcriptRows.get(turn)?.row;
    if (next === currentTurn) return;
    currentTurn?.removeAttribute('aria-current');
    currentTurn = next;
    currentTurn?.setAttribute('aria-current', 'true');
    if (followPlayback) revealTurn();
  }

  function setFollowPlayback(follow) {
    followPlayback = follow;
    followButton.hidden = follow;
  }

  function pauseFollowing() {
    if (replayReady && followPlayback) setFollowPlayback(false);
  }

  transcriptScroll.addEventListener('wheel', event => {
    if (event.deltaY) pauseFollowing();
  }, { passive: true });
  transcriptScroll.addEventListener('keydown', event => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key) ||
        (event.code === 'Space' && event.shiftKey)) {
      pauseFollowing();
    }
  });
  transcriptScroll.addEventListener('scroll', () => {
    const top = transcriptScroll.scrollTop;
    // Automatic scrolling records its position first, so any other movement is manual.
    if (Math.abs(top - lastTranscriptScroll) > 1) pauseFollowing();
    lastTranscriptScroll = top;
  }, { passive: true });
  const trafficScroll = get('traffic-scroll');
  trafficScroll?.addEventListener('wheel', pauseFollowing, { passive: true });
  trafficScroll?.addEventListener('touchmove', pauseFollowing, { passive: true });
  trafficScroll?.addEventListener('keydown', event => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) pauseFollowing();
  });

  followButton.addEventListener('click', () => {
    transcriptScroll.scrollTo({ top: transcriptScroll.scrollTop, behavior: 'instant' });
    lastTranscriptScroll = transcriptScroll.scrollTop;
    setFollowPlayback(true);
    transcriptScroll.focus({ preventScroll: true });
    revealTurn();
    trafficLog?.reveal();
  });

  function scrollTranscriptToEnd() {
    transcriptScroll.scrollTop = transcriptScroll.scrollHeight;
    lastTranscriptScroll = transcriptScroll.scrollTop;
  }

  function insertTranscriptRow(row, elapsed) {
    const follow = followingLiveTranscript();
    row.dataset.start = elapsed;
    const next = [...transcriptList.children].find(item => item !== row && Number(item.dataset.start) > elapsed);
    transcriptList.insertBefore(row, next ?? null);
    transcriptEmpty.hidden = true;
    if (follow) scrollTranscriptToEnd();
  }

  function displayTraffic(payload, elapsed, direction, followLatest = false, defer = false) {
    trafficLog?.add(payload, elapsed, direction, followLatest);
    onEvent?.(payload, direction);
    if (direction === 'received' && payload.type === 'session.started') {
      if (trafficLog && !catalogDecisions && hasCatalogTrigger(setup?.session ?? payload.session)) {
        catalogDecisions = createCatalogDecisionLog(setup?.editor?.catalogTriggerThreshold);
        catalogReadoutNote.textContent = `Observe only. ${catalogPercent.format(catalogDecisions.threshold)} cutoff.`;
        catalogReadout.title = catalogReadoutNote.textContent;
        syncCatalogReadout(0);
        catalogReadout.hidden = false;
      }
    }
    if (direction === 'received') catalogDecisions?.add(payload, elapsed);
    return Math.max(activityView.add(payload, elapsed, { defer }), catalogDecisions?.endMs ?? 0) / 1000;
  }

  function renderSegment(segment) {
    const { track, startMs } = segment;
    if (!Object.hasOwn(audioTracks, track)) return;
    const follow = followingLiveTranscript();
    let group = transcriptRows.get(segment);
    if (!group) {
      const row = document.createElement('li');
      row.dataset.track = track;
      row.innerHTML = `<button class="transcript-turn" type="button">
        <span class="turn-header"><span class="turn-speaker"></span><span class="transcript-time"></span></span>
        <span class="turn-text"></span>
      </button>`;
      const button = row.firstElementChild;
      button.disabled = !Number.isFinite(startMs) || !duplex.canPlay(track, startMs / 1000);
      row.querySelector('.turn-speaker').textContent = speakers[track];
      if (Number.isFinite(startMs)) {
        row.querySelector('.transcript-time').textContent = formatTime(startMs);
        button.addEventListener('click', event => {
          const selection = document.getSelection();
          if (event.detail && !selection?.isCollapsed && button.contains(selection?.anchorNode)) return;
          duplex.playAt(track, startMs / 1000);
          trafficLog?.sync(startMs, segment, followPlayback, true);
        });
      }
      group = { row, button, text: row.querySelector('.turn-text') };
      insertTranscriptRow(row, startMs);
      transcriptRows.set(segment, group);
    }
    group.text.textContent = segment.text;
    if (follow) scrollTranscriptToEnd();
  }

  function refreshTranscriptButtons() {
    for (const [{ track, startMs }, { button }] of transcriptRows) {
      button.disabled = !Number.isFinite(startMs) || !duplex.canPlay(track, startMs / 1000);
    }
  }

  function nameSpeakers(names) {
    speakers = names;
    for (const [track, name] of Object.entries(names)) {
      const lane = playback.querySelector(`[data-lane="${track}"]`);
      const mute = lane.querySelector('[data-mute]');
      lane.querySelector('strong').textContent = name;
      const who = name === 'You' ? 'your microphone' : name;
      mute.title = 'Mute or unmute ' + who;
      mute.setAttribute('aria-label', 'Mute ' + who);
      lane.querySelector('audio').setAttribute('aria-label', 'Recording of ' + who);
    }
  }

  function resetReview(summaries) {
    setup = undefined;
    nameSpeakers(audioTracks);
    trafficLog?.reset();
    turnSetup.hidden = true;
    turnSetup.open = false;
    turnSetupJson.open = false;
    turnSetupPrompt.open = true;
    transcriptList.replaceChildren();
    transcriptScroll.scrollTop = 0;
    lastTranscriptScroll = 0;
    replayReady = false;
    setFollowPlayback(true);
    currentTurn = undefined;
    transcriptRows = new Map();
    activityView.reset(summaries);
    catalogDecisions = undefined;
    catalogReadout.hidden = true;
    catalogAnnouncement.textContent = '';
    duplex.setActivityEnd(0);
    transcriptEmpty.textContent = 'Turns appear here as you talk.';
    transcriptEmpty.hidden = false;
    duplex.setTracks({}, 'Recording appears after the call.');
  }

  function showTurnSetup(value) {
    const { session, openingGreeting } = value;
    setup = value;
    const voice = session.audio?.output?.voice;
    const backend = session.delegation?.responses;
    get('turn-setup-voice').textContent = [
      voice ? voiceLabel(voice) : 'API default voice', backend && 'Responses enabled',
    ].filter(Boolean).join(' · ');
    turnSetupPrompt.hidden = !session.instructions;
    get('turn-setup-prompt-text').textContent = session.instructions ?? '';
    const context = get('turn-setup-context');
    context.replaceChildren();
    const entries = [
      ['Backend instructions', backend?.instructions],
      ['Opening greeting request', openingGreeting?.content],
      ...(session.input ?? []).map(item => [item.role === 'developer' ? 'Developer context' : item.role, item.content?.[0]?.text]),
    ];
    for (const [title, value] of entries) {
      if (!value) continue;
      const block = document.createElement('div');
      const label = document.createElement('strong');
      const text = document.createElement('p');
      label.textContent = title;
      text.textContent = value;
      block.append(label, text);
      context.append(block);
    }
    renderJson(get('turn-setup-payload'), agentPayload(setup));
    turnSetup.hidden = false;
  }


  return {
    player: duplex,
    get setup() { return setup; },
    get playheadMs() { return playheadMs; },
    get seekable() { return replayReady; },
    seek(ms) {
      setFollowPlayback(true);
      duplex.seek(ms / 1000);
      revealTurn();
      trafficLog?.reveal();
    },
    load(data, summaries) {
      resetReview(summaries);
      if (data.speakers) nameSpeakers(data.speakers);
      transcriptEmpty.textContent = 'No transcript was saved.';
      if (data.setup) showTurnSetup(data.setup);
      for (const segment of data.segments) renderSegment(segment);
      let end = 0;
      for (const { payload, elapsedMs, direction } of data.events) end = displayTraffic(payload, elapsedMs, direction, false, true);
      activityView.finish();
      duplex.setActivityEnd(end);
      duplex.setTracks(data.tracks, 'No recording for this channel.');
    },
    reset: resetReview,
    setSetup: showTurnSetup,
    addSegment: renderSegment,
    addEvent(payload, elapsed, direction) {
      duplex.setActivityEnd(displayTraffic(payload, elapsed, direction, true));
    },
    finish() { activityView.finish(); },
    endLive() {
      duplex.endLive();
      catalogAnnouncement.textContent = '';
    },
  };
}

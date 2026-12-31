export const defaultCatalogTriggerThreshold = 0.75;
const transcriptEvent = 'session.input_transcript.delta';
const question = {
  type: 'predicate',
  name: 'catalog_ready',
  instructions: 'Has the caller given enough detail for a lookup in the demo catalog? Look for a jacket, backpack, or headphones and either a specific price or availability question, or a use case and a concrete requirement such as budget or size. A category alone is too early. Respect corrections, canceled requests, and questions the conversation has already answered.',
};

export const catalogTrigger = {
  type: 'decisions',
  event_type: transcriptEvent,
  decisions: { questions: [question] },
};

export function hasCatalogTrigger(session) {
  return Array.isArray(session?.triggers) && session.triggers.some(trigger =>
    trigger?.type === 'decisions' && trigger.event_type === transcriptEvent &&
    Array.isArray(trigger.decisions?.questions) &&
    trigger.decisions.questions.some(item => item?.type === question.type && item.name === question.name));
}

export const isProbability = value => Number.isFinite(value) && value >= 0 && value <= 1;

export function resolveCatalogTriggerThreshold(value) {
  return isProbability(value) ? value : defaultCatalogTriggerThreshold;
}

export function createCatalogDecisionLog(threshold) {
  const sources = new Map();
  const scores = [];
  let latestSource = 0;

  return {
    threshold: resolveCatalogTriggerThreshold(threshold),
    get endMs() { return scores.at(-1)?.elapsedMs ?? 0; },
    add(payload, elapsedMs) {
      if (payload.type === transcriptEvent && typeof payload.event_id === 'string') {
        if (!sources.has(payload.event_id)) sources.set(payload.event_id, sources.size + 1);
        return;
      }
      if (payload.type !== 'decision.event' || payload.delegation_id != null ||
          payload.source_event_type !== transcriptEvent || payload.event?.type !== 'decision.completed' ||
          !Number.isFinite(elapsedMs) || elapsedMs < 0) return;

      const order = sources.get(payload.source_event_id);
      const answers = payload.event.decision?.answers;
      if (!order || order <= latestSource || !Array.isArray(answers)) return;
      const probability = answers.find(answer => answer?.name === question.name && answer.type === question.type)?.probability;
      if (!isProbability(probability)) return;
      // A decision about an earlier fragment can arrive after a newer decision.
      latestSource = order;
      if (scores.at(-1)?.probability !== probability) scores.push({ elapsedMs, probability });
    },
    at(elapsedMs) {
      return scores.findLast(score => score.elapsedMs <= elapsedMs)?.probability;
    },
  };
}

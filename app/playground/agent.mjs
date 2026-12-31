import {
  catalogTrigger, defaultCatalogTriggerThreshold, hasCatalogTrigger, isProbability, resolveCatalogTriggerThreshold,
} from '../shared/catalog-trigger.mjs';

// Built-in API voices listed in the GPT-Live conversations guide.
export const voiceGroups = {
  'English': 'pearl quartz ripple halo vesper aabha willow stone gleam meridian beacon delta cinder',
  'Arabic': 'yomna nader',
  'French': 'brise sillage',
  'German': 'nuri juni flitz',
  'Hindi': 'nira',
  'Japanese': 'harema shida',
  'Korean': 'noeul sandeul',
  'Mandarin Chinese': 'bailin tanyang',
  'Portuguese': 'bossa tempo',
  'Spanish': 'calandria compas hornero luciernaga destello senda lino',
  'Turkish': 'yaz orkun',
};
const voiceNames = new Set(Object.values(voiceGroups).flatMap(group => group.split(' ')));

export const model = 'gpt-live-1.2';
export const presets = {
  backchannels: {
    'Quiet listener': 'Listen silently while the caller speaks. Wait until they finish before responding.',
    'Occasional cues': 'Offer an occasional quiet “mm-hmm” between thoughts while the caller keeps the floor.',
  },
  interruptions: {
    'Yield quickly': 'Pause when the caller starts a question, correction, or new thought. Let them finish before you respond. Brief listening sounds are welcome.',
    'Distinguish listening cues': 'Continue if the caller says a brief “mm-hmm” or “yeah” to show they are following. Yield if they ask a question, correct you, or say to stop. Brief listening sounds are welcome.',
  },
};

export const defaults = {
  voice: 'willow',
  greeting: 'Hi! What would you like to talk about?',
  instructions: 'Have a natural voice conversation. Keep replies brief unless the user asks for detail.',
  context: '',
  backchannels: presets.backchannels['Occasional cues'],
  interruptions: presets.interruptions['Yield quickly'],
};

export const backendDefaults = {
  enabled: false,
  webSearch: true,
  catalog: true,
  instructions: 'Use the local catalog for demo store inventory. Use web search for current information outside the catalog. Base your answer on the tool results, and say when a result is missing or uncertain. Give the voice agent a brief answer.',
};

export const demoCatalog = [
  { category: 'jacket', name: 'Harbor rain shell', price: 79 },
  { category: 'jacket', name: 'Ridge fleece jacket', price: 54 },
  { category: 'backpack', name: 'Daybreak 18 L', price: 49 },
  { category: 'backpack', name: 'Ridge 24 L', price: 69 },
  { category: 'headphones', name: 'Metro wireless headphones', price: 89 },
  { category: 'headphones', name: 'Studio wired headphones', price: 45 },
];

export const catalogCategories = [...new Set(demoCatalog.map(item => item.category))];

const catalogTool = {
  type: 'function',
  name: 'search_catalog',
  description: 'Search the voice lab demo store by category and optional maximum price in USD.',
  strict: true,
  parameters: {
    type: 'object',
    properties: {
      category: { type: 'string', enum: catalogCategories },
      max_price: { type: ['number', 'null'], description: 'Budget in USD, or null for no limit.' },
    },
    required: ['category', 'max_price'],
    additionalProperties: false,
  },
};

function buildDelegation(settings = backendDefaults) {
  if (!settings || typeof settings !== 'object' || typeof settings.enabled !== 'boolean') {
    throw new Error('Invalid backend agent settings.');
  }
  if (!settings.enabled) return;
  const { webSearch, catalog, instructions } = settings;
  if (typeof webSearch !== 'boolean' || typeof catalog !== 'boolean' ||
      typeof instructions !== 'string' || instructions.length > 3000) {
    throw new Error('Invalid backend agent settings.');
  }
  const tools = [...(webSearch ? [{ type: 'web_search' }] : []), ...(catalog ? [catalogTool] : [])];
  return {
    type: 'responses',
    responses: {
      model: 'gpt-6-luna',
      instructions: instructions.trim() || backendDefaults.instructions,
      tools,
    },
  };
}

const delegationPolicyHeading = 'Delegation policy: ';
const unavailablePolicy = 'Backend delegation and external lookups are unavailable. Do not delegate or claim to be checking external sources. If asked for a lookup, say you cannot perform it in this conversation.';
const groundedLookupPolicy = 'Only report progress confirmed by the backend. If a lookup fails or no result is available, say you could not verify it.';

function voiceDelegationPolicy(delegation) {
  if (!delegation) return unavailablePolicy;
  const tools = delegation.responses.tools;
  const catalog = tools.some(tool => tool.name === 'search_catalog');
  const webSearch = tools.some(tool => tool.type === 'web_search');
  return [
    'Delegate research and lookups to the backend. Use its findings before answering.',
    catalog && 'Delegate questions about demo store inventory, including jacket, backpack, and headphone prices.',
    webSearch && 'Delegate questions that need current web information.',
    !catalog && 'The demo catalog is unavailable.',
    !webSearch && 'Live web search is unavailable.',
    groundedLookupPolicy,
  ].filter(Boolean).join(' ');
}

export function prepareSession(settings = {}) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Invalid agent settings.');
  const values = Object.fromEntries(Object.entries(defaults).map(([field, fallback]) => {
    const value = Object.hasOwn(settings, field) ? settings[field] : fallback;
    if (typeof value !== 'string' || value.length > (field === 'instructions' || field === 'context' ? 3000 : 600)) {
      throw new Error('Invalid agent settings.');
    }
    return [field, field === 'greeting' ? value : value.trim()];
  }));
  const { voice, instructions, context, backchannels, interruptions } = values;
  if (voice && !voiceNames.has(voice)) throw new Error('Choose a listed GPT-Live voice.');

  const { catalogTrigger: observeCatalog = false, catalogTriggerThreshold = defaultCatalogTriggerThreshold } = settings;
  if (typeof observeCatalog !== 'boolean') throw new Error('Invalid catalog trigger setting.');
  if (!isProbability(catalogTriggerThreshold) ||
      catalogTriggerThreshold !== Math.round(catalogTriggerThreshold * 100) / 100) {
    throw new Error('Choose a whole percentage from 0% to 100% for the catalog trigger cutoff.');
  }
  const delegation = buildDelegation(settings.backend);
  const delegationPolicy = voiceDelegationPolicy(delegation);
  const prompt = [
    instructions,
    backchannels && `Backchannel policy: ${backchannels}`,
    interruptions && `Interruption policy: ${interruptions}`,
    delegationPolicyHeading + delegationPolicy,
  ].filter(Boolean).join('\n\n');
  const input = context ? [{
    type: 'message', role: 'developer', content: [{ type: 'input_text', text: context }],
  }] : [];
  return {
    session: {
      model,
      ...(voice && { audio: { output: { voice } } }),
      ...(prompt && { instructions: prompt }),
      ...(input.length && { input }),
      ...(delegation && { delegation }),
      ...(observeCatalog && { triggers: [catalogTrigger] }),
    },
    editor: {
      version: 1,
      settings: { ...values, backend: backendSettings(delegation?.responses), catalogTrigger: observeCatalog },
      ...(observeCatalog && { catalogTriggerThreshold }),
    },
  };
}

export function voicePromptBoundary(prompt) {
  const index = (`\n\n${prompt}`).lastIndexOf(`\n\n${delegationPolicyHeading}`);
  return index < 0 ? prompt.length : Math.max(0, index - 2);
}

export function buildGreeting(greeting) {
  if (!greeting.trim()) return;
  return {
    type: 'session.instructions.append',
    event_id: 'opening_greeting',
    delegation_id: null,
    content: `Read the following exactly, without adding an introduction. Then pause and listen. <say>${greeting}</say>`,
  };
}

function backendSettings(responses) {
  return responses ? {
    enabled: true,
    webSearch: responses.tools?.some(tool => tool.type === 'web_search') ?? false,
    catalog: responses.tools?.some(tool => tool.name === 'search_catalog') ?? false,
    instructions: responses.instructions ?? backendDefaults.instructions,
  } : { ...backendDefaults };
}

export function forkSettings(session, editor) {
  const triggerSettings = {
    catalogTrigger: hasCatalogTrigger(session),
    catalogTriggerThreshold: resolveCatalogTriggerThreshold(editor?.catalogTriggerThreshold),
  };
  if (editor?.version === 1 && editor.settings) return { ...editor.settings, ...triggerSettings };
  return { ...defaults, backend: backendSettings(session.delegation?.responses), ...triggerSettings };
}

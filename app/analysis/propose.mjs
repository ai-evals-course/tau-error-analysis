import { isHighlight, messageText } from '../shared/text.mjs';
import { objectSchema } from './infer-codes.mjs';

const maxPerTrace = 2;
const roles = { user: 'CUSTOMER', assistant: 'AGENT', tool: 'TOOL' };

function formatTrace({ script, toolSummaries, transcript, messages }) {
  const lines = messages?.map((message, index) => {
    const text = messageText(message);
    return `[${index}] ${roles[message.role]}: ` + (message.role === 'tool' && text.length > 900 ? text.slice(0, 900) + '…' : text);
  });
  return [
    script && 'CUSTOMER SCRIPT (agent cannot see): ' + JSON.stringify(script),
    toolSummaries && 'TOOL SUMMARIES:\n' + Object.values(toolSummaries).map(text => '- ' + text).join('\n'),
    lines ? 'MESSAGES:\n' + lines.join('\n') : 'TRANSCRIPT (seconds SPEAKER text):\n' + transcript,
  ].filter(Boolean).join('\n\n');
}

// Find the model's quote in the message it named, or else in any message.
function findQuote(messages, named, quote) {
  const words = quote?.trim().toLowerCase();
  if (!words) return;
  for (const message of [named, ...messages.keys()]) {
    const source = messages[message] ? messageText(messages[message]) : '';
    const start = source.toLowerCase().indexOf(words);
    const end = start + words.length;
    const highlight = { message, start, end, quote: source.slice(start, end) };
    if (isHighlight(highlight, messages)) return highlight;
  }
}

const proposalSchema = objectSchema({
  proposals: {
    type: 'array',
    items: objectSchema({
      message: { type: ['integer', 'null'] },
      atSec: { type: ['number', 'null'], minimum: 0, maximum: 86_400 },
      quote: { type: ['string', 'null'] },
      // The model argues against each suggestion before it rates it. Only clear matches are kept.
      evidence: { type: 'string' },
      excuse: { type: 'string' },
      excuseStrength: { type: 'string', enum: ['none', 'weak', 'strong'] },
      confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
      text: { type: 'string' },
      repeats: { type: 'boolean' },
    }),
  },
});

// What the Suggest notes box in Settings holds until someone edits it.
export const defaultSuggestPrompt = `You are helping a human reviewer who reads customer service conversations and writes notes about what went wrong. userNotes holds their notes. Decide whether this one conversation clearly contains the same problem as one of those notes.

Many conversations contain none, and an empty list is a good answer. A wrong suggestion wastes the reviewer's time, so when in doubt, leave it out.

The reviewer's notes decide what counts as a problem. Do not add problems of your own.

For each proposal:
- It must be the same problem as a note, and not just a similar topic.
- evidence says what in the conversation proves it. Read the whole conversation first, because the agent may deal with it in another message.
- excuse is the best reason the reviewer might say "that's fine" here. excuseStrength is strong if the agent had an understandable reason at that point, such as checking details after a lookup failed, or if the customer already had the information or did not need it. It is weak if the reason does not really excuse it, and none if there is no reason. Policy allowing or requiring what the agent did is a strong excuse only when the note is about breaking a rule.
- confidence is high only if every part of the note is true of this conversation and the reviewer would agree without discussion. Otherwise it is medium or low.
- text is the note to suggest. Keep it succinct but readable. Don't assume the reader knows this conversation, so say what went wrong in plain words, with the details needed to follow it, such as the item or the request. Reuse the wording of the matching note where it fits, and only state what the conversation shows.

Rules:
- policy is the agent's policy. Check it before saying the agent broke a rule. When policy is null, do not judge whether the agent followed policy.
- The customer script and tool summaries are background. The agent never saw the script, so never use it as evidence.
- In voice transcripts, a time is when a turn starts, and the agent may keep talking while a tool runs. Never use the order of a turn and a tool call close to it as evidence.`;

// These rules stay out of the box, so an edit there can't break highlights, times or filtering.
const formatRules = `Format:
- For text conversations, message is the [index] of the message showing the problem, quote is a short exact substring of it (at most 120 characters), and atSec is null.
- For voice transcripts, atSec is when it happens in seconds, quote is a short exact phrase from that turn, and message is null.
- Set confidence to "high" only when you are sure the reviewer would agree; set excuseStrength to "strong" if the agent had a good reason (only high-confidence, non-strong-excuse proposals are shown).
- repeats is true if dismissed or existingOnTrace already holds this problem, even in other words or about another moment.
- Return at most ${maxPerTrace} proposals.`;

export async function proposeForTrace({ trace, userNotes, existingOnTrace = [], dismissed = [], ask, prompt = defaultSuggestPrompt }) {
  const { messages, policy = null } = trace;
  const texts = notes => notes.map(({ text }) => text);
  // The parts every trace in a search shares come first, so OpenAI can cache them.
  const input = {
    policy,
    userNotes: userNotes.slice(-30).map(({ text, highlight }) => ({ text, quote: highlight?.quote })),
    kind: messages ? 'text' : 'voice',
    dismissed: texts(dismissed),
    existingOnTrace: texts(existingOnTrace),
    conversation: formatTrace(trace),
  };
  const { proposals } = await ask({ instructions: prompt + '\n\n' + formatRules, input, schemaName: 'trace_proposals', schema: proposalSchema });
  // Saving a trace's notes fails past 2000 characters, so a long suggestion is dropped.
  return proposals.filter(({ text, confidence, excuseStrength, repeats }) => text.trim() && text.length <= 500 && confidence === 'high' && excuseStrength !== 'strong' && !repeats)
    .slice(0, maxPerTrace).map(({ text, message, atSec, quote }) => {
      const highlight = messages && findQuote(messages, message, quote);
      return {
        text: text.trim(),
        atMs: messages || atSec === null ? null : Math.round(atSec * 1000),
        ...(highlight ? { highlight } : !messages && quote && { quote }),
      };
    });
}

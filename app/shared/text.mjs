const isPrimitive = value => value === null || typeof value !== 'object';

function isFlat(value, depth = 0) {
  if (isPrimitive(value)) return true;
  if (depth >= 2) return false;
  if (Array.isArray(value)) return value.length <= 6 && value.every(isPrimitive);
  const entries = Object.entries(value);
  return entries.length <= 8 && entries.every(([, child]) => isFlat(child, depth + 1));
}

function inlineItem(value) {
  const text = inlineValue(value);
  return value && typeof value === 'object' && !Array.isArray(value) ? '(' + text + ')' : text;
}

function inlineValue(value, skipKey, skipVal) {
  if (isPrimitive(value)) return String(value);
  if (Array.isArray(value)) return value.length ? value.map(inlineItem).join(', ') : 'none';
  const entries = Object.entries(value)
    .filter(([key, child]) => child !== '' && child !== undefined && !(key === skipKey && String(child) === String(skipVal)));
  if (!entries.length) return 'none';
  return entries.map(([key, child]) => key + ': ' + inlineItem(child)).join(', ');
}

// Formats structured tool args/results into compact, human-readable lines without JSON noise.
export function formatValue(value, indent = '') {
  if (isPrimitive(value)) return indent + String(value);
  if (Array.isArray(value)) {
    if (!value.length) return indent + 'none';
    if (value.every(isPrimitive)) return indent + value.map(String).join(', ');
    return value.map(item => isFlat(item)
      ? indent + '- ' + inlineValue(item)
      : indent + '-\n' + formatValue(item, indent + '  ')).join('\n');
  }
  const entries = Object.entries(value).filter(([, child]) => child !== '' && child !== undefined);
  if (!entries.length) return indent + 'none';
  return entries.map(([key, child]) => {
    if (isPrimitive(child)) return `${indent}${key}: ${String(child)}`;
    if (isFlat(child)) return `${indent}${key}: ${inlineValue(child, 'item_id', key)}`;
    return `${indent}${key}:\n${formatValue(child, indent + '  ')}`;
  }).join('\n');
}

export function formatCall(name, input = {}) {
  const args = Object.entries(input)
    .map(([key, value]) => key + ': ' + (Array.isArray(value) ? '[' + value.map(inlineItem).join(', ') + ']' : inlineItem(value)))
    .join(', ');
  return name + '(' + args + ')';
}

function readable(content) {
  try {
    return formatValue(JSON.parse(content));
  } catch {
    return content;
  }
}

export function resultPreview(content) {
  if (!content) return 'Nothing returned';
  return readable(content).replace(/\s+/g, ' ').trim();
}

function tokenSpan(className, text) {
  const node = document.createElement('span');
  node.className = className;
  node.textContent = text;
  return node;
}

// Renders tool calls with syntax spans whose textContent matches formatCall() exactly.
export function renderToolCalls(calls) {
  const fragment = document.createDocumentFragment();
  for (const [index, { name, input = {} }] of calls.entries()) {
    if (index) fragment.append('\n');
    fragment.append(tokenSpan('call-name', name), tokenSpan('call-punct', '('));
    const entries = Object.entries(input);
    for (const [position, [key, value]] of entries.entries()) {
      const arg = document.createElement('span');
      arg.className = 'call-arg';
      const formatted = Array.isArray(value) ? '[' + value.map(inlineItem).join(', ') + ']' : inlineItem(value);
      arg.append(tokenSpan('call-key', key), tokenSpan('call-punct', ': '), tokenSpan('call-val', formatted));
      if (position < entries.length - 1) arg.append(tokenSpan('call-punct', ', '));
      fragment.append(arg);
    }
    fragment.append(tokenSpan('call-punct', ')'));
  }
  return fragment;
}

// Renders formatValue() text with key/value spans whose textContent matches the input string exactly.
export function renderToolData(text) {
  const fragment = document.createDocumentFragment();
  const pattern = /(^[ \t]*(?:- )?|, |\(|(?<=: ))([A-Za-z0-9_#][A-Za-z0-9_# -]{0,31})(: |:$)/gm;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    if (start > last) fragment.append(tokenSpan('call-val', text.slice(last, start)));
    if (match[1]) fragment.append(tokenSpan('call-punct', match[1]));
    fragment.append(tokenSpan('call-key', match[2]), tokenSpan('call-punct', match[3]));
    last = start + match[0].length;
  }
  if (last < text.length) fragment.append(tokenSpan('call-val', text.slice(last)));
  return fragment;
}

// The text the page shows for a message. A highlight's start and end count from its first character.
export function messageText({ role, content, toolCalls = [] }) {
  if (role === 'tool') return readable(content ?? '');
  return [content, ...toolCalls.map(({ name, input }) => formatCall(name, input))].filter(Boolean).join('\n');
}

// A quote holds the source text. The page shows bold instead of its asterisks, so a shown quote leaves them out.
export const shownQuote = quote => quote.replaceAll('**', '');

export const maxQuote = 2000;

export function isHighlight(highlight, messages) {
  const { message, start, end, quote } = highlight ?? {};
  return Number.isSafeInteger(message) && Number.isSafeInteger(start) && Number.isSafeInteger(end)
    && start >= 0 && end > start && typeof quote === 'string' && Boolean(quote.trim()) && quote.length <= maxQuote
    && Boolean(messages?.[message]) && messageText(messages[message]).slice(start, end) === quote;
}

import { element } from '../shared/preferences.mjs';
import { isHighlight, maxQuote, messageText, renderToolCalls, renderToolData, resultPreview } from '../shared/text.mjs';
import { parseMarkdown, renderMarkdown } from '../shared/markdown.mjs';

const speakers = { user: 'Customer', assistant: 'Agent', tool: 'Tool' };
const draftId = 'draft';

export function createConversation(root, { onHighlight, onProblem, onNote }) {
  const list = root.querySelector('#messages');
  const policy = root.querySelector('#agent-policy');
  let messages = [];
  let summaries = {};
  let nodes = [];
  let painted = new Set();

  function renderMessage(node, message) {
    if (message.role === 'tool') node.replaceChildren(renderToolData(messageText(message)));
    else if (message.toolCalls?.length) {
      node.replaceChildren(
        ...(message.content ? [document.createTextNode(message.content + '\n')] : []),
        renderToolCalls(message.toolCalls),
      );
    } else node.replaceChildren(renderMarkdown(node.markdown));
  }

  function textNode(index) {
    const message = messages[index];
    const node = element('div', 'message-text');
    if (message.role !== 'tool' && !message.toolCalls?.length) node.markdown = parseMarkdown(messageText(message));
    renderMessage(node, message);
    nodes[index] = node;
    return node;
  }

  function resultRow(index) {
    const row = element('details', 'tool-result');
    const summary = element('summary');
    summary.append(element('span', 'result-label', messages[index].error ? 'Error' : 'Result'),
      element('span', 'result-preview', resultPreview(messages[index].content)));
    row.append(summary, textNode(index));
    return row;
  }

  function addRow(role, ...content) {
    const row = element('li', 'message');
    row.dataset.role = role;
    row.append(element('span', 'message-speaker', speakers[role]), ...content);
    list.append(row);
  }

  function toolGroup(items) {
    const names = items.flatMap(({ message }) => message.toolCalls.map(({ name }) => name));
    const calls = items.map(({ index, results }) => {
      const item = element('div', 'tool-call');
      item.append(textNode(index), ...results.map(resultRow));
      return item;
    });
    if (names.length === 1) return calls[0];
    const group = element('details', 'tool-group');
    const summary = element('summary');
    summary.append(
      element('span', 'tool-group-count', names.length + ' tool calls'),
      element('span', 'tool-group-names', names.join(', ')),
    );
    const groupItems = element('div', 'tool-group-items');
    groupItems.append(...calls);
    group.append(summary, groupItems);
    return group;
  }

  function render() {
    nodes = [];
    painted = new Set();
    list.replaceChildren();
    for (let index = 0; index < messages.length;) {
      if (messages[index].toolCalls?.length) {
        const start = index;
        const items = [];
        while (index < messages.length && messages[index].toolCalls?.length) {
          const item = { index, message: messages[index], results: [] };
          index += 1;
          while (index < messages.length && messages[index].role === 'tool') {
            item.results.push(index);
            index += 1;
          }
          items.push(item);
        }
        const note = summaries[String(start)];
        addRow('tool', ...(note ? [element('p', 'tool-summary', note)] : []), toolGroup(items));
        continue;
      }
      addRow(messages[index].role, textNode(index));
      index += 1;
    }
  }

  function paint(index, highlights) {
    const node = nodes[index];
    const parsed = node.markdown;
    renderMessage(node, messages[index]);
    if (!highlights.length) return;
    const sourceAt = r => parsed ? parsed.map[r] : r;
    const marksAt = r => highlights.filter(highlight => highlight.start <= sourceAt(r) && sourceAt(r) < highlight.end);
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const texts = [];
    for (let current = walker.nextNode(); current; current = walker.nextNode()) texts.push(current);
    let offset = 0;
    for (const textNode of texts) {
      const length = textNode.length;
      const cuts = [0];
      for (let k = 1; k < length; k++) {
        const before = marksAt(offset + k - 1).map(({ id }) => id).join(' ');
        const after = marksAt(offset + k).map(({ id }) => id).join(' ');
        if (before !== after) cuts.push(k);
      }
      cuts.push(length);
      const fragment = document.createDocumentFragment();
      for (let c = 0; c < cuts.length - 1; c++) {
        const piece = document.createTextNode(textNode.data.slice(cuts[c], cuts[c + 1]));
        const inside = marksAt(offset + cuts[c]);
        if (!inside.length) fragment.append(piece);
        else {
          const mark = element('mark');
          mark.dataset.notes = inside.map(({ id }) => id).join(' ');
          if (inside.every(({ proposed }) => proposed)) mark.dataset.proposed = '';
          mark.append(piece);
          fragment.append(mark);
        }
      }
      textNode.replaceWith(fragment);
      offset += length;
    }
  }

  // Works out which message holds the selection. A triple click can end just inside the next one.
  function readSelection() {
    const selection = document.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (!range.intersectsNode(list)) return;
    const found = [];
    for (const [index, node] of nodes.entries()) {
      if (!node?.checkVisibility() || !range.intersectsNode(node)) continue;
      const before = document.createRange();
      before.selectNodeContents(node);
      const length = node.textContent.length;
      const offset = (container, position) => {
        if (!node.contains(container)) return;
        before.setEnd(container, position);
        return before.toString().length;
      };
      let start = offset(range.startContainer, range.startOffset) ?? 0;
      let end = offset(range.endContainer, range.endOffset) ?? length;
      const text = node.textContent;
      while (start < end && /\s/.test(text[start])) start += 1;
      while (end > start && /\s/.test(text[end - 1])) end -= 1;
      if (end > start) {
        const map = node.markdown?.map;
        const source = messageText(messages[index]);
        const from = map ? map[start] : start;
        const to = map ? map[end - 1] + 1 : end;
        found.push({ message: index, start: from, end: to, quote: source.slice(from, to) });
      }
    }
    if (!found.length) return;
    if (found.length > 1) onProblem('Highlight words in one message at a time.');
    else if (found[0].quote.length > maxQuote) onProblem('Highlight fewer words, up to ' + maxQuote + ' characters.');
    else onHighlight(found[0]);
  }

  let pressed = false;
  let timer;
  const readSoon = delay => {
    clearTimeout(timer);
    timer = setTimeout(readSelection, delay);
  };
  // A mouse finishes a selection when it's released. Touch handles and the keyboard only report changes.
  document.addEventListener('pointerdown', () => { pressed = true; });
  document.addEventListener('pointerup', () => { pressed = false; if (!root.hidden) readSoon(0); });
  document.addEventListener('pointercancel', () => { pressed = false; });
  document.addEventListener('selectionchange', () => { if (!pressed && !root.hidden) readSoon(500); });

  list.addEventListener('click', event => {
    const id = event.target.closest?.('mark')?.dataset.notes.split(' ').find(id => id !== draftId);
    if (id && document.getSelection().isCollapsed) onNote(id);
  });

  return {
    load(trace) {
      messages = trace.messages;
      summaries = trace.toolSummaries ?? {};
      policy.open = false;
      policy.querySelector('p').textContent = trace.policy ?? '';
      policy.hidden = !trace.policy;
      render();
    },
    show(notes, draft, editing, proposals = []) {
      const highlights = notes.filter(note => note.highlight && note.id !== editing).map(note => ({ id: note.id, ...note.highlight }));
      for (const item of proposals) {
        if (item.highlight && item.id !== editing) highlights.push({ id: item.id, proposed: true, ...item.highlight });
      }
      if (draft) highlights.push({ id: draftId, ...draft });
      const byMessage = Map.groupBy(highlights.filter(highlight => isHighlight(highlight, messages)), ({ message }) => message);
      for (const index of new Set([...painted, ...byMessage.keys()])) paint(index, byMessage.get(index) ?? []);
      painted = new Set(byMessage.keys());
    },
    jump(id) {
      const marks = [...list.querySelectorAll('mark')].filter(mark => mark.dataset.notes.split(' ').includes(id));
      for (const mark of list.querySelectorAll('[data-active]')) mark.removeAttribute('data-active');
      if (!marks.length) return;
      for (let folded = marks[0].closest('details'); folded; folded = folded.parentElement?.closest('details')) {
        folded.open = true;
      }
      for (const mark of marks) mark.dataset.active = '';
      marks[0].scrollIntoView({ block: 'center' });
    },
  };
}

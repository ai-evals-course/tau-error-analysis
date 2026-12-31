import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { parseMarkdown } from './markdown.mjs';
import { isHighlight, messageText } from './text.mjs';
import { datasetFolder } from './dataset.mjs';
import { join } from 'node:path';

function renderedOf(parsed) {
  let out = '';
  const walk = runs => { for (const run of runs) out += run.text; };
  for (const block of parsed.blocks) {
    if (block.type === 'text') walk(block.runs);
    else for (const row of block.rows) for (const cell of row) walk(cell);
  }
  return out;
}

function sourceRange(map, start, end) {
  return { start: map[start], end: map[end - 1] + 1 };
}

test('bold and a table keep source offsets', () => {
  const source = 'For order **#W1**, see:\n\n| Item | Price |\n|---|---|\n| **Kettle** | $4 |\n';
  const parsed = parseMarkdown(source);
  const rendered = renderedOf(parsed);
  assert.equal(rendered.includes('**'), false);
  assert.equal(rendered.includes('|'), false);
  assert.equal(parsed.blocks.some(block => block.type === 'table'), true);
  assert.equal(rendered.length, parsed.map.length);
  for (let i = 0; i < rendered.length; i++) assert.equal(rendered[i], source[parsed.map[i]]);

  const bold = rendered.indexOf('#W1');
  const mapped = sourceRange(parsed.map, bold, bold + 3);
  assert.equal(source.slice(mapped.start, mapped.end), '#W1');

  const cell = rendered.indexOf('Kettle');
  const price = rendered.indexOf('$4') + 2;
  const across = sourceRange(parsed.map, cell, price);
  assert.equal(source.slice(across.start, across.end), 'Kettle** | $4');
  assert.equal(isHighlight({ message: 0, ...across, quote: source.slice(across.start, across.end) }, [{ role: 'assistant', content: source }]), true);
});

const folder = datasetFolder();
const hasText = existsSync(join(folder, 'text', 'retail.json')) && existsSync(join(folder, 'text', 'airline.json'));

test('all text chats keep highlight offsets, including bold and tables', { skip: !hasText }, () => {
  let chats = 0;
  let checked = 0;
  let boldCrossings = 0;
  let tableCrossings = 0;
  for (const name of ['retail', 'airline']) {
    const data = JSON.parse(readFileSync(join(folder, 'text', name + '.json'), 'utf8'));
    chats += data.simulations.length;
    for (const simulation of data.simulations) {
      const messages = simulation.messages ?? [];
      for (const [index, message] of messages.entries()) {
        if (message.role === 'tool' || message.toolCalls?.length || typeof message.content !== 'string') continue;
        const source = messageText(message);
        const parsed = parseMarkdown(source);
        const rendered = renderedOf(parsed);
        assert.equal(rendered.length, parsed.map.length);
        for (let i = 0; i < rendered.length; i++) assert.equal(rendered[i], source[parsed.map[i]]);
        for (let i = 1; i < parsed.map.length; i++) assert.ok(parsed.map[i] > parsed.map[i - 1]);
        assert.equal(/\*\*|\|/.test(rendered), false);

        const spans = [];
        const bold = rendered.search(/\S/);
        if (bold !== -1) spans.push([bold, Math.min(rendered.length, bold + 12)]);
        if (source.includes('**')) {
          const open = source.indexOf('**');
          const close = source.indexOf('**', open + 2);
          const from = parsed.map.findIndex(offset => offset >= open);
          const to = parsed.map.findIndex(offset => offset >= close);
          if (from > 0 && to > from) {
            spans.push([from - 1, Math.min(rendered.length, to + 1)]);
            boldCrossings++;
          }
        }
        const table = parsed.blocks.find(block => block.type === 'table');
        if (table && table.rows.length > 1 && table.rows[0].length > 1) {
          const header = table.rows[0][0].map(run => run.text).join('');
          const next = table.rows[1].at(-1).map(run => run.text).join('');
          const from = rendered.indexOf(header);
          const to = rendered.indexOf(next, from) + next.length;
          if (from !== -1 && next && to > from) {
            spans.push([from, to]);
            tableCrossings++;
          }
        }
        for (const [start, end] of spans) {
          if (end <= start) continue;
          const mapped = sourceRange(parsed.map, start, end);
          const quote = source.slice(mapped.start, mapped.end);
          assert.equal(isHighlight({ message: index, ...mapped, quote }, messages), true);
          const painted = rendered.split('').filter((_, r) => mapped.start <= parsed.map[r] && parsed.map[r] < mapped.end).join('');
          assert.equal(painted, rendered.slice(start, end));
          checked++;
        }
      }
    }
  }
  assert.equal(chats, 139);
  assert.ok(boldCrossings > 0);
  assert.ok(tableCrossings > 0);
  assert.ok(checked > 0);
});

test('selections that start or end next to ** or | map back to the source', () => {
  const source = 'Reply **yes** now.\n\n| Item | Price |\n|---|---|\n| Kettle | $4 |\n';
  const parsed = parseMarkdown(source);
  const rendered = renderedOf(parsed);
  const yes = rendered.indexOf('yes');
  const cases = [
    [yes, yes + 3],
    [yes - 1, yes + 3],
    [yes, yes + 4],
    [rendered.indexOf('Kettle'), rendered.indexOf('Kettle') + 'Kettle'.length],
    [rendered.indexOf('Kettle'), rendered.indexOf('$4') + 2],
  ];
  for (const [start, end] of cases) {
    const mapped = sourceRange(parsed.map, start, end);
    const quote = source.slice(mapped.start, mapped.end);
    assert.equal(isHighlight({ message: 0, ...mapped, quote }, [{ role: 'assistant', content: source }]), true);
    const painted = rendered.split('').filter((_, r) => mapped.start <= parsed.map[r] && parsed.map[r] < mapped.end).join('');
    assert.equal(painted, rendered.slice(start, end));
  }
  assert.equal(source.slice(...Object.values(sourceRange(parsed.map, yes, yes + 3))), 'yes');
  const html = parseMarkdown('<b>no</b> and **bold**');
  assert.equal(renderedOf(html).includes('<b>no</b>'), true);
});

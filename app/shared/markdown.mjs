// Renders the Markdown the agents write: **bold** and pipe tables.
// Every rendered character keeps the offset it has in the source text, so a highlight still counts source characters.

const separator = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function linesOf(source) {
  const lines = [];
  let start = 0;
  for (let i = 0; i <= source.length; i++) {
    if (i === source.length || source[i] === '\n') {
      lines.push({ start, end: i, text: source.slice(start, i), nl: i < source.length });
      start = i + 1;
    }
  }
  return lines;
}

const framed = line => line.trim().startsWith('|') && line.trim().endsWith('|');

function isTableStart(lines, i) {
  return i + 1 < lines.length && framed(lines[i].text) && framed(lines[i + 1].text) && separator.test(lines[i + 1].text);
}

export function parseMarkdown(source) {
  const map = [];
  const blocks = [];
  let runs = [];
  const flush = () => {
    if (runs.length) blocks.push({ type: 'text', runs });
    runs = [];
  };
  const emit = (from, to, bold, into) => {
    if (to <= from) return;
    into.push({ text: source.slice(from, to), bold });
    for (let i = from; i < to; i++) map.push(i);
  };
  const inline = (from, to, into) => {
    let i = from;
    while (i < to) {
      if (source.startsWith('**', i) && i + 1 < to) {
        const close = source.indexOf('**', i + 2);
        if (close !== -1 && close + 1 < to && close > i + 2) {
          emit(i + 2, close, true, into);
          i = close + 2;
          continue;
        }
        emit(i, i + 2, false, into);
        i += 2;
        continue;
      }
      let j = i + 1;
      while (j < to && !source.startsWith('**', j)) j++;
      emit(i, j, false, into);
      i = j;
    }
  };
  const cells = line => {
    const pipes = [];
    for (let i = 0; i < line.text.length; i++) if (line.text[i] === '|') pipes.push(i);
    const found = [];
    for (let p = 0; p < pipes.length - 1; p++) {
      let a = pipes[p] + 1;
      let b = pipes[p + 1];
      while (a < b && /\s/.test(line.text[a])) a++;
      while (b > a && /\s/.test(line.text[b - 1])) b--;
      const cell = [];
      inline(line.start + a, line.start + b, cell);
      found.push(cell);
    }
    return found;
  };

  const lines = linesOf(source);
  for (let i = 0; i < lines.length; i++) {
    if (isTableStart(lines, i)) {
      flush();
      const rows = [cells(lines[i])];
      i += 2;
      while (i < lines.length && framed(lines[i].text)) {
        rows.push(cells(lines[i]));
        i++;
      }
      i--;
      blocks.push({ type: 'table', rows });
      continue;
    }
    const line = lines[i];
    inline(line.start, line.end, runs);
    if (line.nl) emit(line.end, line.end + 1, false, runs);
  }
  flush();
  return { blocks, map };
}

function appendRuns(parent, runs) {
  for (const run of runs) {
    if (!run.bold) parent.append(run.text);
    else {
      const strong = document.createElement('strong');
      strong.textContent = run.text;
      parent.append(strong);
    }
  }
}

export function renderMarkdown(parsed) {
  const fragment = document.createDocumentFragment();
  for (const block of parsed.blocks) {
    if (block.type === 'text') {
      appendRuns(fragment, block.runs);
      continue;
    }
    const table = document.createElement('table');
    const wrap = document.createElement('div');
    wrap.className = 'markdown-table';
    wrap.append(table);
    block.rows.forEach((row, index) => {
      const tr = document.createElement('tr');
      for (const cell of row) {
        const td = document.createElement(index === 0 ? 'th' : 'td');
        appendRuns(td, cell);
        tr.append(td);
      }
      (index === 0 ? table.createTHead() : table.tBodies[0] ?? table.createTBody()).append(tr);
    });
    fragment.append(wrap);
  }
  return fragment;
}

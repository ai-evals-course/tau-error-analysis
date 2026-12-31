// One Responses call that returns JSON in the shape of `schema`.
export async function ask({ key, model, effort, instructions, input, schema }) {
  const body = {
    model, instructions, input, store: false, max_output_tokens: 4096, reasoning: { effort },
    text: { format: { type: 'json_schema', name: 'result', strict: true, schema } },
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel().catch(() => {});
      await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
      continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text().catch(() => '')).slice(0, 300)}`);
    const result = await response.json();
    if (result?.status !== 'completed') throw new Error(`Incomplete status: ${result?.status}`);
    const text = (result.output ?? [])
      .filter(item => item.type === 'message' && item.role === 'assistant')
      .flatMap(item => item.content ?? [])
      .filter(block => block.type === 'output_text')
      .map(block => block.text)
      .join('');
    return JSON.parse(text);
  }
  throw new Error('Exceeded retry limit.');
}

export async function runPool(items, concurrency, fn) {
  let next = 0;
  async function worker() { while (next < items.length) await fn(items[next++]); }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

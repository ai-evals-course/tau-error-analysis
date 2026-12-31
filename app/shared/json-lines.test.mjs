import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readJsonLines } from './json-lines.mjs';

test('reads JSON lines split across chunks and ignores a cut-off final line', async () => {
  const data = new TextEncoder().encode('{"text":"café"}\n\n{"text":"last"}\n{"text":');
  const body = new ReadableStream({
    start(controller) {
      for (const byte of data) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  assert.deepEqual(await Array.fromAsync(readJsonLines(body)), [{ text: 'café' }, { text: 'last' }]);
});

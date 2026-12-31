import assert from 'node:assert/strict';
import { test } from 'node:test';
import { treemap } from './treemap.mjs';

test('tiles fill the box, match their values and stay close to square', () => {
  for (const [values, width, height] of [[[6, 6, 4, 3, 2, 2, 1], 600, 400], [[1], 300, 500], [[40, 1, 1, 1], 320, 640], [Array(30).fill(1), 900, 300]]) {
    const tiles = treemap(values, width, height);
    const total = values.reduce((sum, value) => sum + value, 0);
    assert.equal(tiles.length, values.length);
    tiles.forEach((tile, index) => {
      assert(Math.abs(tile.width * tile.height - width * height * values[index] / total) < 1e-6);
      assert(tile.x >= 0 && tile.y >= 0 && tile.x + tile.width <= width + 1e-6 && tile.y + tile.height <= height + 1e-6);
      for (const other of tiles.slice(index + 1)) {
        const overlap = Math.min(tile.x + tile.width, other.x + other.width) - Math.max(tile.x, other.x) > 1e-6
          && Math.min(tile.y + tile.height, other.y + other.height) - Math.max(tile.y, other.y) > 1e-6;
        assert(!overlap);
      }
    });
  }
  const shapes = treemap([6, 6, 4, 3, 2, 2, 1], 600, 400).map(({ width, height }) => Math.max(width / height, height / width));
  assert(Math.max(...shapes) < 3);
  assert.deepEqual(treemap([], 600, 400), []);
});

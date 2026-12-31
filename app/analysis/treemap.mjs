// Lays out one rectangle per value, each as close to a square as it can be. Values go from largest to smallest.
export function treemap(values, width, height) {
  const scale = width * height / values.reduce((sum, value) => sum + value, 0);
  const areas = values.map(value => value * scale);
  const tiles = [];
  let [x, y] = [0, 0];
  while (tiles.length < areas.length) {
    // Fill the shorter side with one row, and stop before the tiles get longer and thinner.
    const [across, down] = [width - x, height - y];
    const side = Math.min(across, down);
    const row = [];
    let sum = 0;
    let shape = Infinity;
    for (const area of areas.slice(tiles.length)) {
      const total = sum + area;
      const worst = Math.max(side ** 2 * (row[0] ?? area) / total ** 2, total ** 2 / (side ** 2 * area));
      if (worst > shape) break;
      row.push(area);
      sum = total;
      shape = worst;
    }
    const depth = sum / side;
    let offset = 0;
    for (const area of row) {
      const length = area / depth;
      tiles.push(across >= down
        ? { x, y: y + offset, width: depth, height: length }
        : { x: x + offset, y, width: length, height: depth });
      offset += length;
    }
    if (across >= down) x += depth;
    else y += depth;
  }
  return tiles;
}

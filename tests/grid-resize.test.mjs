import test from "node:test"
import assert from "node:assert/strict"
import {
  DEFAULT_COLUMNS, DEFAULT_ROWS, MAX_ROWS, ROW_MIN_PX,
  clampWeights, dragWeights, minColumnPx, minRowPx, parseStoredGrid, trackPixels,
} from "../src/grid-resize.mjs"

const sum = (values) => values.reduce((total, value) => total + value, 0)
const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 0.01, `${message}: ${actual} vs ${expected}`)

test("track pixels split the shared space by weight", () => {
  assert.deepEqual(trackPixels([2, 1, 1], 1200).map(Math.round), [600, 300, 300])
})

test("minimum sizes: the terminal column is wider than the card columns, and there are three rows", () => {
  assert.deepEqual(minColumnPx(4), [320, 180, 180, 180])
  assert.deepEqual(minColumnPx(3), [320, 180, 180])
  assert.equal(minRowPx().length, MAX_ROWS)
  assert.ok(minRowPx().every((min) => min === ROW_MIN_PX))
})

test("dragging a handle moves size between its two neighbours only", () => {
  const weights = DEFAULT_COLUMNS[4]
  const next = dragWeights(weights, 1, 80, 1600, minColumnPx(4))
  const before = trackPixels(weights, 1600)
  const after = trackPixels(next, 1600)
  close(after[0], before[0], "terminal column is untouched")
  close(after[1], before[1] + 80, "left neighbour grows")
  close(after[2], before[2] - 80, "right neighbour shrinks")
  close(after[3], before[3], "last column is untouched")
  close(sum(next), sum(weights), "total weight is kept")
})

test("dragging stops at the minimum size of either neighbour", () => {
  const mins = minColumnPx(4)
  const far = trackPixels(dragWeights(DEFAULT_COLUMNS[4], 0, 5000, 1600, mins), 1600)
  close(far[1], mins[1], "card column stops at its minimum")
  const left = trackPixels(dragWeights(DEFAULT_COLUMNS[4], 0, -5000, 1600, mins), 1600)
  close(left[0], mins[0], "terminal column stops at its minimum")
})

test("rows drag the same way and stop at the minimum row height", () => {
  const next = dragWeights(DEFAULT_ROWS, 0, 60, 900, minRowPx())
  const after = trackPixels(next, 900)
  close(after[0], 360, "first row grows")
  close(after[1], 240, "second row shrinks")
  close(after[2], 300, "third row is untouched")
  const far = trackPixels(dragWeights(DEFAULT_ROWS, 1, 5000, 900, minRowPx()), 900)
  close(far[2], ROW_MIN_PX, "third row stops at its minimum")
})

test("clamping restores minimums after the window shrinks and keeps the total", () => {
  const skewed = [0.2, 3, 3, 3]
  const next = clampWeights(skewed, 1100, minColumnPx(4))
  trackPixels(next, 1100).forEach((px, index) => assert.ok(px >= minColumnPx(4)[index] - 0.5, `column ${index} is at least its minimum`))
  close(sum(next), sum(skewed), "total weight is kept")
})

test("clamping leaves valid weights alone and gives up when the minimums cannot fit", () => {
  clampWeights(DEFAULT_COLUMNS[4], 1600, minColumnPx(4)).forEach((weight, index) => close(weight, DEFAULT_COLUMNS[4][index], `weight ${index}`))
  assert.deepEqual(clampWeights([1, 1, 1], 300, minColumnPx(3)), [1, 1, 1])
})

test("stored sizes are validated per part and fall back to defaults", () => {
  const stored = JSON.stringify({ columns: { 3: [2, 1, 1], 4: [1, 1] }, rows: [1, 2, 1] })
  const parsed = parseStoredGrid(stored)
  assert.deepEqual(parsed.columns[3], [2, 1, 1])
  assert.deepEqual(parsed.columns[4], DEFAULT_COLUMNS[4], "a bad part is replaced by its default")
  assert.deepEqual(parsed.rows, [1, 2, 1])
  for (const raw of [null, "not json", "[1,2]", '{"rows":[1,0,1]}', '{"columns":{"3":["a",1,1]}}']) {
    const fallback = parseStoredGrid(raw)
    assert.deepEqual(fallback.columns[3], DEFAULT_COLUMNS[3], String(raw))
    assert.deepEqual(fallback.rows, DEFAULT_ROWS, String(raw))
  }
})

test("defaults are not shared between parses", () => {
  const first = parseStoredGrid(null)
  first.columns[3][0] = 99
  assert.equal(parseStoredGrid(null).columns[3][0], DEFAULT_COLUMNS[3][0])
})

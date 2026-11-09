// Draggable splitters for the dashboard grid: the terminal column, then up to three card
// columns of up to three rows each. The grid reads --col-1..--col-4 and --row-1..--row-3
// (see style.css); this module owns those values and saves them between reloads.
export const GRID_WEIGHTS_KEY = "qa-dashboard.grid-weights.v2"
export const DEFAULT_COLUMNS = { 3: [1.45, 1, 1], 4: [1.45, 1, 1, 1] }
export const DEFAULT_ROWS = [1, 1, 1]
export const TERMINAL_MIN_PX = 320
export const CARD_COLUMN_MIN_PX = 180
export const ROW_MIN_PX = 120
export const MAX_ROWS = 3
export const RESIZE_MIN_WIDTH = 1051
const KEY_STEP_PX = 16

export function minColumnPx(count) {
  return Array.from({ length: count }, (_, index) => (index === 0 ? TERMINAL_MIN_PX : CARD_COLUMN_MIN_PX))
}

export function minRowPx(count = MAX_ROWS) {
  return Array.from({ length: count }, () => ROW_MIN_PX)
}

// Pixel size of each track for the given weights and the space the tracks share.
export function trackPixels(weights, trackPx) {
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  return weights.map((weight) => (weight / total) * trackPx)
}

// Weights that keep the same total, with every track at least its minimum size.
export function clampWeights(weights, trackPx, minPx) {
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  if (trackPx <= minPx.reduce((sum, min) => sum + min, 0)) return weights.slice()
  const sizes = trackPixels(weights, trackPx).map((px, index) => Math.max(px, minPx[index]))
  let over = sizes.reduce((sum, px) => sum + px, 0) - trackPx
  if (over > 0.5) {
    // Take the excess from the tracks above their minimum, largest first.
    const order = sizes.map((_, index) => index).sort((a, b) => sizes[b] - sizes[a])
    for (const index of order) {
      const give = Math.min(over, sizes[index] - minPx[index])
      sizes[index] -= give
      over -= give
      if (over <= 0.5) break
    }
  }
  return sizes.map((px) => (px / trackPx) * total)
}

// Move the boundary after track `handleIndex` by deltaPx; the two tracks beside it trade size.
export function dragWeights(weights, handleIndex, deltaPx, trackPx, minPx) {
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  const sizes = trackPixels(weights, trackPx)
  const left = handleIndex
  const right = handleIndex + 1
  const pair = sizes[left] + sizes[right]
  const nextLeft = Math.min(Math.max(sizes[left] + deltaPx, minPx[left]), pair - minPx[right])
  sizes[left] = nextLeft
  sizes[right] = pair - nextLeft
  return sizes.map((px) => (px / trackPx) * total)
}

function validWeights(value, length) {
  return Array.isArray(value) && value.length === length && value.every((weight) => Number.isFinite(weight) && weight > 0)
}

// Saved sizes, with anything missing or malformed replaced by the defaults.
export function parseStoredGrid(raw) {
  const result = { columns: { 3: DEFAULT_COLUMNS[3].slice(), 4: DEFAULT_COLUMNS[4].slice() }, rows: DEFAULT_ROWS.slice() }
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== "object") return result
    for (const count of [3, 4]) if (validWeights(value.columns?.[count], count)) result.columns[count] = value.columns[count]
    if (validWeights(value.rows, MAX_ROWS)) result.rows = value.rows
  } catch {}
  return result
}

function readStorage(storage) {
  try { return parseStoredGrid(storage.getItem(GRID_WEIGHTS_KEY)) } catch { return parseStoredGrid(null) }
}

function writeStorage(storage, state) {
  const round = (weights) => weights.map((weight) => Number(weight.toFixed(4)))
  try {
    storage.setItem(GRID_WEIGHTS_KEY, JSON.stringify({
      columns: { 3: round(state.columns[3]), 4: round(state.columns[4]) },
      rows: round(state.rows),
    }))
  } catch {}
}

export function initGridResize(grid, { storage = globalThis.localStorage, minWidth = RESIZE_MIN_WIDTH } = {}) {
  const state = readStorage(storage)
  const makeHandle = (axis, index, label) => {
    const handle = document.createElement("div")
    handle.className = `grid-resizer ${axis === "column" ? "column-resizer" : "row-resizer"}`
    handle.setAttribute("role", "separator")
    handle.setAttribute("aria-orientation", axis === "column" ? "vertical" : "horizontal")
    handle.setAttribute("aria-label", label)
    handle.title = "Drag to resize · arrow keys adjust · double-click to reset"
    handle.tabIndex = 0
    grid.append(handle)
    return { axis, index, element: handle }
  }
  const columnHandles = [0, 1, 2].map((index) => makeHandle("column", index, index === 0 ? "Resize terminal column" : `Resize card column ${index}`))
  const rowHandles = [0, 1].map((index) => makeHandle("row", index, `Resize card row ${index + 1}`))

  const enabled = () => globalThis.matchMedia?.(`(min-width: ${minWidth}px)`).matches !== false

  function metrics() {
    const style = getComputedStyle(grid)
    const sizes = (value) => value.split(" ").map(parseFloat).filter(Number.isFinite)
    return {
      columnGap: parseFloat(style.columnGap) || 0,
      rowGap: parseFloat(style.rowGap) || 0,
      columns: sizes(style.gridTemplateColumns),
      rows: sizes(style.gridTemplateRows),
      padLeft: parseFloat(style.paddingLeft) || 0,
      padTop: parseFloat(style.paddingTop) || 0,
      padBottom: parseFloat(style.paddingBottom) || 0,
    }
  }

  const columnCount = (m) => m.columns.length
  const columnTrack = (m) => m.columns.reduce((sum, size) => sum + size, 0)
  const rowTrack = (m) => m.rows.slice(0, MAX_ROWS).reduce((sum, size) => sum + size, 0)
  const activeColumns = (m) => state.columns[columnCount(m)]

  function apply(m) {
    const columns = activeColumns(m)
    if (columns) columns.forEach((weight, index) => grid.style.setProperty(`--col-${index + 1}`, `${weight}fr`))
    state.rows.forEach((weight, index) => grid.style.setProperty(`--row-${index + 1}`, `${weight}fr`))
  }

  function place() {
    const m = metrics()
    const on = enabled()
    const count = columnCount(m)
    const columnsFit = on && (count === 3 || count === 4)
    for (const { index, element } of columnHandles) {
      element.hidden = !columnsFit || index >= count - 1
      if (element.hidden) continue
      const edge = m.columns.slice(0, index + 1).reduce((sum, size) => sum + size, 0) + m.columnGap * index
      element.style.left = `${m.padLeft + edge + m.columnGap / 2 - element.offsetWidth / 2}px`
      element.style.top = `${m.padTop}px`
      element.style.height = `${Math.max(0, grid.scrollHeight - m.padTop - m.padBottom)}px`
    }
    const rowsFit = on && m.rows.length >= MAX_ROWS && count >= 2
    for (const { index, element } of rowHandles) {
      element.hidden = !rowsFit
      if (element.hidden) continue
      const edge = m.rows.slice(0, index + 1).reduce((sum, size) => sum + size, 0) + m.rowGap * index
      const cardsLeft = m.padLeft + m.columns[0] + m.columnGap
      element.style.top = `${m.padTop + edge + m.rowGap / 2 - element.offsetHeight / 2}px`
      element.style.left = `${cardsLeft}px`
      element.style.width = `${Math.max(0, m.padLeft + columnTrack(m) + m.columnGap * (count - 1) - cardsLeft)}px`
    }
  }

  function refresh() {
    const m = metrics()
    if (enabled()) {
      const count = columnCount(m)
      if (state.columns[count]) state.columns[count] = clampWeights(state.columns[count], columnTrack(m), minColumnPx(count))
      if (m.rows.length >= MAX_ROWS) state.rows = clampWeights(state.rows, rowTrack(m), minRowPx())
    }
    apply(m)
    place()
  }

  function resize(handle, deltaPx, startState = state) {
    const m = metrics()
    if (handle.axis === "column") {
      const count = columnCount(m)
      if (!state.columns[count]) return
      state.columns[count] = dragWeights(startState.columns[count], handle.index, deltaPx, columnTrack(m), minColumnPx(count))
    } else {
      state.rows = dragWeights(startState.rows, handle.index, deltaPx, rowTrack(m), minRowPx())
    }
    apply(m)
    place()
  }

  function reset(handle) {
    const m = metrics()
    if (handle.axis === "column") {
      const count = columnCount(m)
      if (DEFAULT_COLUMNS[count]) state.columns[count] = DEFAULT_COLUMNS[count].slice()
    } else {
      state.rows = DEFAULT_ROWS.slice()
    }
    apply(m)
    place()
    writeStorage(storage, state)
  }

  for (const handle of [...columnHandles, ...rowHandles]) {
    const { element, axis } = handle
    element.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return
      event.preventDefault()
      element.setPointerCapture(event.pointerId)
      element.classList.add("dragging")
      document.body.classList.add("grid-resizing", axis === "column" ? "grid-resizing-column" : "grid-resizing-row")
      const start = axis === "column" ? event.clientX : event.clientY
      const startState = { columns: { 3: state.columns[3].slice(), 4: state.columns[4].slice() }, rows: state.rows.slice() }
      const move = (moveEvent) => resize(handle, (axis === "column" ? moveEvent.clientX : moveEvent.clientY) - start, startState)
      const end = () => {
        element.removeEventListener("pointermove", move)
        element.removeEventListener("pointerup", end)
        element.removeEventListener("pointercancel", end)
        element.classList.remove("dragging")
        document.body.classList.remove("grid-resizing", "grid-resizing-column", "grid-resizing-row")
        writeStorage(storage, state)
      }
      element.addEventListener("pointermove", move)
      element.addEventListener("pointerup", end)
      element.addEventListener("pointercancel", end)
    })
    element.addEventListener("keydown", (event) => {
      const keys = axis === "column" ? { ArrowLeft: -KEY_STEP_PX, ArrowRight: KEY_STEP_PX } : { ArrowUp: -KEY_STEP_PX, ArrowDown: KEY_STEP_PX }
      const delta = keys[event.key]
      if (!delta) return
      event.preventDefault()
      resize(handle, delta)
      writeStorage(storage, state)
    })
    element.addEventListener("dblclick", () => reset(handle))
  }

  new ResizeObserver(refresh).observe(grid)
  globalThis.matchMedia?.(`(min-width: ${minWidth}px)`).addEventListener?.("change", refresh)
  refresh()

  return {
    reset: () => { state.columns = { 3: DEFAULT_COLUMNS[3].slice(), 4: DEFAULT_COLUMNS[4].slice() }; state.rows = DEFAULT_ROWS.slice(); refresh(); writeStorage(storage, state) },
    state: () => JSON.parse(JSON.stringify(state)),
  }
}

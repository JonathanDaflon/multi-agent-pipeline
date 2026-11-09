import { watch as watchFile } from "node:fs"
import { readdir } from "node:fs/promises"
import { join } from "node:path"

export const PROGRESS_PUSH_DEBOUNCE_MS = 75

// Watch the append-only event file and each chore folder. Watching the folder
// catches the temp-file rename used when chore.yaml changes.
export function createProgressFileWatcher({
  repoRoot,
  onChange,
  watchFactory = watchFile,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  debounceMs = PROGRESS_PUSH_DEBOUNCE_MS,
} = {}) {
  const choresDir = join(repoRoot, "chores")
  const eventPath = join(choresDir, "events.jsonl")
  const wipDir = join(choresDir, "wip")
  const watchers = new Map()
  let timer
  let closed = false

  const scheduleChange = () => {
    if (closed) return
    if (timer) clearTimer(timer)
    timer = setTimer(() => {
      timer = undefined
      if (!closed) onChange?.()
    }, debounceMs)
    timer?.unref?.()
  }

  const addWatcher = (path) => {
    if (closed || watchers.has(path)) return
    try {
      const watcher = watchFactory(path, { persistent: false }, scheduleChange)
      watcher.on?.("error", scheduleChange)
      watchers.set(path, watcher)
    } catch {
      // A missing chore directory can appear later; the root watcher triggers a rescan.
    }
  }

  const syncChoreDirectories = async () => {
    let entries = []
    try { entries = await readdir(wipDir, { withFileTypes: true }) } catch { return }
    const directories = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => join(wipDir, entry.name)))
    for (const path of [...watchers.keys()]) {
      if (path === eventPath || path === wipDir || directories.has(path)) continue
      watchers.get(path)?.close()
      watchers.delete(path)
    }
    for (const path of directories) addWatcher(path)
  }

  addWatcher(eventPath)
  addWatcher(wipDir)
  const rootWatcher = watchers.get(wipDir)
  rootWatcher?.on?.("change", () => { void syncChoreDirectories() })
  void syncChoreDirectories()

  return {
    async close() {
      closed = true
      if (timer) clearTimer(timer)
      for (const watcher of watchers.values()) watcher.close()
      watchers.clear()
    },
  }
}

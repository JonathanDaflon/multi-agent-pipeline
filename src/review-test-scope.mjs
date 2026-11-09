import { basename, posix } from "node:path"

function normalize(file) {
  return posix.normalize(String(file).replaceAll("\\", "/")).replace(/^\.\//, "")
}

function importedPaths(source, testPath) {
  const paths = new Set()
  const imports = /\b(?:from\s*|import\s*(?:\(\s*)?)["']([^"']+)["']/g
  for (const match of source.matchAll(imports)) {
    const specifier = match[1]
    if (!specifier.startsWith(".")) continue
    const resolved = normalize(posix.join(posix.dirname(testPath), specifier))
    paths.add(resolved)
    paths.add(`${resolved}.mjs`)
    paths.add(posix.join(resolved, "index.mjs"))
  }
  return paths
}

/** Return scoped test paths, or null when any changed path lacks a matching test. */
export function reviewTestFiles(changedPaths = [], testSources = {}) {
  if (!changedPaths.length) return null
  const tests = new Map(Object.entries(testSources).map(([path, source]) => [normalize(path), String(source)]))
  const selected = new Set()

  for (const rawPath of changedPaths) {
    const changedPath = normalize(rawPath)
    if (changedPath.startsWith("docs/") || changedPath.startsWith("chores/")) continue
    if (changedPath.startsWith("tests/") && changedPath.endsWith(".test.mjs")) {
      if (!tests.has(changedPath)) return null
      selected.add(changedPath)
      continue
    }

    if (!/^((src)|(scripts))\/.+\.mjs$/.test(changedPath)) return null
    const testPath = `tests/${basename(changedPath, ".mjs")}.test.mjs`
    const matches = []
    if (tests.has(testPath)) matches.push(testPath)
    for (const [candidate, source] of tests) {
      if (importedPaths(source, candidate).has(changedPath)) matches.push(candidate)
    }
    if (!matches.length) return null
    for (const match of matches) selected.add(match)
  }

  return [...selected].sort()
}

#!/usr/bin/env node

// Writes a new chore record from the skeleton with its created_at stamped. The
// shell setup script calls this instead of editing the record with sed.

import { readFile } from "node:fs/promises"
import { setFields, writeChoreRecord } from "../src/core/chore-record.mjs"

const [skeletonPath, recordPath, createdAt] = process.argv.slice(2)
if (!skeletonPath || !recordPath || !createdAt) {
  process.stderr.write("Usage: stamp-chore-created-at.mjs <skeleton> <record> <created_at>\n")
  process.exit(2)
}

const text = await readFile(skeletonPath, "utf8")
await writeChoreRecord(recordPath, setFields(text, { created_at: createdAt }))

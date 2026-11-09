export async function closeHerdrPane(paneId, run) {
  let result = await run(["pane", "close", paneId])
  if (!result.error) return { closed: true }

  if (/not[\s_-]*found/i.test(result.stderr || "")) {
    const currentPane = await run(["pane", "get", paneId])
    if (!currentPane.error) {
      result = await run(["pane", "close", paneId])
      if (!result.error) return { closed: true }
    }
  }

  return { closed: false, result }
}

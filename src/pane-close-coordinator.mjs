export function createPaneCloseCoordinator() {
  const pending = new Map()
  const completed = new Set()

  return function closePaneOnce(paneId, closePane) {
    if (completed.has(paneId)) {
      return Promise.resolve({ status: 200, body: { closedPaneId: paneId } })
    }

    const existing = pending.get(paneId)
    if (existing) return existing

    let operation
    operation = Promise.resolve()
      .then(closePane)
      .then((result) => {
        if (result.status === 200) completed.add(paneId)
        return result
      })
      .finally(() => {
        if (pending.get(paneId) === operation) pending.delete(paneId)
      })
    pending.set(paneId, operation)
    return operation
  }
}

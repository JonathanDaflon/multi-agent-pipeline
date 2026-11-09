// Reviewed chores use the single queue for either worktree mode. Done branch chores
// stay eligible for cleanup. Pure: it takes the chores and lock state already read.
export function planMerge({ chores, lockFree }) {
  const queue = chores.filter((chore) => chore.worktree && (
    chore.status === "reviewed"
    || (chore.status === "done" && chore.worktree_mode === "branch" && chore.branch)
  ))
  return { run: queue.length > 0 && lockFree, queue }
}

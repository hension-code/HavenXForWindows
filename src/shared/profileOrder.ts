/**
 * 在可能处于筛选/搜索状态时，将可见列表中的 sourceId 移动到 targetId 所在位置，
 * 并仅回填可见项原先在全量列表中所占的槽位，保持非可见项的相对位置不变。
 */
export function moveVisibleItemInOrder(
  allIds: readonly string[],
  visibleIds: readonly string[],
  sourceId: string,
  targetId: string
): string[] {
  if (sourceId === targetId) return [...allIds]
  const fromIdx = visibleIds.indexOf(sourceId)
  const toIdx = visibleIds.indexOf(targetId)
  if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return [...allIds]

  const nextVisible = [...visibleIds]
  const [moved] = nextVisible.splice(fromIdx, 1)
  nextVisible.splice(toIdx, 0, moved)

  const visibleSet = new Set(visibleIds)
  let cursor = 0
  return allIds.map((id) => (visibleSet.has(id) ? nextVisible[cursor++] : id))
}

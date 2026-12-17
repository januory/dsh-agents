/**
 * Join an older transcript page onto a newer event list by id. Events that
 * straddle a page cut (a tool call and its result) keep the newer fields at
 * the older record's position, matching a single-pass parse.
 * @param {object[]} older - events from the page before `newer`
 * @param {object[]} newer - events already loaded
 * @param {number} [prefixCount] - leading events of `newer` that belong to older pages too
 * @returns {{ events: object[], olderCount: number }}
 */
export function mergePageEvents(older, newer, prefixCount = 0) {
  const at = new Map()
  for (let index = 0; index < newer.length; index++) at.set(newer[index].id, index)
  const consumed = new Set()
  const head = older.map(event => {
    const match = at.get(event.id)
    if (match === undefined) return event
    consumed.add(match)
    return { ...event, ...newer[match] }
  })
  const rest = []
  let keptPrefix = 0
  for (let index = 0; index < newer.length; index++) {
    if (consumed.has(index)) continue
    if (index < prefixCount) keptPrefix += 1
    rest.push(newer[index])
  }
  return { events: [...head, ...rest], olderCount: older.length + keptPrefix }
}

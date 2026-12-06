/** The product title out of whatever is in the tab: dsh appends it to its own session title. */
export function productTitleOf(current) {
  return current.split(' — ').at(-1)
}

/**
 * The tab title while a foreign session is open, or `null` when dsh owns the
 * conversation again and the title must be left alone.
 */
export function browserTitle({ source, title, base }) {
  if (source === 'dsh') return null
  return title === undefined || title === null || title === '' ? base : `${title} — ${base}`
}
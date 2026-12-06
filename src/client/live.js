/** Whether a turn status still means the CLI is working on it. */
export function isLive(status) {
  return status === 'starting' || status === 'running' || status === 'awaiting'
}

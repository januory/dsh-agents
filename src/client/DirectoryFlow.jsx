/**
 * dsh's directory flow (native chooser or in-browser browse dialog) driven by
 * our owner conversation. The flow holes now hold an outlet that needs the
 * framework's render seat, so we render the unified `directory.browser`
 * Factory through the renderer-supplied `renderFactorySlot` instead: neither
 * backend is reimplemented here and no dsh workspace is created as a side
 * effect of adopting a path.
 */
export function DirectoryFlow({ renderFactorySlot, open, busy, onPicked, onCancel, onError }) {
  if (renderFactorySlot === undefined) return null
  return renderFactorySlot('directory.browser', { open, busy, onPicked, onCancel, onError }, { fallback: null })
}
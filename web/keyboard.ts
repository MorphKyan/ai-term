export function isImeKey(event: KeyboardEvent) {
  // Some browsers report only 229 on the first or last key of a composition.
  return event.isComposing || event.keyCode === 229;
}

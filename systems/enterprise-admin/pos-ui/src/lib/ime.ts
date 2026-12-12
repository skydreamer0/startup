export function isImeKey(event: KeyboardEvent): boolean {
  // Some keyboards report 229 on the final candidate key after compositionend.
  return event.isComposing || event.keyCode === 229;
}

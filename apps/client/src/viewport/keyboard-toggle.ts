/** Leave the textarea focused until the toggle click explicitly closes it. */
export function preserveKeyboardFocus(open: boolean, event: { preventDefault(): void }): void {
  if (open) event.preventDefault();
}

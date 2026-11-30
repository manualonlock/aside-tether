/**
 * Landscape layout (M16): a phone turned sideways gets a button rail on the left instead of the top
 * bar and a chat panel that slides in from the right instead of the bottom sheet, so the page keeps
 * almost the whole (short) height. Keep in sync with the `@media` block in styles.css.
 */
export const LANDSCAPE_QUERY = '(orientation: landscape) and (max-height: 560px)';

/** Which axis the chat sheet opens along. */
export type SheetAxis = 'bottom' | 'side';

/** localStorage key for the last open size: heights and widths are remembered separately. */
export const sheetKey = (axis: SheetAxis) => (axis === 'side' ? 'aside-tether.sheet-width' : 'aside-tether.sheet-height');

/**
 * The pointer's movement along the sheet's axis, in the sign sheet.ts expects (it was written for
 * screen y): negative grows the sheet. Up opens the bottom sheet, left opens the side panel.
 */
export const dragDelta = (axis: SheetAxis, from: { x: number; y: number }, to: { x: number; y: number }) =>
  axis === 'side' ? to.x - from.x : to.y - from.y;

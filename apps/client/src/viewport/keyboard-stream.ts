/**
 * Stream ID stamped on keyboard input. Keys carry no coordinates, so a same-tab restart (resize:
 * the phone keyboard opening, rotation) keeps typing alive; a tab switch unbinds it until the new
 * tab has painted.
 */
export class KeyboardStream {
  id: number | null = null;
  private tabId: string | null = null;

  started(_streamId: number, tabId: string): void {
    if (tabId !== this.tabId) this.id = null;
    this.tabId = tabId;
  }

  painted(streamId: number): void {
    this.id = streamId;
  }

  stopped(): void {
    this.id = null;
    this.tabId = null;
  }
}

/** Keeps a long press or scrolling gesture from also opening the conversation. */
export class ThreadPress {
  private origin?: { x: number; y: number };
  private cancelTimer?: () => void;
  private suppressed = false;

  constructor(
    private openActions: () => void,
    private schedule: (action: () => void) => () => void = (action) => {
      const timer = setTimeout(action, 500);
      return () => clearTimeout(timer);
    },
  ) {}

  start(x: number, y: number): void {
    this.reset();
    this.origin = { x, y };
    this.cancelTimer = this.schedule(() => {
      this.cancelTimer = undefined;
      this.origin = undefined;
      this.suppressed = true;
      this.openActions();
    });
  }

  move(x: number, y: number): void {
    if (this.origin && Math.hypot(x - this.origin.x, y - this.origin.y) > 10) this.cancel();
  }

  end(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.origin = undefined;
  }

  cancel(): void {
    this.end();
    this.suppressed = true;
  }

  reset(): void {
    this.end();
    this.suppressed = false;
  }

  consumeClick(): boolean {
    const suppressed = this.suppressed;
    this.suppressed = false;
    return suppressed;
  }

  contextMenu(): void {
    this.cancel();
    this.openActions();
  }
}

export type CameraState = {
  x: number;
  y: number;
  scale: number;
  viewportWidth: number;
  viewportHeight: number;
};

export type CameraOptions = {
  onSettle?: (state: CameraState) => void;
  settleDelay?: number;
};

/** Imperative pan/zoom camera; interaction never enters React state. */
export class Camera {
  private x = 0;
  private y = 0;
  private scale = 1;
  private viewportWidth = 0;
  private viewportHeight = 0;
  private frame: number | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private readonly onSettle: (state: CameraState) => void;
  private readonly settleDelay: number;

  constructor(
    private readonly element: HTMLElement,
    {onSettle = () => {}, settleDelay = 120}: CameraOptions = {},
  ) {
    this.onSettle = onSettle;
    this.settleDelay = settleDelay;
  }

  getState(): CameraState {
    return {
      x: this.x,
      y: this.y,
      scale: this.scale,
      viewportWidth: this.viewportWidth,
      viewportHeight: this.viewportHeight,
    };
  }

  setViewport(width: number, height: number): void {
    this.viewportWidth = width;
    this.viewportHeight = height;
    this.scheduleSettle();
  }

  /**
   * Replaces zoom and position in one step. Used for the initial fit and for
   * page jumps, where preserving an old pan offset would strand the page.
   */
  setTransform(scale: number, x: number, y: number): void {
    this.scale = scale;
    this.x = x;
    this.y = y;
    this.scheduleFrame();
    this.scheduleSettle();
  }

  pan(dx: number, dy: number): void {
    this.x += dx;
    this.y += dy;
    this.scheduleFrame();
    this.scheduleSettle();
  }

  zoomAt(factor: number, point: {x: number; y: number}): void {
    const nextScale = this.scale * factor;
    this.x = point.x - (point.x - this.x) * factor;
    this.y = point.y - (point.y - this.y) * factor;
    this.scale = nextScale;
    this.scheduleFrame();
    this.scheduleSettle();
  }

  settle(): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    if (!this.destroyed) this.onSettle(this.getState());
  }

  destroy(): void {
    this.destroyed = true;
    if (this.frame !== null) {
      cancelAnimationFrame(this.frame);
      this.frame = null;
    }
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  private scheduleFrame(): void {
    if (this.destroyed || this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.element.style.transformOrigin = '0 0';
      this.element.style.transform = `translate3d(${this.x}px, ${this.y}px, 0) scale(${this.scale})`;
    });
  }

  private scheduleSettle(): void {
    if (this.destroyed) return;
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      this.onSettle(this.getState());
    }, this.settleDelay);
  }
}

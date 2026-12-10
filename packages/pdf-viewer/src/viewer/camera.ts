export type CameraState = {
  x: number;
  y: number;
  scale: number;
  viewportWidth: number;
  viewportHeight: number;
};

export type CameraOptions = {
  onSettle?: (state: CameraState) => void;
  /** Fires on each animation frame after a pan/zoom transform is applied. */
  onFrame?: (state: CameraState) => void;
  settleDelay?: number;
};

/** Imperative pan/zoom camera; interaction never enters React state. */
export class Camera {
  private x = 0;
  private y = 0;
  private scale = 1;
  private viewportWidth = 0;
  private viewportHeight = 0;
  private contentWidth = 0;
  private contentHeight = 0;
  private frame: number | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private readonly onSettle: (state: CameraState) => void;
  private readonly onFrame: (state: CameraState) => void;
  private readonly settleDelay: number;

  constructor(
    private readonly element: HTMLElement,
    {onSettle = () => {}, onFrame = () => {}, settleDelay = 120}: CameraOptions = {},
  ) {
    this.onSettle = onSettle;
    this.onFrame = onFrame;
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
    if (this.clampPosition()) this.scheduleFrame();
    this.scheduleSettle();
  }

  /**
   * Declares the document's world size. Panning and zooming then stop at the
   * content edges (centring when the whole document fits) instead of drifting
   * into an empty grey plane.
   */
  setContent(width: number, height: number): void {
    this.contentWidth = Math.max(0, width);
    this.contentHeight = Math.max(0, height);
    if (this.clampPosition()) this.scheduleFrame();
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
    this.clampPosition();
    this.scheduleFrame();
    this.scheduleSettle();
  }

  pan(dx: number, dy: number): void {
    this.x += dx;
    this.y += dy;
    this.clampPosition();
    this.scheduleFrame();
    this.scheduleSettle();
  }

  zoomAt(factor: number, point: {x: number; y: number}): void {
    const nextScale = this.scale * factor;
    this.x = point.x - (point.x - this.x) * factor;
    this.y = point.y - (point.y - this.y) * factor;
    this.scale = nextScale;
    this.clampPosition();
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

  private clampPosition(): boolean {
    if (
      this.contentWidth <= 0 ||
      this.contentHeight <= 0 ||
      this.viewportWidth <= 0 ||
      this.viewportHeight <= 0 ||
      this.scale <= 0
    ) {
      return false;
    }
    const margin = 24;
    const contentWidth = this.contentWidth * this.scale;
    const contentHeight = this.contentHeight * this.scale;
    const nextX =
      contentWidth <= this.viewportWidth - margin * 2
        ? (this.viewportWidth - contentWidth) / 2
        : Math.min(
            margin,
            Math.max(this.viewportWidth - contentWidth - margin, this.x),
          );
    const nextY =
      contentHeight <= this.viewportHeight - margin * 2
        ? (this.viewportHeight - contentHeight) / 2
        : Math.min(
            margin,
            Math.max(this.viewportHeight - contentHeight - margin, this.y),
          );
    if (nextX === this.x && nextY === this.y) return false;
    this.x = nextX;
    this.y = nextY;
    return true;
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
      this.onFrame(this.getState());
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

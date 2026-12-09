// @vitest-environment jsdom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {Camera} from './camera';

describe('Camera', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('coalesces pan and zoom into one compositor transform per frame', () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = ++nextFrame;
      callbacks.set(id, callback);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      callbacks.delete(id);
    });
    const element = document.createElement('div');
    const camera = new Camera(element);

    camera.setViewport(800, 600);
    camera.pan(20, 30);
    camera.pan(-5, 10);
    camera.zoomAt(2, {x: 100, y: 50});
    camera.zoomAt(2, {x: 100, y: 50});

    expect(callbacks.size).toBe(1);
    expect(element.style.transform).toBe('');
    expect(camera.getState()).toEqual({
      x: -240,
      y: 10,
      scale: 4,
      viewportWidth: 800,
      viewportHeight: 600,
    });

    for (const callback of callbacks.values()) callback(0);
    expect(element.style.transformOrigin).toBe('0px 0px');
    expect(element.style.transform).toBe(
      'translate3d(-240px, 10px, 0px) scale(4)',
    );
    camera.destroy();
  });

  it('settles once and releases pending browser work on destroy', () => {
    vi.useFakeTimers();
    const frame = vi.fn();
    const cancelFrame = vi.fn();
    vi.stubGlobal('requestAnimationFrame', frame);
    vi.stubGlobal('cancelAnimationFrame', cancelFrame);
    const onSettle = vi.fn();
    const camera = new Camera(document.createElement('div'), {onSettle});

    camera.pan(1, 2);
    camera.settle();
    vi.runAllTimers();

    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(onSettle).toHaveBeenCalledWith(camera.getState());
    camera.pan(3, 4);
    camera.destroy();
    vi.runAllTimers();
    expect(cancelFrame).toHaveBeenCalled();
    expect(onSettle).toHaveBeenCalledTimes(1);
  });
});

import type {PdfRect} from '../../types';

export type PdfWorkerRequest =
  | {
      id: number;
      op: 'open';
      bytes: ArrayBuffer;
      wasmBinary: ArrayBuffer;
      facadeWasmBinary: ArrayBuffer;
    }
  | {id: number; op: 'pageInfo'; page: number}
  | {
      id: number;
      op: 'renderTile';
      page: number;
      clip: PdfRect;
      scale: number;
      rotation: number;
    }
  | {id: number; op: 'textPage'; page: number}
  | {id: number; op: 'close'};

export type PdfWorkerTileResult = {
  width: number;
  height: number;
  bitmap?: ImageBitmap;
  rgba?: ArrayBuffer;
};

export type PdfWorkerResponse = {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
  errorName?: string;
  errorCode?: string;
  fatal?: boolean;
};

/** Device-pixel geometry returned by the facade, including quarter turns. */
export function tilePixelSize(
  clip: PdfRect,
  scale: number,
  rotation: number,
): {width: number; height: number} {
  const left = Math.round(clip.x * scale);
  const right = Math.round((clip.x + clip.w) * scale);
  const bottom = Math.round(clip.y * scale);
  const top = Math.round((clip.y + clip.h) * scale);
  const quarter = ((rotation % 360) + 360) % 360;
  const swaps = quarter === 90 || quarter === 270;
  const width = right - left;
  const height = top - bottom;
  return swaps ? {width: height, height: width} : {width, height};
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

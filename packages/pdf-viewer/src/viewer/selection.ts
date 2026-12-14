import type {PdfPageInfo, PdfRect, PdfTextChar} from '../types';
import {buildTextSpans} from './textLayer';

/** Display transform shared by the text and annotation layers, before Camera. */
export type PdfViewport = {
  scale: number;
  offsetX: number;
  offsetY: number;
  rotation: number;
};

export type PdfViewportRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

type BuildSelectionQuadsInput = {
  chars: PdfTextChar[];
  start: number;
  end: number;
  page: PdfPageInfo;
  viewport: PdfViewport;
};

function normalizedRotation(rotation: number): 0 | 90 | 180 | 270 {
  const normalized = ((rotation % 360) + 360) % 360;
  return normalized === 90 || normalized === 180 || normalized === 270
    ? normalized
    : 0;
}

/** Maps CropBox-local, bottom-left-origin PDF points into the page CSS grid. */
export function pdfRectToViewport(
  rect: PdfRect,
  page: PdfPageInfo,
  viewport: PdfViewport,
): PdfViewportRect {
  const width = page.cropBox.w;
  const height = page.cropBox.h;
  let left: number;
  let top: number;
  let rectWidth: number;
  let rectHeight: number;

  switch (normalizedRotation(viewport.rotation)) {
    case 90:
      left = rect.y;
      top = rect.x;
      rectWidth = rect.h;
      rectHeight = rect.w;
      break;
    case 180:
      left = width - rect.x - rect.w;
      top = rect.y;
      rectWidth = rect.w;
      rectHeight = rect.h;
      break;
    case 270:
      left = height - rect.y - rect.h;
      top = width - rect.x - rect.w;
      rectWidth = rect.h;
      rectHeight = rect.w;
      break;
    default:
      left = rect.x;
      top = height - rect.y - rect.h;
      rectWidth = rect.w;
      rectHeight = rect.h;
  }

  return {
    left: left * viewport.scale + viewport.offsetX,
    top: top * viewport.scale + viewport.offsetY,
    width: rectWidth * viewport.scale,
    height: rectHeight * viewport.scale,
  };
}

export function viewportRectToPdf(
  rect: PdfViewportRect,
  page: PdfPageInfo,
  viewport: PdfViewport,
): PdfRect {
  const left = (rect.left - viewport.offsetX) / viewport.scale;
  const top = (rect.top - viewport.offsetY) / viewport.scale;
  const width = rect.width / viewport.scale;
  const height = rect.height / viewport.scale;
  const pageWidth = page.cropBox.w;
  const pageHeight = page.cropBox.h;

  switch (normalizedRotation(viewport.rotation)) {
    case 90:
      return {x: top, y: left, w: height, h: width};
    case 180:
      return {
        x: pageWidth - left - width,
        y: top,
        w: width,
        h: height,
      };
    case 270:
      return {
        x: pageWidth - top - height,
        y: pageHeight - left - width,
        w: height,
        h: width,
      };
    default:
      return {
        x: left,
        y: pageHeight - top - height,
        w: width,
        h: height,
      };
  }
}

/**
 * Converts a PDFium character selection into one CropBox-local PDF quad per
 * selected visual run. Reusing the text-layer grouping keeps line/column gaps
 * and RTL runs identical to what the reader selected.
 */
export function buildSelectionQuads({
  chars,
  start,
  end,
  page,
  viewport,
}: BuildSelectionQuadsInput): PdfRect[] {
  const from = Math.max(0, Math.min(chars.length, Math.trunc(Math.min(start, end))));
  const to = Math.max(from, Math.min(chars.length, Math.trunc(Math.max(start, end))));
  if (from === to) return [];

  const spans = buildTextSpans(chars.slice(from, to), {
    ...page,
    rotation: viewport.rotation,
    scale: viewport.scale,
  });
  return spans
    .filter((span) => span.width > 0 && span.height > 0)
    .map((span) =>
      viewportRectToPdf(
        {
          left: span.left + viewport.offsetX,
          top: span.top + viewport.offsetY,
          width: span.width,
          height: span.height,
        },
        page,
        viewport,
      ),
    )
    .filter((quad) => quad.w > 0 && quad.h > 0);
}

import {PDFDocument, PDFName, PDFNumber} from 'pdf-lib';

const PDF_FALLBACK_WIDTH = 612;
const PDF_FALLBACK_HEIGHT = 792;

function isFiniteBox(box) {
  return (
    box !== null &&
    Number.isFinite(box.width) &&
    Number.isFinite(box.height) &&
    box.width > 0 &&
    box.height > 0
  );
}

function readBox(raw) {
  const box = raw === null ? null : {...raw};
  return isFiniteBox(box) ? box : null;
}

function looksLikePdf(input) {
  return (
    input.length >= 5 &&
    String.fromCharCode(...input.subarray(0, 5)) === '%PDF-'
  );
}

function pageOneMetadata(pdf) {
  const page = pdf.getPage(0);
  const rotation = page.getRotation().angle;
  // pdf-lib has no UserUnit accessor; read it from the page dictionary and
  // default to the spec value of 1 when the entry is absent.
  const userUnitRaw = page.node.lookup(PDFName.of('UserUnit'));
  const userUnit =
    userUnitRaw instanceof PDFNumber ? userUnitRaw.asNumber() : 1;
  return {
    mediaBox: readBox(page.getMediaBox()),
    cropBox: readBox(page.getCropBox()),
    rotation: Number.isFinite(rotation) ? rotation : 0,
    userUnit: Number.isFinite(userUnit) ? userUnit : 1,
  };
}

function failure(code, message) {
  return {ok: false, code, message};
}

/**
 * Return structured data only: class instances cannot cross worker threads.
 * This module has no server-environment imports and runs identically from src
 * and dist.
 */
export async function parsePdfCore(input, limits) {
  const {maxBytes, maxPages, parseBudgetMs} = limits;

  if (!(input instanceof Uint8Array) || input.length === 0) {
    return failure('MALFORMED_PDF', 'PDF body is empty');
  }
  if (input.length > maxBytes) {
    return failure('ASSET_TOO_LARGE', 'PDF exceeds the size limit');
  }
  if (!looksLikePdf(input)) {
    return failure('MALFORMED_PDF', 'PDF header is missing');
  }

  const deadline = Date.now() + parseBudgetMs;
  let pdf;
  try {
    pdf = await PDFDocument.load(input);
  } catch {
    return failure('MALFORMED_PDF', 'Malformed PDF');
  }
  if (Date.now() >= deadline) {
    return failure('MALFORMED_PDF', 'PDF parsing exceeded the time budget');
  }

  // A header-only file can "load" and fail only when its page tree is read.
  let pageCount;
  try {
    pageCount = pdf.getPageCount();
  } catch {
    return failure('MALFORMED_PDF', 'Malformed PDF');
  }
  if (!Number.isInteger(pageCount) || pageCount <= 0) {
    return failure('MALFORMED_PDF', 'PDF has no pages');
  }
  if (pageCount > maxPages) {
    return failure(
      'PDF_TOO_MANY_PAGES',
      `PDF has ${pageCount} pages, exceeding the limit of ${maxPages}`,
    );
  }

  // Degenerate or unreadable page-1 boxes remain storable with a 612x792
  // fallback rather than rejecting an otherwise valid document.
  let metadata;
  try {
    metadata = pageOneMetadata(pdf);
  } catch {
    metadata = {mediaBox: null, cropBox: null, rotation: 0, userUnit: 1};
  }

  const layoutBox =
    metadata.cropBox && isFiniteBox(metadata.cropBox)
      ? metadata.cropBox
      : metadata.mediaBox && isFiniteBox(metadata.mediaBox)
        ? metadata.mediaBox
        : null;
  let width = PDF_FALLBACK_WIDTH;
  let height = PDF_FALLBACK_HEIGHT;
  if (layoutBox !== null) {
    width = layoutBox.width;
    height = layoutBox.height;
    const quarterTurns = Math.abs(metadata.rotation % 360);
    if (quarterTurns === 90 || quarterTurns === 270) {
      [width, height] = [height, width];
    }
  }

  return {
    ok: true,
    result: {
      pageCount,
      width: Math.max(1, Math.round(width)),
      height: Math.max(1, Math.round(height)),
      metadata,
    },
  };
}

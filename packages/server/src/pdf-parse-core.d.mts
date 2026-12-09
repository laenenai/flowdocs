import type {PdfAssetMetadata} from './assets-types.js';

export type PdfParseCoreLimits = {
  maxBytes: number;
  maxPages: number;
  parseBudgetMs: number;
};

export type PdfParseCoreResult = {
  pageCount: number;
  width: number;
  height: number;
  metadata: PdfAssetMetadata;
};

export type PdfParseCoreOutcome =
  | {ok: true; result: PdfParseCoreResult}
  | {
      ok: false;
      code: 'ASSET_TOO_LARGE' | 'MALFORMED_PDF' | 'PDF_TOO_MANY_PAGES';
      message: string;
    };

export function parsePdfCore(
  input: Uint8Array,
  limits: PdfParseCoreLimits,
): Promise<PdfParseCoreOutcome>;

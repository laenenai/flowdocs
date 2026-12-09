export const SCHEMA_ASSIST_MAX_BYTES = 128 * 1024;

export function shouldOfferSchemaAssist(source: string): boolean {
  return new TextEncoder().encode(source).length <= SCHEMA_ASSIST_MAX_BYTES;
}

export function externalValueChange(
  current: string,
  next: string,
): {changes: {from: number; to: number; insert: string}; selection: {anchor: number}} | null {
  if (current === next) return null;
  return {
    changes: {from: 0, to: current.length, insert: next},
    selection: {anchor: 0},
  };
}

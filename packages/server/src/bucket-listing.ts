export const TREE_CONTENT_KEY_PREFIX = '.flowdoc-tree/';

/** Reserved section documents never participate in ordinary bucket listings. */
export function isOrdinaryListableKey(key: string): boolean {
  return !key.startsWith(TREE_CONTENT_KEY_PREFIX);
}

export type ListableDocument = {
  id: string;
  bucket: string;
  key: string;
  title: string;
  createdAt: string;
  updatedAt: string;
};

export type ListingPage = {
  documents: ListableDocument[];
  commonPrefixes: string[];
  isTruncated: boolean;
  lastScannedKey?: string;
  lastUpdated?: {updatedAt: string; id: string};
};

export type KeyListingOptions = {
  prefix: string;
  delimiter?: '/';
  maxKeys: number;
  startAfter?: string;
  include: (row: ListableDocument) => boolean;
  fetchRows: (
    after: string | undefined,
    limit: number,
  ) => Promise<ListableDocument[]>;
};

export type UpdatedListingOptions = {
  prefix: string;
  /** Accepted for interface symmetry; updated listing never groups. */
  delimiter?: '/';
  maxKeys: number;
  startAfter?: {updatedAt: string; id: string};
  include: (row: ListableDocument) => boolean;
  fetchRows: (
    after: {updatedAt: string; id: string} | undefined,
    limit: number,
  ) => Promise<ListableDocument[]>;
};

const SCAN_BATCH = 200;

export async function collectKeyListing(
  options: KeyListingOptions,
): Promise<ListingPage> {
  const buffer: ListableDocument[] = [];
  const documents: ListableDocument[] = [];
  const commonPrefixes: string[] = [];
  let cursor = options.startAfter;
  let exhausted = false;

  async function fill(): Promise<void> {
    if (exhausted || buffer.length > 0) {
      return;
    }
    const rows = await options.fetchRows(cursor, SCAN_BATCH);
    if (rows.length < SCAN_BATCH) {
      exhausted = true;
    }
    buffer.push(...rows);
  }

  async function peek(): Promise<ListableDocument | undefined> {
    await fill();
    return buffer[0];
  }

  function shift(): ListableDocument {
    const row = buffer.shift();
    if (row === undefined) {
      throw new Error('Listing buffer underflow');
    }
    cursor = row.key;
    return row;
  }

  let emitted = 0;
  while (emitted < options.maxKeys) {
    const row = await peek();
    if (row === undefined) {
      break;
    }
    if (!(isOrdinaryListableKey(row.key) && options.include(row))) {
      shift();
      continue;
    }

    if (options.delimiter !== undefined) {
      const remainder = row.key.slice(options.prefix.length);
      const index = remainder.indexOf(options.delimiter);
      if (index !== -1) {
        const commonPrefix =
          options.prefix + remainder.slice(0, index + 1);
        shift();
        // Consume the whole group so the continuation token can point at the
        // last raw key without re-emitting or splitting the common prefix.
        for (;;) {
          const next = await peek();
          if (next === undefined || !next.key.startsWith(commonPrefix)) {
            break;
          }
          shift();
        }
        commonPrefixes.push(commonPrefix);
        emitted += 1;
        continue;
      }
    }

    documents.push(shift());
    emitted += 1;
  }

  // A viable row after the emitted page means there is a next page. Rows that
  // fail the defensive scope filter are consumed and do not count.
  let isTruncated = false;
  for (;;) {
    const next = await peek();
    if (next === undefined) {
      break;
    }
    if (!(isOrdinaryListableKey(next.key) && options.include(next))) {
      shift();
      continue;
    }
    isTruncated = true;
    break;
  }

  return {
    commonPrefixes,
    documents,
    isTruncated,
    ...(cursor === undefined ? {} : {lastScannedKey: cursor}),
  };
}

export async function collectUpdatedListing(
  options: UpdatedListingOptions,
): Promise<ListingPage> {
  const buffer: ListableDocument[] = [];
  const documents: ListableDocument[] = [];
  let cursor = options.startAfter;
  let exhausted = false;

  async function fill(): Promise<void> {
    if (exhausted || buffer.length > 0) {
      return;
    }
    const rows = await options.fetchRows(cursor, SCAN_BATCH);
    if (rows.length < SCAN_BATCH) {
      exhausted = true;
    }
    buffer.push(...rows);
  }

  async function peek(): Promise<ListableDocument | undefined> {
    await fill();
    return buffer[0];
  }

  function shift(): ListableDocument {
    const row = buffer.shift();
    if (row === undefined) {
      throw new Error('Listing buffer underflow');
    }
    cursor = {id: row.id, updatedAt: row.updatedAt};
    return row;
  }

  while (documents.length < options.maxKeys) {
    const row = await peek();
    if (row === undefined) {
      break;
    }
    if (!(isOrdinaryListableKey(row.key) && options.include(row))) {
      shift();
      continue;
    }
    documents.push(shift());
  }

  let isTruncated = false;
  for (;;) {
    const next = await peek();
    if (next === undefined) {
      break;
    }
    if (!(isOrdinaryListableKey(next.key) && options.include(next))) {
      shift();
      continue;
    }
    isTruncated = true;
    break;
  }

  return {
    commonPrefixes: [],
    documents,
    isTruncated,
    ...(cursor === undefined ? {} : {lastUpdated: cursor}),
  };
}

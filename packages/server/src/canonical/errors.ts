/** A block that should carry a stable Lexical block id does not. */
export class CanonicalMissingBlockIdError extends Error {
  readonly nodeType: string;

  constructor(nodeType: string) {
    super(`Canonical block ${nodeType} has no block id`);
    this.name = 'CanonicalMissingBlockIdError';
    this.nodeType = nodeType;
  }
}

/** A live asset read cannot resolve the SHA-256 hash an image needs. */
export class CanonicalMissingAssetHashError extends Error {
  readonly assetId: string;

  constructor(assetId: string) {
    super(`No SHA-256 hash supplied for asset ${assetId}`);
    this.name = 'CanonicalMissingAssetHashError';
    this.assetId = assetId;
  }
}

/** A canonical node type this converter does not know how to build. */
export class CanonicalUnsupportedNodeError extends Error {
  readonly nodeType: string;

  constructor(nodeType: string, detail?: string) {
    super(
      `Unsupported canonical node type: ${nodeType}${
        detail === undefined ? '' : ` (${detail})`
      }`,
    );
    this.name = 'CanonicalUnsupportedNodeError';
    this.nodeType = nodeType;
  }
}

/** A canonical text mark this converter cannot represent in Lexical. */
export class CanonicalUnsupportedMarkError extends Error {
  readonly mark: string;

  constructor(mark: string) {
    super(`Unsupported canonical text mark: ${mark}`);
    this.name = 'CanonicalUnsupportedMarkError';
    this.mark = mark;
  }
}

/** A canonical document exceeds the configured byte limit. */
export class CanonicalTooLargeError extends Error {
  readonly bytes: number;
  readonly maxBytes: number;

  constructor(bytes: number, maxBytes: number) {
    super(`Canonical document is ${bytes} bytes; the limit is ${maxBytes}`);
    this.name = 'CanonicalTooLargeError';
    this.bytes = bytes;
    this.maxBytes = maxBytes;
  }
}

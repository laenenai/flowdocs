export type DocumentSummary = {
  /** Present on tree container summaries returned by tree creation. */
  kind?: 'tree';
  id: string;
  bucket: string;
  key: string;
  address: string;
  title: string;
  createdAt: string;
  updatedAt: string;
};

export type DocumentLocation = {
  id: string;
  bucket: string;
  key: string;
};

export type BlockSummary = {
  id: string;
  index: number;
  type: string;
  text: string;
};

export type DocumentRow = {
  id: string;
  bucket: string;
  key: string;
  title: string;
  created_at: Date;
  updated_at: Date;
  state: Buffer | null;
};

export function addressOf(bucket: string, key: string): string {
  return `${bucket}/${key}`;
}

export class HttpError extends Error {
  status: number;
  code?: string;
  details?: unknown;

  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    if (code !== undefined) {
      this.code = code;
    }
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export class NoSuchBucketError extends HttpError {
  constructor(message = 'Bucket not found') {
    super(404, message, 'NoSuchBucket');
    this.name = 'NoSuchBucketError';
  }
}

export class NoSuchKeyError extends HttpError {
  constructor(message = 'Document not found') {
    super(404, message, 'NoSuchKey');
    this.name = 'NoSuchKeyError';
  }
}

export class AccessDeniedError extends HttpError {
  constructor(message = 'Access denied') {
    super(403, message, 'AccessDenied');
    this.name = 'AccessDeniedError';
  }
}

export class KeyAlreadyExistsError extends HttpError {
  constructor(message = 'Key already exists') {
    super(409, message, 'KeyAlreadyExists');
    this.name = 'KeyAlreadyExistsError';
  }
}

export class BlockNotFoundError extends HttpError {
  constructor(blockId: string) {
    super(404, `Block not found: ${blockId}`);
    this.name = 'BlockNotFoundError';
  }
}

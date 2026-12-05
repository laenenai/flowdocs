export type DocumentSummary = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
};

export type BlockSummary = {
  id: string;
  index: number;
  type: string;
  text: string;
};

export type DocumentRow = {
  id: string;
  title: string;
  created_at: Date;
  updated_at: Date;
  state: Buffer | null;
};

export class HttpError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    if (code !== undefined) {
      this.code = code;
    }
  }
}

export class BlockNotFoundError extends HttpError {
  constructor(blockId: string) {
    super(404, `Block not found: ${blockId}`);
    this.name = 'BlockNotFoundError';
  }
}

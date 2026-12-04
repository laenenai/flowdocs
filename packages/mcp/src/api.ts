/**
 * Typed HTTP client for the Lexical Collab HTTP API.
 *
 * Configuration is read from the environment:
 * - `COLLAB_API_URL` (default: `http://localhost:3000`)
 * - `COLLAB_API_TOKEN` (optional bearer token)
 */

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

export type InsertedBlocks = {
  inserted: number;
  blockIds: string[];
};

export type ReplacedBlock = {
  blockId: string;
};

export type TranslationSegment = {
  blockId: string;
  markdown: string;
};

export type TranslationSnapshot = {
  documentId: string;
  language: string;
  sourceHash: string;
  segments: TranslationSegment[];
  updatedAt: string;
  provider: string;
};

export type CollabApiClientOptions = {
  baseUrl?: string;
  token?: string;
  timeoutMs?: number;
  actorId?: string;
  actorName?: string;
  actorColor?: string;
};

const DEFAULT_BASE_URL = 'http://localhost:3000';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY_LENGTH = 2_000;

export class CollabApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(message: string, options: { status?: number; body?: string } = {}) {
    super(message);
    this.name = 'CollabApiError';
    this.status = options.status ?? 0;
    this.body = options.body ?? '';
  }
}

export class CollabApiClient {
  readonly baseUrl: string;
  private readonly token?: string;
  private readonly timeoutMs: number;
  private readonly actor: {id: string; name: string; color: string};

  constructor(options: CollabApiClientOptions = {}) {
    const baseUrl = (options.baseUrl ?? process.env.COLLAB_API_URL)?.trim();
    this.baseUrl = (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');

    const token = (options.token ?? process.env.COLLAB_API_TOKEN)?.trim();
    this.token = token ? token : undefined;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const actorName = (
      options.actorName ??
      process.env.COLLAB_ACTOR_NAME ??
      'MCP Agent'
    ).trim();
    this.actor = {
      id: (
        options.actorId ??
        process.env.COLLAB_ACTOR_ID ??
        'mcp-agent'
      ).trim(),
      name: actorName || 'MCP Agent',
      color: (
        options.actorColor ??
        process.env.COLLAB_ACTOR_COLOR ??
        '#7c3aed'
      ).trim(),
    };
  }

  async listDocuments(): Promise<DocumentSummary[]> {
    const data = await this.request<{ documents?: DocumentSummary[] }>(
      'GET',
      '/api/documents',
    );
    return data.documents ?? [];
  }

  async createDocument(title?: string): Promise<DocumentSummary> {
    return this.request<DocumentSummary>(
      'POST',
      '/api/documents',
      title === undefined ? {} : { title },
    );
  }

  async getDocument(documentId: string): Promise<DocumentSummary> {
    return this.request<DocumentSummary>('GET', documentPath(documentId));
  }

  async renameDocument(
    documentId: string,
    title: string,
  ): Promise<DocumentSummary> {
    return this.request<DocumentSummary>(
      'PATCH',
      documentPath(documentId),
      { title },
    );
  }

  async readDocument(documentId: string): Promise<string> {
    const data = await this.request<{ markdown?: string }>(
      'GET',
      `${documentPath(documentId)}/markdown`,
    );
    return data.markdown ?? '';
  }

  async replaceDocument(
    documentId: string,
    markdown: string,
  ): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(
      'PUT',
      `${documentPath(documentId)}/markdown`,
      { markdown },
    );
  }

  async listBlocks(documentId: string): Promise<BlockSummary[]> {
    const data = await this.request<{ blocks?: BlockSummary[] }>(
      'GET',
      `${documentPath(documentId)}/blocks`,
    );
    return data.blocks ?? [];
  }

  async readBlock(
    documentId: string,
    blockId: string,
  ): Promise<{ blockId: string; markdown: string }> {
    const data = await this.request<{
      blockId?: string;
      markdown?: string;
    }>(
      'GET',
      `${documentPath(documentId)}/blocks/${encodeURIComponent(blockId)}/markdown`,
    );
    return {
      blockId: data.blockId ?? blockId,
      markdown: data.markdown ?? '',
    };
  }

  async insertBlocks(
    documentId: string,
    markdown: string,
    afterBlockId?: string,
  ): Promise<InsertedBlocks> {
    const body: { markdown: string; afterBlockId?: string } = { markdown };
    if (afterBlockId !== undefined) {
      body.afterBlockId = afterBlockId;
    }

    return this.request<InsertedBlocks>(
      'POST',
      `${documentPath(documentId)}/blocks`,
      body,
    );
  }

  async replaceBlock(
    documentId: string,
    blockId: string,
    markdown: string,
  ): Promise<{ blockId?: string }> {
    return this.request<{ blockId?: string }>(
      'PUT',
      `${documentPath(documentId)}/blocks/${encodeURIComponent(blockId)}/markdown`,
      { markdown },
    );
  }

  async deleteBlock(documentId: string, blockId: string): Promise<void> {
    await this.request<void>(
      'DELETE',
      `${documentPath(documentId)}/blocks/${encodeURIComponent(blockId)}`,
    );
  }

  async listTranslations(documentId: string): Promise<TranslationSnapshot[]> {
    const data = await this.request<{
      translations?: TranslationSnapshot[];
    }>('GET', `${documentPath(documentId)}/translations`);
    return data.translations ?? [];
  }

  /**
   * Fetch a cached translation snapshot. A missing snapshot is a normal
   * outcome (HTTP 404), not an error, so it resolves to `null`.
   */
  async getTranslation(
    documentId: string,
    language: string,
  ): Promise<TranslationSnapshot | null> {
    try {
      const data = await this.request<{
        translation?: TranslationSnapshot;
      }>(
        'GET',
        `${documentPath(documentId)}/translations/${encodeURIComponent(language)}`,
      );
      return data.translation ?? null;
    } catch (error) {
      if (error instanceof CollabApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async translateDocument(
    documentId: string,
    language: string,
    sourceLanguage?: string,
  ): Promise<TranslationSnapshot> {
    const body: { sourceLanguage?: string } = {};
    if (sourceLanguage !== undefined) {
      body.sourceLanguage = sourceLanguage;
    }

    const data = await this.request<{ translation?: TranslationSnapshot }>(
      'POST',
      `${documentPath(documentId)}/translations/${encodeURIComponent(language)}`,
      body,
    );

    if (!data.translation) {
      throw new CollabApiError(
        `Collab API returned no translation for ${documentId} (${language}).`,
      );
    }

    return data.translation;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    headers['X-Actor-Id'] = this.actor.id;
    headers['X-Actor-Name'] = this.actor.name;
    headers['X-Actor-Color'] = this.actor.color;

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new CollabApiError(
        `Could not reach the Collab API at ${this.baseUrl} while calling ${method} ${path}: ${cause}. Is the API server running?`,
      );
    }

    const rawBody = await response.text();

    if (!response.ok) {
      const statusText = response.statusText
        ? ` ${response.statusText}`
        : '';
      throw new CollabApiError(
        `Collab API request failed: ${method} ${path} returned HTTP ${response.status}${statusText}. ${describeBody(rawBody)}`,
        { status: response.status, body: rawBody },
      );
    }

    if (response.status === 204 || rawBody.trim() === '') {
      return undefined as T;
    }

    try {
      return JSON.parse(rawBody) as T;
    } catch {
      throw new CollabApiError(
        `Collab API returned invalid JSON for ${method} ${path}: ${truncate(rawBody)}`,
        { status: response.status, body: rawBody },
      );
    }
  }
}

function documentPath(documentId: string): string {
  return `/api/documents/${encodeURIComponent(documentId)}`;
}

function describeBody(rawBody: string): string {
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return 'The response body was empty.';
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      'error' in parsed &&
      typeof (parsed as { error?: unknown }).error === 'string'
    ) {
      return `Error: ${(parsed as { error: string }).error}`;
    }
    return `Response: ${truncate(JSON.stringify(parsed))}`;
  } catch {
    return `Response: ${truncate(trimmed)}`;
  }
}

function truncate(value: string): string {
  return value.length > MAX_ERROR_BODY_LENGTH
    ? `${value.slice(0, MAX_ERROR_BODY_LENGTH)}…`
    : value;
}

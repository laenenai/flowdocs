import {CommentsApiError} from '../comments/httpAdapter';
import {
  validatePdfAnnotation,
  type PdfAnnotation,
  type PdfAnnotationsAdapter,
} from 'flowdoc-pdf/core';

/** A local adapter-routing failure, distinct from HTTP and payload errors. */
export class PdfAnnotationsAdapterError extends Error {
  readonly code = 'unknown-annotation' as const;

  constructor(annotationId: string) {
    super(
      `Cannot locate PDF annotation ${annotationId}: list its asset or create it before update/delete.`,
    );
    this.name = 'PdfAnnotationsAdapterError';
  }
}

export type HttpPdfAnnotationsAdapterOptions = {
  /**
   * Document-scoped FlowDoc API URL, for example
   * `https://flowdoc.example.com/api/documents/<documentId>`.
   */
  baseUrl: string;
  /** Static headers or a function evaluated per request, e.g. an auth token. */
  headers?: HeadersInit | (() => HeadersInit | Promise<HeadersInit>);
  /** Injectable for tests or non-browser runtimes. Defaults to global fetch. */
  fetch?: typeof fetch;
};

function trimBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason;
}

function malformedResponse(body: unknown, detail: string): CommentsApiError {
  return new CommentsApiError(
    502,
    `PDF annotations API returned a malformed response: ${detail}`,
    body,
  );
}

function parseAnnotation(body: unknown): PdfAnnotation {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw malformedResponse(body, 'annotation must be an object.');
  }
  const annotation = body as PdfAnnotation;
  if (
    typeof annotation.id !== 'string' ||
    typeof annotation.createdAt !== 'string' ||
    typeof annotation.updatedAt !== 'string'
  ) {
    throw malformedResponse(
      body,
      'annotation id, createdAt, and updatedAt must be strings.',
    );
  }
  try {
    validatePdfAnnotation(annotation);
  } catch (error) {
    throw malformedResponse(
      body,
      error instanceof Error ? error.message : 'invalid annotation.',
    );
  }
  return annotation;
}

function parseAnnotationEventFrame(
  frame: string,
): {annotationId: string; kind: string} | null {
  let eventName: string | null = null;
  const dataLines: string[] = [];
  for (const rawLine of frame.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0 || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') {
      eventName = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }
  if (eventName !== 'comments' || dataLines.length === 0) return null;
  try {
    const data = JSON.parse(dataLines.join('\n')) as unknown;
    if (data === null || typeof data !== 'object') return null;
    const {annotationId, kind} = data as {
      annotationId?: unknown;
      kind?: unknown;
    };
    if (typeof annotationId !== 'string' || typeof kind !== 'string') {
      return null;
    }
    return {annotationId, kind};
  } catch {
    return null;
  }
}

function annotationPath(assetId: string, annotationId?: string): string {
  const collection = `/assets/${encodeURIComponent(assetId)}/annotations`;
  return annotationId === undefined
    ? collection
    : `${collection}/${encodeURIComponent(annotationId)}`;
}

/**
 * Speaks the FlowDoc PDF annotation REST routes without coupling the package
 * to server types. List or create an annotation before update/delete so the
 * adapter knows which asset-scoped route contains its id (the viewer lists on
 * open). Response payloads are validated before they reach the viewer.
 */
export function createHttpPdfAnnotationsAdapter(
  options: HttpPdfAnnotationsAdapterOptions,
): PdfAnnotationsAdapter {
  const baseUrl = trimBaseUrl(options.baseUrl);
  const doFetch = options.fetch ?? globalThis.fetch;
  const annotationsById = new Map<string, PdfAnnotation>();

  async function request<T>(
    path: string,
    init?: RequestInit,
    signal?: AbortSignal,
  ): Promise<T> {
    throwIfAborted(signal);
    const dynamicHeaders =
      typeof options.headers === 'function'
        ? await options.headers()
        : (options.headers ?? {});
    throwIfAborted(signal);
    const headers = new Headers(dynamicHeaders);
    if (init?.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    let response: Response;
    try {
      response = await doFetch(`${baseUrl}${path}`, {
        ...init,
        headers,
        signal: signal ?? init?.signal,
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw error;
      }
      throw new CommentsApiError(
        0,
        `Could not reach the PDF annotations API: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }

    if (response.status === 204) {
      throwIfAborted(signal);
      return undefined as T;
    }

    const body = await readBody(response);
    throwIfAborted(signal);
    if (!response.ok) {
      const message =
        body !== null &&
        typeof body === 'object' &&
        'error' in body &&
        typeof (body as {error?: unknown}).error === 'string'
          ? (body as {error: string}).error
          : `PDF annotations request failed with status ${response.status}`;
      throw new CommentsApiError(response.status, message, body);
    }
    return body as T;
  }

  function remember(annotation: PdfAnnotation): PdfAnnotation {
    annotationsById.set(annotation.id, annotation);
    return annotation;
  }

  function assetFor(id: string, patch?: Partial<PdfAnnotation>): string {
    const assetId = patch?.assetId ?? annotationsById.get(id)?.assetId;
    if (typeof assetId !== 'string') {
      throw new PdfAnnotationsAdapterError(id);
    }
    return assetId;
  }

  return {
    async list(assetId, signal) {
      const body = await request<unknown>(
        annotationPath(assetId),
        undefined,
        signal,
      );
      if (
        body === null ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        !Array.isArray((body as {annotations?: unknown}).annotations)
      ) {
        throw malformedResponse(body, 'list must contain an annotations array.');
      }
      return (body as {annotations: unknown[]}).annotations.map((value) => {
        const annotation = parseAnnotation(value);
        if (annotation.assetId !== assetId) {
          throw malformedResponse(
            body,
            'listed annotation belongs to a different asset.',
          );
        }
        return remember(annotation);
      });
    },

    async create(input) {
      validatePdfAnnotation(input);
      const body = await request<unknown>(annotationPath(input.assetId), {
        method: 'POST',
        body: JSON.stringify(input),
      });
      const annotation = parseAnnotation(body);
      if (annotation.assetId !== input.assetId) {
        throw malformedResponse(
          body,
          'created annotation belongs to a different asset.',
        );
      }
      return remember(annotation);
    },

    async update(id, patch) {
      const assetId = assetFor(id, patch);
      const body = await request<unknown>(annotationPath(assetId, id), {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      const annotation = parseAnnotation(body);
      if (annotation.id !== id || annotation.assetId !== assetId) {
        throw malformedResponse(
          body,
          'updated annotation id or asset does not match the request.',
        );
      }
      return remember(annotation);
    },

    async delete(id) {
      const assetId = assetFor(id);
      await request<void>(annotationPath(assetId, id), {method: 'DELETE'});
      annotationsById.delete(id);
    },

    subscribe(_assetId, listener, signal) {
      if (signal?.aborted) return () => {};

      const controller = new AbortController();
      let active = true;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let retryDelayMs = 1_000;

      function off(): void {
        if (!active) return;
        active = false;
        signal?.removeEventListener('abort', off);
        if (retryTimer !== null) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        controller.abort();
      }
      signal?.addEventListener('abort', off, {once: true});

      function scheduleReconnect(): void {
        if (!active) return;
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void connect();
        }, retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs * 2, 30_000);
      }

      async function connect(): Promise<void> {
        if (!active) return;
        try {
          const dynamicHeaders =
            typeof options.headers === 'function'
              ? await options.headers()
              : (options.headers ?? {});
          if (!active) return;
          const headers = new Headers(dynamicHeaders);
          headers.set('Accept', 'text/event-stream');
          const response = await doFetch(`${baseUrl}/comments/events`, {
            headers,
            signal: controller.signal,
          });
          if (!active) return;
          if (response.ok && response.body) {
            // A completed handshake resets backoff even if this stream later
            // drops, while transport/handshake failures keep increasing it.
            retryDelayMs = 1_000;
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            while (active) {
              const {done, value} = await reader.read();
              if (done || !active) break;
              buffer += decoder.decode(value, {stream: true});
              let separator = buffer.indexOf('\n\n');
              while (separator !== -1 && active) {
                const frame = buffer.slice(0, separator);
                buffer = buffer.slice(separator + 2);
                const event = parseAnnotationEventFrame(frame);
                if (event !== null) listener(event);
                separator = buffer.indexOf('\n\n');
              }
            }
          }
        } catch {
          // Transport failures, aborted reads, and listener errors all stay
          // inside the adapter. Active subscriptions reconnect; off() stops.
        }
        if (active) scheduleReconnect();
      }

      void connect();
      return off;
    },
  };
}

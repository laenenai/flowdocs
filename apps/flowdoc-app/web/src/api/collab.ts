import { ApiError, apiRequest, requireBody } from './client';

export type CollabToken = {
  token: string;
  expiresAt: string;
};

export type CollabScope = 'document' | 'tree';

/** Fetches and validates the short-lived token for one collaboration room. */
export async function fetchCollabToken(
  documentId: string,
  scope: CollabScope = 'document',
): Promise<CollabToken> {
  const query = `documentId=${encodeURIComponent(documentId)}${
    scope === 'tree' ? '&scope=tree' : ''
  }`;
  const body = requireBody(
    await apiRequest<unknown>(`/bff/collab-token?${query}`),
  );

  if (typeof body !== 'object' || body === null) {
    throw new ApiError(0, body, 'malformed collaboration token response');
  }

  const { token, expiresAt } = body as { token?: unknown; expiresAt?: unknown };
  if (
    typeof token !== 'string' ||
    token.length === 0 ||
    typeof expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(expiresAt))
  ) {
    throw new ApiError(0, body, 'malformed collaboration token response');
  }

  return { token, expiresAt };
}

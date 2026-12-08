import { ApiError, apiRequest, requireBody } from './client';

export type CollabToken = {
  token: string;
  expiresAt: string;
};

/** Fetches and validates the short-lived token for one collaboration room. */
export async function fetchCollabToken(
  documentId: string,
): Promise<CollabToken> {
  const body = requireBody(
    await apiRequest<unknown>(
      `/bff/collab-token?documentId=${encodeURIComponent(documentId)}`,
    ),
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

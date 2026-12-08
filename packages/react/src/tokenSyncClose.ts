/**
 * The reason the collaboration server attaches when it rejects a refreshed
 * token in `onTokenSync`.
 *
 * Hocuspocus transports a thrown hook error to the client as a document
 * connection close with code `1000` and the hook error's `reason`, so the code
 * alone cannot distinguish this rejection from an ordinary provider-initiated
 * close.
 *
 * This literal must match `TOKEN_SYNC_UNAUTHORIZED_REASON` in
 * `packages/server/src/collab.ts`. The React package cannot import server code,
 * so the value is duplicated deliberately; both sides have tests that pin the
 * literal.
 */
export const TOKEN_SYNC_UNAUTHORIZED_REASON = 'token-sync-unauthorized';

export type TokenSyncCloseEvent = {
  code?: number;
  reason?: string;
};

/**
 * Whether a provider `close` event is the server rejecting an in-place token
 * sync (as opposed to a normal close or a network disconnect).
 */
export function isTokenSyncUnauthorizedClose(
  event: TokenSyncCloseEvent | null | undefined,
): boolean {
  return (
    event?.code === 1000 && event.reason === TOKEN_SYNC_UNAUTHORIZED_REASON
  );
}

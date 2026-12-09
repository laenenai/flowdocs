export type AuthVerifierProbeOptions = {
  /** JWKS mode: the remote key set the verifier will use. */
  jwksUrl?: string;
  /** Key-file mode: the key was parsed at startup, so readiness is a cheap true. */
  publicKeyFile?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

const SUCCESS_CACHE_MS = 30_000;
const FAILURE_CACHE_MS = 5_000;
const JWKS_TIMEOUT_MS = 2_000;

function hasEd25519Key(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) {
    return false;
  }
  const keys = (body as {keys?: unknown}).keys;
  if (!Array.isArray(keys)) {
    return false;
  }
  return keys.some((key) => {
    if (typeof key !== 'object' || key === null) {
      return false;
    }
    const candidate = key as Record<string, unknown>;
    return candidate.kty === 'OKP' && candidate.crv === 'Ed25519';
  });
}

/**
 * Builds the readiness probe for the token verifier. Key-file mode is ready as
 * soon as startup parsed the key. JWKS mode must reach the issuer, receive HTTP
 * 200, and expose at least one Ed25519 OKP key; success is cached for 30s and
 * failure for 5s so a broken issuer fails readiness without a fetch storm.
 */
export function createAuthVerifierProbe(
  options: AuthVerifierProbeOptions,
): () => Promise<boolean> {
  const jwksUrl = (options.jwksUrl ?? '').trim();
  const publicKeyFile = (options.publicKeyFile ?? '').trim();

  if (jwksUrl === '') {
    return async () => publicKeyFile !== '';
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  let cached: {ok: boolean; expiresAt: number} | null = null;

  return async () => {
    const at = now();
    if (cached !== null && at < cached.expiresAt) {
      return cached.ok;
    }

    let ok = false;
    try {
      const response = await fetchImpl(jwksUrl, {
        headers: {accept: 'application/json'},
        signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
      });
      ok = response.status === 200 && hasEd25519Key(await response.json());
    } catch {
      ok = false;
    }

    cached = {ok, expiresAt: at + (ok ? SUCCESS_CACHE_MS : FAILURE_CACHE_MS)};
    return ok;
  };
}

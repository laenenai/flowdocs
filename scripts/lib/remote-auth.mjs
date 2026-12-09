import {readFileSync} from 'node:fs';

/**
 * Resolve an externally minted token from an explicit env var or token file.
 * `label` describes the target in the failure copy, and `hint` explains why a
 * locally generated token is not acceptable.
 */
export function resolveRemoteToken(env, {tokenName, fileVar, label, hint}) {
  const token = (env[tokenName] ?? '').trim();
  if (token !== '') {
    return token;
  }

  const file = (env[fileVar] ?? '').trim();
  if (file === '') {
    throw new Error(
      `${tokenName} or ${fileVar} is required when targeting ${label}: ${hint}`,
    );
  }

  try {
    const contents = readFileSync(file, 'utf8').trim();
    if (contents === '') {
      throw new Error('empty token file');
    }
    return contents;
  } catch (error) {
    throw new Error(
      `${fileVar} is set but unreadable (${file}): ` +
        (error instanceof Error ? error.message : String(error)),
    );
  }
}

/**
 * Resolve the externally minted token a harness must use against a remote
 * cluster. A locally generated issuer's public key is never installed there,
 * so silently minting local tokens would produce a stack of 401s.
 *
 * `prefix` is the harness env prefix: LOAD or CHAOS.
 */
export function remoteAuthToken(env, prefix) {
  return resolveRemoteToken(env, {
    fileVar: `${prefix}_AUTH_TOKEN_FILE`,
    hint:
      'the harness cannot install its generated public key in a remote cluster. ' +
      `Mint a token trusted by that cluster and provide it via ${prefix}_AUTH_TOKEN.`,
    label: 'remote instances',
    tokenName: `${prefix}_AUTH_TOKEN`,
  });
}

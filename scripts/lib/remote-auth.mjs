import {readFileSync} from 'node:fs';

/**
 * Resolve the externally minted token a harness must use against a remote
 * cluster. A locally generated issuer's public key is never installed there,
 * so silently minting local tokens would produce a stack of 401s.
 *
 * `prefix` is the harness env prefix: LOAD or CHAOS.
 */
export function remoteAuthToken(env, prefix) {
  const tokenName = `${prefix}_AUTH_TOKEN`;
  const fileVar = `${prefix}_AUTH_TOKEN_FILE`;
  const token = (env[tokenName] ?? '').trim();
  if (token !== '') {
    return token;
  }

  const file = (env[fileVar] ?? '').trim();
  if (file === '') {
    throw new Error(
      `${tokenName} or ${fileVar} is required when targeting remote instances: ` +
        'the harness cannot install its generated public key in a remote cluster. ' +
        `Mint a token trusted by that cluster and provide it via ${tokenName}.`,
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

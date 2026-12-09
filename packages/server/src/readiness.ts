import type {InstanceState} from './instance.js';

export type ReadinessCheck = {ok: boolean; error?: string; ledgerHeadHash?: string; retentionMode?: 'dry-run' | 'purge-signed-off'};

export type ReadinessResult = {
  ready: boolean;
  checks: Record<string, ReadinessCheck>;
};

export type Readiness = {
  api(): Promise<ReadinessResult>;
  websocket(): Promise<ReadinessResult>;
};

type NamedCheck = {
  name: string;
  run: () => Promise<ReadinessCheck>;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function probe(name: string, check: () => Promise<boolean>): NamedCheck {
  return {
    name,
    run: async () => {
      try {
        return {ok: await check()};
      } catch (error) {
        return {ok: false, error: errorMessage(error)};
      }
    },
  };
}

/**
 * Readiness composes the drain flag with dependency probes. A result is
 * ready only when every included check is ok; a throwing probe counts as a
 * failed check carrying the error message.
 *
 * API readiness does not require Redis because read-only API traffic does
 * not use it. WebSocket readiness does: without Redis fan-out an instance
 * cannot host live documents.
 *
 * `defaultTreeTemplate` fails both readiness results when the configured
 * default tree template is missing, deprecated, wrong-kind, or
 * hash-mismatched, so an instance whose default is unusable never re-enters
 * the ingress pools. It is optional only so embedders that never serve tree
 * creation (existing tests) can construct readiness; the production wiring
 * in `index.ts` always supplies it.
 */
export function createReadiness(input: {
  instance: InstanceState;
  postgres: () => Promise<boolean>;
  redis: () => Promise<boolean>;
  migrations: () => Promise<boolean>;
  /** Real token-verifier reachability: key-file parse or JWKS fetch. */
  authVerifier?: () => Promise<boolean>;
  /** Production proves the API uses only runtime membership, never operator/retention escalation. */
  databaseRoles?: () => Promise<boolean>;
  defaultTreeTemplate?: () => Promise<boolean>;
  /** Actual Express/Hocuspocus inventory; production wiring always supplies it. */
  treeAuthorizerCoverage?: () => Promise<boolean>;
  /** Full-chain verification; successful results expose only the verified head. */
  tombstoneLedger?: () => Promise<string>;
  retentionPurgeSignedOff?: () => boolean;
}): Readiness {
  const draining: NamedCheck = {
    name: 'draining',
    run: async () =>
      input.instance.draining
        ? {ok: false, error: 'instance is draining'}
        : {ok: true},
  };
  const postgres = probe('postgres', input.postgres);
  const migrations = probe('migrations', input.migrations);
  const authVerifier =
    input.authVerifier === undefined
      ? null
      : probe('authVerifier', input.authVerifier);
  const redis = probe('redis', input.redis);
  const databaseRoles = input.databaseRoles === undefined ? null : probe('databaseRoles',input.databaseRoles);
  const defaultTreeTemplate =
    input.defaultTreeTemplate === undefined
      ? null
      : probe('defaultTreeTemplate', input.defaultTreeTemplate);
  const treeAuthorizerCoverage =
    input.treeAuthorizerCoverage === undefined
      ? null
      : probe('treeAuthorizerCoverage', input.treeAuthorizerCoverage);
  const tombstoneLedger: NamedCheck | null = input.tombstoneLedger === undefined ? null : {
    name: 'tombstoneLedger',
    run: async () => {
      try { return {ok: true, ledgerHeadHash: await input.tombstoneLedger!()}; }
      catch { return {ok: false, error: 'TombstoneLedgerUnavailable'}; }
    },
  };
  const retentionControl: NamedCheck = {
    name: 'retentionControl',
    run: async () => ({ok: true, retentionMode: input.retentionPurgeSignedOff?.() === true ? 'purge-signed-off' : 'dry-run'}),
  };

  async function evaluate(checks: NamedCheck[]): Promise<ReadinessResult> {
    const entries = await Promise.all(
      checks.map(async (check) => [check.name, await check.run()] as const),
    );
    const results: Record<string, ReadinessCheck> = {};
    for (const [name, result] of entries) {
      results[name] = result;
    }
    return {
      ready: entries.every(([, result]) => result.ok),
      checks: results,
    };
  }

  const apiChecks = [draining, postgres, migrations];
  const websocketChecks = [draining, postgres, migrations, redis];
  if (authVerifier !== null) {
    apiChecks.push(authVerifier);
    websocketChecks.push(authVerifier);
  }
  if (databaseRoles !== null) {
    apiChecks.push(databaseRoles);
    websocketChecks.push(databaseRoles);
  }
  if (defaultTreeTemplate !== null) {
    apiChecks.push(defaultTreeTemplate);
    websocketChecks.push(defaultTreeTemplate);
  }
  if (treeAuthorizerCoverage !== null) {
    apiChecks.push(treeAuthorizerCoverage);
    websocketChecks.push(treeAuthorizerCoverage);
  }
  if (tombstoneLedger !== null) {
    apiChecks.push(tombstoneLedger);
    websocketChecks.push(tombstoneLedger);
    apiChecks.push(retentionControl);
    websocketChecks.push(retentionControl);
  }

  return {
    api: () => evaluate(apiChecks),
    websocket: () => evaluate(websocketChecks),
  };
}

import { useEffect, useState } from 'react';
import { getAppConfig, type AppConfig } from '../api/client';

/**
 * Loads the BFF boot configuration once per page. Tree pages call this to
 * learn the shared collaboration URL before minting a tree-scoped token.
 */
export function useAppConfig(): {
  config: AppConfig | null;
  error: Error | null;
} {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    let active = true;
    getAppConfig()
      .then((loaded) => {
        if (active) {
          setConfig(loaded);
          setError(null);
        }
      })
      .catch((failure: unknown) => {
        if (active) {
          setError(
            failure instanceof Error ? failure : new Error(String(failure)),
          );
        }
      });
    return () => {
      active = false;
    };
  }, []);

  return { config, error };
}

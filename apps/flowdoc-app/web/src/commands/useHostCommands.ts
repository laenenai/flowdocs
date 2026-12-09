import { useEffect, useState } from 'react';
import type { CommandsConfig } from 'flowdoc';
import { listCommands } from '../api/app';

export type UseHostCommandsResult = {
  config?: CommandsConfig;
  error: string | null;
};

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function useHostCommands(): UseHostCommandsResult {
  const [config, setConfig] = useState<CommandsConfig>();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    listCommands(controller.signal)
      .then((commands) => {
        if (!active) {
          return;
        }
        setConfig({
          items: commands.map((command) => ({
            id: command.id,
            label: command.label,
            hint: command.hint,
            keywords: command.keywords,
            run: ({ insertText }) => insertText(command.text),
          })),
        });
        setError(null);
      })
      .catch((cause: unknown) => {
        if (active) {
          setConfig(undefined);
          setError(errorMessage(cause));
        }
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  return { config, error };
}

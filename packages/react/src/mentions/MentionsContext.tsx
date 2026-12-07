import {createContext, useContext, type JSX, type ReactNode} from 'react';

import type {MentionsConfig} from './types';

const MentionsContext = createContext<MentionsConfig | null>(null);

/** Makes the host mention adapter available to nodes and menus. */
export function MentionsProvider({
  config,
  children,
}: {
  config: MentionsConfig | undefined;
  children: ReactNode;
}): JSX.Element {
  return (
    <MentionsContext.Provider value={config ?? null}>
      {children}
    </MentionsContext.Provider>
  );
}

export function useMentionsConfig(): MentionsConfig | null {
  return useContext(MentionsContext);
}

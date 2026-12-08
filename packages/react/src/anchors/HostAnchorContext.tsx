import {createContext,useContext,useRef,type JSX,type ReactNode} from 'react';
import type {HostAnchorConfig} from './types';

export type HostAnchorContextValue = {
  config: HostAnchorConfig | null;
  readOnly: boolean;
  authorizationGeneration: number;
  /** Monotonic purge epoch; token strings never enter resolved state. */
  authorizationEpoch: number;
};

const HostAnchorContext = createContext<HostAnchorContextValue>({
  config: null,readOnly: false,authorizationGeneration: 0,authorizationEpoch: 0,
});

export type HostAnchorProviderProps = {
  config?: HostAnchorConfig | null;
  readOnly?: boolean;
  authorizationGeneration?: number;
  authorizationToken?: string;
  children: ReactNode;
};

export function HostAnchorProvider({
  config,readOnly = false,authorizationGeneration = 0,authorizationToken,children,
}: HostAnchorProviderProps): JSX.Element {
  const previousToken = useRef(authorizationToken);
  const tokenVersion = useRef(0);
  if (previousToken.current !== authorizationToken) {
    previousToken.current = authorizationToken;
    tokenVersion.current += 1;
  }
  return (
    <HostAnchorContext.Provider value={{
      config: config ?? null,readOnly,authorizationGeneration,
      authorizationEpoch: authorizationGeneration * 1000003 + tokenVersion.current,
    }}>
      {children}
    </HostAnchorContext.Provider>
  );
}

export function useHostAnchorContext(): HostAnchorContextValue {
  return useContext(HostAnchorContext);
}
export function useHostAnchorConfig(): HostAnchorConfig | null {
  return useContext(HostAnchorContext).config;
}

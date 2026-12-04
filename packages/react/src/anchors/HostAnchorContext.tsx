import {createContext, useContext, type JSX, type ReactNode} from 'react';
import type {HostAnchorConfig} from './types';

export type HostAnchorContextValue = {
  config: HostAnchorConfig | null;
  readOnly: boolean;
};

const HostAnchorContext = createContext<HostAnchorContextValue>({
  config: null,
  readOnly: false,
});

export type HostAnchorProviderProps = {
  /** The host anchor integration. Omit it to render labels only. */
  config?: HostAnchorConfig | null;
  /** Host-level read-only flag passed through to every anchor renderer. */
  readOnly?: boolean;
  children: ReactNode;
};

/**
 * Makes the host anchor renderer and creation flow available to anchor
 * decorator nodes. A missing provider is a supported state: documents with
 * anchors still open and show their stored labels.
 */
export function HostAnchorProvider({
  config,
  readOnly = false,
  children,
}: HostAnchorProviderProps): JSX.Element {
  return (
    <HostAnchorContext.Provider value={{config: config ?? null, readOnly}}>
      {children}
    </HostAnchorContext.Provider>
  );
}

/** Full anchor context, including the host-level read-only flag. */
export function useHostAnchorContext(): HostAnchorContextValue {
  return useContext(HostAnchorContext);
}

/** Returns the host anchor config, or `null` when the host did not supply one. */
export function useHostAnchorConfig(): HostAnchorConfig | null {
  return useContext(HostAnchorContext).config;
}

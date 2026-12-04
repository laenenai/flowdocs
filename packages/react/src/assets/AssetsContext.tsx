import {createContext, useContext, type JSX, type ReactNode} from 'react';
import type {AssetsConfig} from './types';

const AssetsContext = createContext<AssetsConfig | null>(null);

export type AssetsProviderProps = {
  /** The host adapter. Omit it to render existing image nodes as unavailable. */
  assets?: AssetsConfig | null;
  children: ReactNode;
};

/**
 * Makes the host asset adapter available to image decorator nodes. The
 * provider is deliberately permissive: a missing adapter is a supported state
 * so a document containing images can still be opened read-only.
 */
export function AssetsProvider({
  assets,
  children,
}: AssetsProviderProps): JSX.Element {
  return (
    <AssetsContext.Provider value={assets ?? null}>
      {children}
    </AssetsContext.Provider>
  );
}

/**
 * Returns the asset adapter, or `null` when the host did not supply one.
 * Never throws, so image nodes can render an unavailable placeholder instead
 * of breaking the editor.
 */
export function useAssets(): AssetsConfig | null {
  return useContext(AssetsContext);
}

import type {ComponentType} from 'react';

export type HostOrigin = {origin: string; routeIds: readonly string[]};

/** Only static HTTPS origins (or loopback in explicit development) become navigation URLs. */
export function fixedHostRoute(
  routeId: string,allowedOrigins: readonly HostOrigin[],development = false,
): string | null {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(routeId)) return null;
  for (const allowed of allowedOrigins) {
    if (!allowed.routeIds.includes(routeId)) continue;
    let origin: URL;
    try { origin = new URL(allowed.origin); } catch { continue; }
    if (origin.username !== '' || origin.password !== '' ||
      origin.pathname !== '/' || origin.search !== '' || origin.hash !== '') continue;
    const loopback = development && origin.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(origin.hostname);
    if (origin.protocol !== 'https:' && !loopback) continue;
    if (development || !loopback) return `${origin.origin}/sections/${routeId}`;
  }
  return null;
}

/** Only a host-issued opaque ref and explicitly author-written display text are stored. */
export type HostAnchorPayload = {
  anchorType: string;
  ref: string;
  label: string;
  display: 'inline' | 'block';
};

export type HostAnchorResolution = {
  /** A bounded route identifier chosen by the host's fixed route allowlist. */
  routeId: string;
  /** Computed locally from allowedOrigins; never returned by a target service. */
  url?: string | null;
};

export type HostAnchorRenderProps = {
  anchor: HostAnchorPayload;
  readOnly: boolean;
  authorizationGeneration: number;
  /** Present only for the current generation/token and current ref. */
  resolution: HostAnchorResolution | null;
  update: (next: HostAnchorPayload) => void;
  remove: () => void;
};

export type HostAnchorConfig = {
  create: (context: {
    defaultDisplay?: 'inline' | 'block';
    selectedText?: string;
  }) => Promise<HostAnchorPayload | null>;
  render: ComponentType<HostAnchorRenderProps>;
  /** Maximum accepted ref length; the security ceiling is always 64. */
  maxRefLength?: number;
  maxLabelLength?: number;
  allowedTypes?: string[];
  /** Fixed server-side record lookup. It is never a URL/fetch callback. */
  resolve?: (context: {
    ref: string;
    generation: number;
    signal: AbortSignal;
  }) => Promise<HostAnchorResolution | null>;
  /** Static route IDs allowed from resolve; defaults to ['section']. */
  allowedRouteIds?: string[];
  /** Static navigation origins. No origin means route-only rendering without navigation. */
  allowedOrigins?: readonly HostOrigin[];
  /** Loopback HTTP is accepted only when this is explicitly true. */
  development?: boolean;
};

export const DEFAULT_HOST_ANCHOR_MAX_REF_LENGTH = 64;
export const DEFAULT_HOST_ANCHOR_MAX_LABEL_LENGTH = 300;

export type HostAnchorValidationConfig = Pick<
  HostAnchorConfig,
  'maxRefLength' | 'maxLabelLength' | 'allowedTypes'
>;

export type HostAnchorValidationResult =
  | {ok: true; anchor: HostAnchorPayload}
  | {ok: false; error: string};

const CONTROL_OR_LINE_BREAK = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const BASE64URL = /^[A-Za-z0-9_-]{22,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return globalThis.btoa(binary).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
}

/** Canonical base64url with at least 128 decoded bits; URLs/paths are not encodable aliases. */
export function isOpaqueHostRef(value: unknown): value is string {
  if (typeof value !== 'string' || !BASE64URL.test(value)) return false;
  try {
    const normalized = value.replaceAll('-','+').replaceAll('_','/');
    const decoded = globalThis.atob(normalized);
    const bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
    return bytes.byteLength >= 16 && encodeBase64Url(bytes) === value;
  } catch {
    return false;
  }
}

export function validateHostAnchorPayload(
  input: unknown,
  config: HostAnchorValidationConfig = {},
): HostAnchorValidationResult {
  if (!isRecord(input)) return {ok: false,error: 'Anchor payload must be an object.'};
  const {anchorType,display,label,ref} = input;
  if (typeof anchorType !== 'string' || anchorType.trim() === '') {
    return {ok: false,error: 'Anchor type must be a non-empty string.'};
  }
  if (config.allowedTypes !== undefined && !config.allowedTypes.includes(anchorType)) {
    return {ok: false,error: 'Anchor type is not allowed.'};
  }
  const maxRefLength = Math.min(64,config.maxRefLength ?? DEFAULT_HOST_ANCHOR_MAX_REF_LENGTH);
  if (typeof ref !== 'string' || ref.length > maxRefLength || !isOpaqueHostRef(ref) || CONTROL_OR_LINE_BREAK.test(ref)) {
    return {ok: false,error: 'Anchor ref must be a canonical opaque base64url value with at least 128 bits.'};
  }
  if (typeof label !== 'string') return {ok: false,error: 'Anchor label must be a string.'};
  const maxLabelLength = config.maxLabelLength ?? DEFAULT_HOST_ANCHOR_MAX_LABEL_LENGTH;
  if (label.length > maxLabelLength || CONTROL_OR_LINE_BREAK.test(label)) {
    return {ok: false,error: `Anchor label is longer than ${maxLabelLength} characters or contains controls.`};
  }
  if (display !== 'inline' && display !== 'block') {
    return {ok: false,error: 'Anchor display must be inline or block.'};
  }
  return {ok: true,anchor: {anchorType,display,label,ref}};
}

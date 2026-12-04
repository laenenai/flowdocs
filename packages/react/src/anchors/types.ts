import type {ComponentType} from 'react';

/**
 * The only host data stored in the document for an anchor. `ref` is opaque to
 * the editor and untrusted: the host renderer decides how to resolve it and
 * what it is allowed to display.
 */
export type HostAnchorPayload = {
  anchorType: string;
  ref: string;
  label: string;
  display: 'inline' | 'block';
};

/**
 * Props passed to the host-rendered anchor component. The editor never calls
 * the host backend itself; the renderer owns authorization, loading, and any
 * fallback UI.
 */
export type HostAnchorRenderProps = {
  anchor: HostAnchorPayload;
  readOnly: boolean;
  update: (next: HostAnchorPayload) => void;
  remove: () => void;
};

/**
 * Host-provided anchor integration. When this is omitted, existing anchors
 * still render their stored label and the toolbar hides both insert actions.
 */
export type HostAnchorConfig = {
  create: (context: {
    defaultDisplay?: 'inline' | 'block';
    /** Selected text when the action came from the floating toolbar. */
    selectedText?: string;
  }) => Promise<HostAnchorPayload | null>;
  render: ComponentType<HostAnchorRenderProps>;
  /** Maximum accepted ref length. Defaults to 512. */
  maxRefLength?: number;
  /** Maximum accepted label length. Defaults to 300. */
  maxLabelLength?: number;
  /** Optional allowlist of anchor types. Omit to accept any type. */
  allowedTypes?: string[];
};

export const DEFAULT_HOST_ANCHOR_MAX_REF_LENGTH = 512;
export const DEFAULT_HOST_ANCHOR_MAX_LABEL_LENGTH = 300;

/** The config fields used by validation, exposed so tests can reuse them. */
export type HostAnchorValidationConfig = Pick<
  HostAnchorConfig,
  'maxRefLength' | 'maxLabelLength' | 'allowedTypes'
>;

export type HostAnchorValidationResult =
  | {ok: true; anchor: HostAnchorPayload}
  | {ok: false; error: string};

const CONTROL_OR_LINE_BREAK = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Validates a payload returned by the host `create`/`update` flow. Refs never
 * become URLs in the editor, but they are still length-capped and rejected if
 * they contain line breaks or control characters so a hostile value cannot
 * corrupt the document or a downstream export.
 */
export function validateHostAnchorPayload(
  input: unknown,
  config: HostAnchorValidationConfig = {},
): HostAnchorValidationResult {
  if (!isRecord(input)) {
    return {ok: false, error: 'Anchor payload must be an object.'};
  }

  const {anchorType, display, label, ref} = input;

  if (typeof anchorType !== 'string' || anchorType.trim() === '') {
    return {ok: false, error: 'Anchor type must be a non-empty string.'};
  }
  if (
    config.allowedTypes !== undefined &&
    !config.allowedTypes.includes(anchorType)
  ) {
    return {ok: false, error: 'Anchor type is not allowed.'};
  }

  if (typeof ref !== 'string' || ref.trim() === '') {
    return {ok: false, error: 'Anchor ref must be a non-empty string.'};
  }
  const maxRefLength =
    config.maxRefLength ?? DEFAULT_HOST_ANCHOR_MAX_REF_LENGTH;
  if (ref.length > maxRefLength) {
    return {
      ok: false,
      error: `Anchor ref is longer than ${maxRefLength} characters.`,
    };
  }
  if (CONTROL_OR_LINE_BREAK.test(ref)) {
    return {
      ok: false,
      error: 'Anchor ref must not contain line breaks or control characters.',
    };
  }

  if (typeof label !== 'string') {
    return {ok: false, error: 'Anchor label must be a string.'};
  }
  const maxLabelLength =
    config.maxLabelLength ?? DEFAULT_HOST_ANCHOR_MAX_LABEL_LENGTH;
  if (label.length > maxLabelLength) {
    return {
      ok: false,
      error: `Anchor label is longer than ${maxLabelLength} characters.`,
    };
  }

  if (display !== 'inline' && display !== 'block') {
    return {ok: false, error: 'Anchor display must be inline or block.'};
  }

  return {
    ok: true,
    anchor: {anchorType, display, label, ref},
  };
}

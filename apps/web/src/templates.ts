/**
 * Pure template types and presentation helpers shared by the gallery, the
 * create form and the API client. Nothing here performs I/O, so the strings
 * the UI shows can be tested without a DOM or a server.
 *
 * Shapes mirror `packages/server/src/templates/routes.ts` and
 * `packages/server/src/templates/types.ts`; keep them in sync.
 */

/** A string, or the locales a template currently supports. */
export type LocalizedText = string | {en?: string; ar?: string};

export type TemplateScope = 'bucket' | 'deployment';

/** A gallery card: enough metadata to preview and pin a version. */
export type TemplateSummary = {
  id: string;
  version: string;
  scope: TemplateScope;
  label: LocalizedText;
  requiredCount: number;
  optionalCount: number;
};

export type TemplateBlock = {
  key: string;
  type: string;
  level?: number;
  label: LocalizedText;
  required: boolean;
  instructions?: LocalizedText;
  initialText?: LocalizedText;
  initialItems?: string[];
  table?: {columns: string[]};
};

export type TemplateManifest = {
  schema: number;
  id: string;
  version: string;
  defaultLocale: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  approval: {mode: string; role: string};
  blocks: TemplateBlock[];
  checks: unknown[];
};

/** The full manifest response from `/api/templates/:id/versions/:version`. */
export type TemplateDetail = {
  templateId: string;
  version: string;
  scope: TemplateScope;
  label: LocalizedText;
  manifest: TemplateManifest;
};

/** One preview row, with its localized label and instructions already resolved. */
export type TemplateBlockView = {
  key: string;
  type: string;
  label: string;
  instructions: string | null;
  required: boolean;
};

export type TemplateBlockGroups = {
  required: TemplateBlockView[];
  optional: TemplateBlockView[];
};

export type TemplateCreateInput = {
  title: string;
  key?: string;
  templateId: string;
  templateVersion: string;
  locale?: string;
};

export type TemplateCreateBody = {
  title: string;
  key?: string;
  templateId: string;
  templateVersion: string;
  locale?: string;
};

/**
 * Resolves a localized value for `locale`, falling back to English and then to
 * any non-blank translation. Blank strings are treated as missing.
 */
export function localizedText(
  value: LocalizedText | null | undefined,
  locale = 'en',
): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }

  const translations = value as Record<string, string | undefined>;
  const preferred = translations[locale];
  if (typeof preferred === 'string' && preferred.trim() !== '') {
    return preferred;
  }

  const english = translations.en;
  if (typeof english === 'string' && english.trim() !== '') {
    return english;
  }

  for (const candidate of Object.values(translations)) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return candidate;
    }
  }

  return '';
}

/** The human label for a gallery card or a preview header. */
export function templateLabel(
  template: Pick<TemplateSummary, 'label'>,
  locale = 'en',
): string {
  return localizedText(template.label, locale);
}

export function templateScopeLabel(scope: TemplateScope): string {
  return scope === 'deployment' ? 'Deployment template' : 'Bucket template';
}

export function blockCountLabel(count: number): string {
  return count === 1 ? '1 block' : `${count} blocks`;
}

/** "3 required · 2 optional", the card's block-count summary. */
export function templateBlockSummary(
  requiredCount: number,
  optionalCount: number,
): string {
  return `${requiredCount} required · ${optionalCount} optional`;
}

/** Splits a manifest into required and optional preview rows, preserving order. */
export function groupTemplateBlocks(
  manifest: Pick<TemplateManifest, 'blocks'>,
  locale = 'en',
): TemplateBlockGroups {
  const groups: TemplateBlockGroups = {required: [], optional: []};

  for (const block of manifest.blocks) {
    const view: TemplateBlockView = {
      key: block.key,
      type: block.type,
      label: localizedText(block.label, locale),
      instructions:
        block.instructions === undefined
          ? null
          : localizedText(block.instructions, locale) || null,
      required: block.required,
    };
    (block.required ? groups.required : groups.optional).push(view);
  }

  return groups;
}

/**
 * Builds the POST body for `/api/documents`. Text is trimmed and blank
 * optional fields are omitted, so the server sees the same defaults the form
 * advertises. The template version is always pinned.
 */
export function templateCreateBody(input: TemplateCreateInput): TemplateCreateBody {
  const key = input.key?.trim() ?? '';
  const locale = input.locale?.trim() ?? '';

  return {
    title: input.title.trim(),
    ...(key === '' ? {} : {key}),
    templateId: input.templateId.trim(),
    templateVersion: input.templateVersion.trim(),
    ...(locale === '' ? {} : {locale}),
  };
}

function errorStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('status' in error)) {
    return null;
  }
  const status = (error as {status?: unknown}).status;
  return typeof status === 'number' ? status : null;
}

/**
 * Turns an API failure into guidance a reader can act on. 403/404/422 are the
 * statuses the template routes return; every other failure keeps the server's
 * or network layer's own message.
 */
export function describeTemplateError(error: unknown): string {
  const status = errorStatus(error);
  if (status === 403) {
    return 'You do not have access to this template. Ask a bucket owner for permission.';
  }
  if (status === 404) {
    return 'Template not found. It may have been unpublished or belong to another bucket.';
  }
  if (status === 422) {
    const detail =
      error instanceof Error && error.message.trim() !== ''
        ? error.message
        : 'The template could not be used as requested.';
    return `The template request was rejected: ${detail}`;
  }
  if (error instanceof Error && error.message.trim() !== '') {
    return error.message;
  }
  return 'Something went wrong.';
}

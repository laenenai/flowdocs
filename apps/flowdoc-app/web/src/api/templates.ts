import { localizedText } from './text';
import type {
  TemplateBlockGroups,
  TemplateBlockView,
  TemplateCreateBody,
  TemplateCreateInput,
  TemplateManifest,
  TemplateScope,
  TemplateSummary,
} from './types';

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
  const groups: TemplateBlockGroups = { required: [], optional: [] };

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
    ...(key === '' ? {} : { key }),
    templateId: input.templateId.trim(),
    templateVersion: input.templateVersion.trim(),
    ...(locale === '' ? {} : { locale }),
  };
}

function errorStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('status' in error)) {
    return null;
  }
  const status = (error as { status?: unknown }).status;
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

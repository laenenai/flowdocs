/**
 * Public types for FlowDoc template authoring: registry records, the manifest
 * view the preview model reads, and the client contract the UI is rendered
 * against. The shapes mirror the server's template registry routes exactly.
 */

export type LocalizedText = string | Record<string, string>;
export type TemplateScope = 'bucket' | 'deployment';
export type TemplateSourceFormat = 'yaml' | 'json';
export type TemplateSourceError = {path: string; message: string};
export type BucketSummary = {name: string; displayName?: string | null};
export type TemplateSummary = {
  id: string; version: string; scope: TemplateScope; label: LocalizedText;
  requiredCount: number; optionalCount: number; kind?: 'tree';
};
export type TemplateDetail = {
  templateId: string; version: string; scope: TemplateScope;
  label: LocalizedText; manifest: unknown;
};
export type PublishedTemplate = {
  templateId: string; version: string; scope: TemplateScope; bucket: string | null;
  status: string; label: LocalizedText; manifestHash: string; schemaVersion: number;
};
export type TemplateValidationResult =
  | {valid: true; manifest: unknown; manifestHash: string}
  | {valid: false; errors: TemplateSourceError[]};

export type AuthoringManifest = {
  schema: 1 | 2 | 3;
  id: string;
  version: string;
  defaultLocale?: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  blocks?: Array<{key: string; type: string; label: LocalizedText; required: boolean; instructions?: LocalizedText}>;
  sections?: Array<{key: string; label: LocalizedText; instructions?: LocalizedText}>;
  checks?: unknown[];
  authoring?: {presence?: string};
  sectionTypes?: Record<string, {label: LocalizedText; authoring?: {presence?: string}}>;
  acl?: Record<string, {
    label: LocalizedText;
    capabilities?: string[];
    sections?: Record<string, string[]>;
  }>;
  tree?: {root: {
    key: string; type: string; label: LocalizedText;
    authoring?: {presence?: string}; children?: unknown[];
  }};
};

export type TemplateAuthoringClient = {
  listBuckets(): Promise<BucketSummary[]>;
  listTemplates(bucket?: string): Promise<TemplateSummary[]>;
  getTemplate(id: string, version: string): Promise<TemplateDetail>;
  validateTemplateSource(input: {source: string; format: TemplateSourceFormat}): Promise<TemplateValidationResult>;
  publishTemplateSource(input: {source: string; format: TemplateSourceFormat; scope: TemplateScope; bucket?: string}): Promise<PublishedTemplate>;
};

export type TemplateAuthoringProps = {
  client: TemplateAuthoringClient;
  initialBucket?: string;
  onPublished?: (published: PublishedTemplate) => void;
  onBack?: () => void;
};

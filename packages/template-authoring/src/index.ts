import './styles.css';

import {TemplateAuthoring} from './TemplateAuthoring.js';

export {TemplateAuthoring};
export {TemplateAuthoringHttpError} from './errors.js';
export {
  createHttpTemplateAuthoringClient,
  type HttpTemplateAuthoringOptions,
} from './httpClient.js';
export {
  authoringBody,
  describePublishError,
  formatValidationErrors,
  localizedText,
  summarizeManifest,
  validateBody,
  type ManifestSummary,
} from './model.js';
export type {
  AuthoringManifest,
  BucketSummary,
  LocalizedText,
  PublishedTemplate,
  TemplateAuthoringClient,
  TemplateAuthoringProps,
  TemplateDetail,
  TemplateScope,
  TemplateSourceError,
  TemplateSourceFormat,
  TemplateSummary,
  TemplateValidationResult,
} from './types.js';

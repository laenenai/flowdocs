import {HttpError} from '../types.js';
import {TemplateValidationError, type TemplateManifest} from './types.js';
import {parseTemplateManifest} from './validate.js';

/**
 * Load a stored, pinned manifest. The registry row is immutable, so a manifest
 * this build cannot validate (a future schema, an unknown check kind, or an
 * unknown workflow) is an unsupported definition, not an internal failure.
 *
 * Only validation failures are translated. Every other error is rethrown so a
 * real bug is still visible as a 500 instead of being disguised as a 409.
 */
export function parsePinnedTemplateManifest(input: unknown): TemplateManifest {
  try {
    return parseTemplateManifest(input);
  } catch (error) {
    if (error instanceof TemplateValidationError) {
      throw new HttpError(
        409,
        `The pinned template manifest is not supported by this server: ${error.message}`,
        'UnsupportedDefinition',
        {path: error.path},
      );
    }
    throw error;
  }
}

import {describe, expect, it} from 'vitest';

import {HttpError} from '../types.js';
import {FlowdocError} from './errors.js';

describe('FlowdocError', () => {
  it('carries an HTTP status, a stable error code, and a message', () => {
    const error = new FlowdocError(
      422,
      'InvalidManifest',
      'Manifest is not valid',
    );

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.name).toBe('FlowdocError');
    expect(error.status).toBe(422);
    expect(error.code).toBe('InvalidManifest');
    expect(error.message).toBe('Manifest is not valid');
  });
});

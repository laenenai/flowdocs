// A JavaScript engine failure must never cross the facade as an untyped
// exception; Rust normalizes it to the same OpenFailed contract as a PDF error.
import {test, expect} from 'vitest';
import {loadFacade} from '../test-helpers/load-facade.mjs';

test('preserves a structured resource code without parsing the display message', async () => {
  const facade = await loadFacade();
  facade.init_engine({
    openDocument() {
      return 0;
    },
    lastError() {
      return 'decoded stream exceeded its byte budget';
    },
    lastErrorCode() {
      return 'ResourceLimitExceeded';
    },
    pageCount() {
      return 0;
    },
    closeDocument() {},
  });

  expect(() => facade.open_document(new Uint8Array([0x25, 0x50, 0x44, 0x46])))
    .toThrow(expect.objectContaining({
      name: 'ResourceLimitError',
      code: 'ResourceLimitExceeded',
      message: 'ResourceLimitExceeded: decoded stream exceeded its byte budget',
    }));
});

test('normalizes a throwing engine adapter to OpenFailed', async () => {
  const facade = await loadFacade();
  facade.init_engine({
    openDocument() {
      throw new Error('boundary exploded');
    },
    lastError() {
      return 'not reached';
    },
    pageCount() {
      return 0;
    },
    closeDocument() {},
  });

  expect(() => facade.open_document(new Uint8Array([0x25, 0x50, 0x44, 0x46])))
    .toThrow(/^OpenFailed: /);
});

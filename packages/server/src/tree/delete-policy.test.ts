import {describe, expect, it, vi} from 'vitest';

import {assertDocumentDeleteAllowed} from './delete-policy.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';

function lookup(options: {container?: boolean; content?: boolean}) {
  return {
    isTreeContainer: vi.fn(async () => options.container ?? false),
    isTreeContentDocument: vi.fn(async () => options.content ?? false),
  };
}

describe('assertDocumentDeleteAllowed', () => {
  it('rejects a tree container with 409 TreeContainerDeleteNotSupported', async () => {
    const check = lookup({container: true});

    await expect(
      assertDocumentDeleteAllowed(DOCUMENT_ID, check),
    ).rejects.toMatchObject({
      status: 409,
      code: 'TreeContainerDeleteNotSupported',
    });
    expect(check.isTreeContainer).toHaveBeenCalledWith(DOCUMENT_ID);
  });

  it('rejects section content with 409 TreeContentInUse', async () => {
    const check = lookup({content: true});

    await expect(
      assertDocumentDeleteAllowed(DOCUMENT_ID, check),
    ).rejects.toMatchObject({
      status: 409,
      code: 'TreeContentInUse',
    });
    expect(check.isTreeContentDocument).toHaveBeenCalledWith(DOCUMENT_ID);
  });

  it('resolves for a document outside any tree', async () => {
    const check = lookup({});

    await expect(
      assertDocumentDeleteAllowed(DOCUMENT_ID, check),
    ).resolves.toBeUndefined();
    expect(check.isTreeContainer).toHaveBeenCalledWith(DOCUMENT_ID);
    expect(check.isTreeContentDocument).toHaveBeenCalledWith(DOCUMENT_ID);
  });

  it('checks the container before the content', async () => {
    const check = lookup({container: true, content: true});

    await expect(
      assertDocumentDeleteAllowed(DOCUMENT_ID, check),
    ).rejects.toMatchObject({
      status: 409,
      code: 'TreeContainerDeleteNotSupported',
    });
    expect(check.isTreeContentDocument).not.toHaveBeenCalled();
  });
});

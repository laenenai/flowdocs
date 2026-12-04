// @vitest-environment jsdom
import {LexicalComposer} from '@lexical/react/LexicalComposer';
import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import type {JSX} from 'react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {Toolbar} from '../Toolbar';
import {AssetsProvider} from './AssetsContext';
import {
  DEFAULT_MAX_IMAGE_BYTES,
  ImageUploadPlugin,
  validateImageFile,
} from './ImageUploadPlugin';
import type {AssetsConfig} from './types';

afterEach(cleanup);

function renderEditor(assets?: AssetsConfig): void {
  function Editor(): JSX.Element {
    return (
      <LexicalComposer
        initialConfig={{
          namespace: 'lce-image-upload-test',
          nodes: [],
          onError: (error: Error) => {
            throw error;
          },
          theme: {},
        }}
      >
        <AssetsProvider assets={assets}>
          <Toolbar />
          <ImageUploadPlugin assets={assets} />
        </AssetsProvider>
      </LexicalComposer>
    );
  }

  render(<Editor />);
}

const assets: AssetsConfig = {
  fetch: vi.fn(),
  upload: vi.fn(),
};

describe('image upload toolbar action', () => {
  it('is absent when no asset adapter is configured', () => {
    renderEditor(undefined);

    expect(screen.queryByRole('button', {name: 'Insert image'})).toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });

  it('is present with the exact Insert image label and opens the file picker', () => {
    renderEditor(assets);

    const button = screen.getByRole('button', {name: 'Insert image'});
    expect(button).not.toBeNull();

    const input = document.querySelector<HTMLInputElement>(
      'input[type="file"]',
    );
    expect(input).not.toBeNull();
    expect(input?.accept).toBe(
      'image/jpeg,image/png,image/webp,image/avif,image/gif',
    );

    const click = vi.spyOn(input as HTMLInputElement, 'click');
    fireEvent.click(button);
    expect(click).toHaveBeenCalledTimes(1);
    click.mockRestore();
  });
});

describe('validateImageFile', () => {
  it('accepts the five supported image types under the cap', () => {
    for (const type of [
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/avif',
      'image/gif',
    ]) {
      expect(validateImageFile({size: 1024, type})).toBeNull();
    }
  });

  it('rejects unsupported types, empty files, and oversized files', () => {
    expect(validateImageFile({size: 1024, type: 'image/svg+xml'})).toBe(
      'Choose a JPEG, PNG, WebP, AVIF, or GIF image.',
    );
    expect(validateImageFile({size: 0, type: 'image/png'})).toBe(
      'The selected image is empty.',
    );
    expect(
      validateImageFile({
        size: DEFAULT_MAX_IMAGE_BYTES + 1,
        type: 'image/png',
      }),
    ).toBe('Image is too large. The maximum size is 10 MiB.');
  });
});

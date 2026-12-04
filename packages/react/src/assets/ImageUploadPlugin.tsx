import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  $createParagraphNode,
  $getRoot,
  $getSelection,
  COMMAND_PRIORITY_EDITOR,
  createCommand,
  type LexicalCommand,
} from 'lexical';
import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type JSX,
  type RefObject,
} from 'react';
import {$createImageNode} from './ImageNode';
import type {AssetsConfig} from './types';

/** The image types the server accepts, used for the file picker filter. */
export const IMAGE_ACCEPT =
  'image/jpeg,image/png,image/webp,image/avif,image/gif';

/** Opens the hidden image picker from the toolbar. */
export const INSERT_IMAGE_COMMAND: LexicalCommand<void> = createCommand(
  'INSERT_IMAGE_COMMAND',
);

/** Client-side guard; the server still enforces its own configured cap. */
export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const SUPPORTED_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif',
]);

export function isSupportedImageType(type: string): boolean {
  return SUPPORTED_IMAGE_TYPES.has(type);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mib = bytes / (1024 * 1024);
    return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    return `${Math.ceil(bytes / 1024)} KiB`;
  }
  return `${bytes} bytes`;
}

/**
 * Returns a user-facing validation message, or `null` when the file may be
 * uploaded. The MIME type is only a hint here: the server inspects the bytes.
 */
export function validateImageFile(
  file: Pick<File, 'size' | 'type'>,
  maxBytes: number = DEFAULT_MAX_IMAGE_BYTES,
): string | null {
  if (!isSupportedImageType(file.type)) {
    return 'Choose a JPEG, PNG, WebP, AVIF, or GIF image.';
  }
  if (file.size === 0) {
    return 'The selected image is empty.';
  }
  if (file.size > maxBytes) {
    return `Image is too large. The maximum size is ${formatBytes(maxBytes)}.`;
  }
  return null;
}

function imageAltFromFile(file: File): string {
  const withoutExtension = file.name.replace(/\.[^.]+$/, '').trim();
  return (withoutExtension || 'Image').slice(0, 300);
}

type UploadStatus = {
  tone: 'info' | 'error';
  text: string;
};

export type ImageUploadPluginProps = {
  assets?: AssetsConfig;
  /**
   * The hidden input rendered by the plugin. The toolbar owns the visible
   * “Insert image” button and clicks this input.
   */
  inputRef?: RefObject<HTMLInputElement | null>;
};

/**
 * Hidden image picker plus upload orchestration. The file is posted through
 * the host adapter, then an `ImageNode` is inserted at the current selection
 * (or appended in a new paragraph when there is no selection). The input value
 * is reset immediately so picking the same file twice still fires `change`.
 */
export function ImageUploadPlugin({
  assets,
  inputRef,
}: ImageUploadPluginProps): JSX.Element | null {
  const [editor] = useLexicalComposerContext();
  const internalInputRef = useRef<HTMLInputElement>(null);
  const resolvedInputRef = inputRef ?? internalInputRef;
  const [uploading, setUploading] = useState(false);
  const [status, setStatus] = useState<UploadStatus | null>(null);
  const config = assets;

  useEffect(
    () =>
      editor.registerCommand(
        INSERT_IMAGE_COMMAND,
        () => {
          if (config !== undefined) {
            resolvedInputRef.current?.click();
          }
          return true;
        },
        COMMAND_PRIORITY_EDITOR,
      ),
    [config, editor, resolvedInputRef],
  );

  if (config === undefined) {
    return null;
  }

  const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Reset before awaiting so the same file can be chosen again.
    event.target.value = '';
    if (file === undefined) {
      return;
    }

    const maxBytes = config.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    const validationError = validateImageFile(file, maxBytes);
    if (validationError !== null) {
      setStatus({tone: 'error', text: validationError});
      return;
    }

    setUploading(true);
    setStatus({tone: 'info', text: `Uploading ${file.name}…`});
    try {
      const asset = await config.upload(file);
      editor.update(
        () => {
          const node = $createImageNode({
            assetId: asset.id,
            alt: imageAltFromFile(file),
            width: asset.width,
            height: asset.height,
          });
          const selection = $getSelection();
          if (selection !== null) {
            selection.insertNodes([node]);
          } else {
            // No selection (for example after losing focus): append a new
            // paragraph at the root rather than dropping the upload.
            const paragraph = $createParagraphNode();
            paragraph.append(node);
            $getRoot().append(paragraph);
            paragraph.selectEnd();
          }
        },
        {discrete: true},
      );
      setStatus({tone: 'info', text: `Inserted ${file.name}.`});
      editor.focus();
    } catch (error) {
      setStatus({
        tone: 'error',
        text:
          error instanceof Error && error.message
            ? `Upload failed. ${error.message}`
            : 'Upload failed.',
      });
    } finally {
      setUploading(false);
    }
  };

  return (
    <>
      <input
        ref={resolvedInputRef}
        accept={IMAGE_ACCEPT}
        aria-label="Image file"
        disabled={uploading}
        hidden
        onChange={(event) => void handleFile(event)}
        type="file"
      />
      {status !== null ? (
        <div
          className={`lce-image-upload-status lce-image-upload-status--${status.tone}`}
          role={status.tone === 'error' ? 'alert' : 'status'}
        >
          <span>{status.text}</span>
          <button
            aria-label="Dismiss image upload message"
            className="lce-image-upload-dismiss"
            onClick={() => setStatus(null)}
            type="button"
          >
            ×
          </button>
        </div>
      ) : null}
    </>
  );
}

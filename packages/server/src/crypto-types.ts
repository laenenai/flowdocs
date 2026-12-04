/**
 * Shared cryptographic contracts for document envelope encryption.
 *
 * Providers only wrap/unwrap a data-encryption key (DEK). Content is always
 * encrypted locally with AES-256-GCM so a key provider never sees plaintext.
 */

/** How document content is identified in the AAD. */
export type ContentKind = 'state' | 'history';

export type WrappedKey = {
  /** Provider-specific wrapped DEK (for example `vault:v1:...`). */
  wrapped: string;
  /** Key version of the KEK that wrapped this DEK. */
  keyVersion: number;
  /** Provider name persisted with the wrapped key (`local` or `openbao`). */
  provider: string;
};

export type KeyProvider = {
  wrapKey(dek: Buffer, context: string): Promise<WrappedKey>;
  unwrapKey(
    wrapped: string,
    keyVersion: number,
    context: string,
  ): Promise<Buffer>;
};

export type EncryptedPayload = {
  ciphertext: Buffer;
  nonce: Buffer;
  tag: Buffer;
  wrappedDek: string;
  keyVersion: number;
  provider: string;
  algorithm: 'aes-256-gcm';
};

export type EncryptedBlob = Pick<EncryptedPayload, 'ciphertext' | 'nonce' | 'tag'>;

export type EncryptionProviderName = 'local' | 'openbao';

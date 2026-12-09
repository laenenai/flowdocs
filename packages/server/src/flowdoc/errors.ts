import {HttpError} from '../types.js';

export type FlowdocErrorCode =
  | 'InvalidProfileOption'
  | 'UnsupportedImportMode'
  | 'InvalidTitle'
  | 'InvalidKey'
  | 'MissingFile'
  | 'InvalidMultipart'
  | 'InvalidZip'
  | 'AccessDenied'
  | 'BackupReturnTombstonedResource'
  | 'NoSuchKey'
  | 'NoSuchBucket'
  | 'KeyAlreadyExists'
  | 'DocumentMoved'
  | 'PayloadTooLarge'
  | 'UnsupportedMedia'
  | 'InternalStateUnavailable'
  | 'InvalidManifest'
  | 'InvalidDocument'
  | 'UnsupportedFormatVersion'
  | 'UnsupportedNodeType'
  | 'UnsupportedNodeVersion'
  | 'UnsupportedFeature'
  | 'ChecksumMismatch'
  | 'AssetIntegrityError'
  | 'InvalidLink'
  | 'InvalidHostAnchor'
  | 'InvalidMention'
  | 'InvalidBlockId'
  | 'InvalidComments'
  | 'InvalidAnnotations'
  | 'InvalidHistory'
  | 'HistoryTooLarge'
  | 'CommentsTooLarge'
  | 'UnexpectedEntry'
  | 'MissingEntry'
  | 'InvalidEntryPath'
  | 'DuplicateEntry'
  | 'SymlinkEntry'
  | 'DirectoryEntry'
  | 'EncryptedEntry'
  | 'UnsupportedCompression';

export class FlowdocError extends HttpError {
  declare readonly code: FlowdocErrorCode;

  constructor(status: number, code: FlowdocErrorCode, message: string) {
    super(status, message, code);
    this.name = 'FlowdocError';
  }
}

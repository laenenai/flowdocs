import {getExactTemplate, type Queryable} from './db.js';
import type {TreeTemplatePin} from './default-tree.js';
import {parseTreeTemplateManifest, type TreeTemplateManifest} from './tree-manifest.js';
import type {TemplateRecord, TemplateStatus} from './types.js';
import {templateManifestHash} from './validate.js';

const SEMVER_RE = /^\d+\.\d+\.\d+$/;

/** Lifecycle states a selection may resolve, per selection kind. */
const SELECTION_STATUSES: Record<
  'new-instance' | 'existing-pin',
  readonly TemplateStatus[]
> = {
  // New-instance selections may name only a published version.
  'new-instance': ['published'],
  // Existing pins keep resolving deprecated versions; deprecation only
  // excludes a version from new selections.
  'existing-pin': ['published', 'deprecated'],
};

/** The pin itself is malformed: blank id, non-SemVer version, or missing hash. */
export class TreeTemplatePinInvalid extends Error {
  readonly pin: TreeTemplatePin;

  constructor(pin: TreeTemplatePin, detail: string) {
    super(`Tree template pin ${pin.id}@${pin.version} is invalid: ${detail}`);
    this.name = 'TreeTemplatePinInvalid';
    this.pin = pin;
  }
}

/**
 * No acceptable registry row exists for the exact pin: missing, invisible to
 * this bucket, or in a lifecycle state the selection cannot use. The pin is
 * never resolved as `latest`, another version, another manifest, a snapshot,
 * or the configured default.
 */
export class TreeTemplateUnavailable extends Error {
  readonly pin: TreeTemplatePin;

  constructor(pin: TreeTemplatePin, detail: string) {
    super(`Tree template ${pin.id}@${pin.version} is unavailable: ${detail}`);
    this.name = 'TreeTemplateUnavailable';
    this.pin = pin;
  }
}

/** The row exists but is not the pinned standalone schema-3 tree manifest. */
export class TreeTemplateKindMismatch extends Error {
  readonly pin: TreeTemplatePin;

  constructor(pin: TreeTemplatePin, detail: string) {
    super(
      `Tree template ${pin.id}@${pin.version} does not match the pin: ${detail}`,
    );
    this.name = 'TreeTemplateKindMismatch';
    this.pin = pin;
  }
}

/** The pinned or stored canonical hash does not match the row's manifest. */
export class TreeTemplateHashMismatch extends Error {
  readonly pin: TreeTemplatePin;

  constructor(pin: TreeTemplatePin, detail: string) {
    super(
      `Tree template ${pin.id}@${pin.version} does not match the pin: ${detail}`,
    );
    this.name = 'TreeTemplateHashMismatch';
    this.pin = pin;
  }
}

function assertValidPin(pin: TreeTemplatePin): void {
  if (typeof pin.id !== 'string' || pin.id.trim() === '') {
    throw new TreeTemplatePinInvalid(pin, 'the id must be a non-empty template id');
  }
  if (typeof pin.version !== 'string' || !SEMVER_RE.test(pin.version)) {
    throw new TreeTemplatePinInvalid(
      pin,
      'the version must be exact SemVer MAJOR.MINOR.PATCH — never latest, a range, or a wildcard',
    );
  }
  if (typeof pin.manifestHash !== 'string' || pin.manifestHash === '') {
    throw new TreeTemplatePinInvalid(
      pin,
      'the manifestHash must be a non-empty canonical hash',
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

/**
 * Resolve one exact pinned tree template for the caller's bucket.
 *
 * The lookup is exact by ID, version, visibility scope, and canonical hash:
 * a `new-instance` selection resolves only a published row, an
 * `existing-pin` selection also resolves a deprecated one, and anything else
 * — wrong scope, hash mismatch, wrong kind, `latest`, a range — throws with
 * no fallback. The stored manifest is revalidated through the canonical
 * standalone parser before it is returned, and its recomputed hash must
 * match the row's stored hash, so a tampered row cannot ride a pin.
 */
export async function loadExactTreeTemplate(input: {
  pin: TreeTemplatePin;
  bucket: string;
  db?: Queryable;
  selection: 'new-instance' | 'existing-pin';
}): Promise<{record: TemplateRecord; manifest: TreeTemplateManifest}> {
  assertValidPin(input.pin);
  const statuses = SELECTION_STATUSES[input.selection];
  const record = await getExactTemplate(input.pin.id, input.pin.version, {
    bucket: input.bucket,
    statuses,
    db: input.db,
  });
  if (record === null) {
    throw new TreeTemplateUnavailable(
      input.pin,
      `no ${statuses.join(' or ')} row is visible to this bucket for that exact id and version`,
    );
  }
  if (!statuses.includes(record.status)) {
    throw new TreeTemplateUnavailable(
      input.pin,
      `the row status is ${record.status}, which a ${input.selection} selection cannot use`,
    );
  }
  if (record.scope === 'bucket' && record.bucket !== input.bucket) {
    throw new TreeTemplateUnavailable(
      input.pin,
      'the row belongs to another bucket and is not visible to this one',
    );
  }
  const stored: unknown = record.manifest;
  if (
    record.schemaVersion !== 3 ||
    !isPlainObject(stored) ||
    stored.schema !== 3 ||
    stored.kind !== 'tree'
  ) {
    throw new TreeTemplateKindMismatch(
      input.pin,
      'the row is not a schema-3 kind tree template',
    );
  }
  if (record.manifestHash !== input.pin.manifestHash) {
    throw new TreeTemplateHashMismatch(
      input.pin,
      'the pinned manifest hash does not match the registry row',
    );
  }
  if (templateManifestHash(record.manifest) !== record.manifestHash) {
    throw new TreeTemplateHashMismatch(
      input.pin,
      'the registry row hash does not match the canonical hash of its own stored manifest',
    );
  }
  let manifest: TreeTemplateManifest;
  try {
    manifest = parseTreeTemplateManifest(record.manifest);
  } catch (error) {
    throw new TreeTemplateKindMismatch(
      input.pin,
      `the stored manifest fails standalone validation: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (manifest.id !== record.templateId || manifest.version !== record.version) {
    throw new TreeTemplateKindMismatch(
      input.pin,
      'the stored manifest identity does not match the registry row',
    );
  }
  return {record, manifest};
}

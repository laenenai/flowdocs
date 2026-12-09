// Advisory JSON Schema for the schema-1 tree authoring input, not normalized
// output. The server remains authoritative
// (packages/server/src/templates/validate.ts and tree-manifest.ts). Schema 1 is
// tree-only: blocks and checks belong to section types, and the tree is a
// root-first placement graph. Host content remains a schema-1 tree feature.
//
// Every named property and definition carries a `description`. Descriptions are
// advisory text surfaced by completion and hover; they never change validation.

const nonEmptyString = {type: 'string', minLength: 1};
const version = {
  type: 'string',
  pattern: '^\\d+\\.\\d+\\.\\d+$',
  description: 'Semantic version of the published template, for example 1.4.0.',
};
const localizedText = {$ref: '#/definitions/localizedText'};

const blockProperties = {
  key: {
    ...nonEmptyString,
    description: 'Stable identifier that checks and policies use to reference the block.',
  },
  type: {
    enum: ['heading', 'paragraph', 'bulleted-list', 'numbered-list', 'table'],
    description: 'Editor used to author the block; it decides which seed fields apply.',
  },
  level: {
    type: 'integer',
    minimum: 1,
    maximum: 6,
    description: 'Heading depth from 1 to 6, used only by heading blocks.',
  },
  label: {
    ...localizedText,
    description: 'Display name of the block in the authoring interface.',
  },
  required: {
    type: 'boolean',
    description: 'Whether authors must fill the block before the section can be submitted.',
  },
  instructions: {
    ...localizedText,
    description: 'Hint shown to the author while the block is being filled in.',
  },
  initialText: {
    ...localizedText,
    description: 'Text pre-filled into the block when the section is created.',
  },
  initialItems: {
    type: 'array',
    items: {type: 'string'},
    description: 'Entries pre-filled when a list block is created.',
  },
  table: {
    $ref: '#/definitions/table',
    description: 'Column layout and optional seed rows, used by table blocks.',
  },
  readonly: {
    type: 'boolean',
    description: 'Whether the block is fixed content authors cannot edit.',
  },
};

const policyProperties = {
  presence: {
    enum: ['required', 'optional'],
    description: 'Whether the placement must exist; required placements cannot be removed.',
  },
  removal: {
    enum: ['subtree', 'promote', 'forbid'],
    description:
      'What happens when the placement is removed: subtree deletes its descendants, ' +
      'promote lifts them into the parent, and forbid refuses removal.',
  },
  addChildren: {
    oneOf: [
      {enum: ['any', 'none']},
      {type: 'array', items: {type: 'string'}},
    ],
    description:
      'Section types authors may add directly below: any allows every declared type, ' +
      'none allows none, and a list names the allowed types.',
  },
  minChildren: {
    type: 'integer',
    minimum: 0,
    description: 'Fewest direct children the placement must keep.',
  },
  maxChildren: {
    oneOf: [
      {type: 'integer', minimum: 0},
      {type: 'null'},
    ],
    description: 'Most direct children the placement may accumulate, or null for no limit.',
  },
  renamable: {
    type: 'boolean',
    description: 'Whether authors may rename the placement in the tree.',
  },
  movable: {
    $ref: '#/definitions/movable',
    description: 'How authors may move the placement; the reorder and reparent flags break it down.',
  },
};

const policyFields = [
  'presence',
  'removal',
  'addChildren',
  'minChildren',
  'maxChildren',
  'renamable',
  'movable',
];

const treeCapabilities = {
  type: 'array',
  minItems: 1,
  uniqueItems: true,
  items: {enum: ['read', 'comment', 'edit', 'review', 'manage_tree']},
  description: 'Tree actions granted to a role, where manage_tree covers structural changes.',
};

const treeAclOverride = {
  type: 'object',
  additionalProperties: treeCapabilities,
  description: 'Per-role overrides mapping a role name to the capabilities it grants here.',
};

export const manifestSchema: Record<string, unknown> = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  definitions: {
    nonEmptyString: {
      ...nonEmptyString,
      description: 'Free-form text that must contain at least one character.',
    },
    localizedText: {
      oneOf: [
        nonEmptyString,
        {
          type: 'object',
          properties: {
            en: {
              type: 'string',
              description: 'Text shown when the reader\'s locale is English.',
            },
            ar: {
              type: 'string',
              description: 'Text shown when the reader\'s locale is Arabic.',
            },
          },
          additionalProperties: false,
          minProperties: 1,
        },
      ],
      description: 'Reader-facing text, either one plain string or entries per locale.',
    },
    table: {
      type: 'object',
      properties: {
        columns: {
          type: 'array',
          minItems: 1,
          items: {type: 'string'},
          description: 'Column headers in display order; at least one is required.',
        },
        initialRows: {
          type: 'array',
          items: {type: 'array', items: {type: 'string'}},
          description: 'Rows of cells pre-filled when the table is created, each matching the column count.',
        },
      },
      required: ['columns'],
      additionalProperties: false,
      description: 'Layout of a table block: its columns and optional seed rows.',
    },
    block: {
      type: 'object',
      properties: blockProperties,
      required: ['key', 'type', 'label', 'required'],
      additionalProperties: false,
      description: 'Structured field inside a section, authored with its matching editor.',
    },
    check: {
      type: 'object',
      properties: {
        id: {
          ...nonEmptyString,
          description: 'Name distinguishing the check within its section type.',
        },
        kind: {
          enum: [
            'block_present',
            'block_filled',
            'block_min_words',
            'table_min_rows',
            'table_required_cells',
          ],
          description: 'Rule applied to the referenced block, such as requiring content or table rows.',
        },
        block: {
          ...nonEmptyString,
          description: 'Key of the block the check inspects.',
        },
        min: {
          type: 'integer',
          description: 'Threshold the check enforces, such as a minimum word or row count.',
        },
        columns: {
          type: 'array',
          items: {type: 'string'},
          description: 'Table columns the required-cells check inspects.',
        },
        message: {
          ...nonEmptyString,
          description: 'Feedback shown to the author when the check fails.',
        },
        severity: {
          enum: ['blocking', 'advisory'],
          description: 'Whether a failed check blocks submission or only warns.',
        },
      },
      required: ['id', 'kind', 'block', 'message'],
      additionalProperties: false,
      description: 'Rule evaluated against a block when a section is submitted.',
    },
    workflow: {
      type: 'object',
      properties: {
        id: {
          const: 'flowdoc/single-review',
          description: 'Workflow to run; schema 1 recognizes only flowdoc/single-review.',
        },
        version: {
          const: 1,
          description: 'Workflow definition revision; always 1 today.',
        },
      },
      required: ['id', 'version'],
      additionalProperties: false,
      description: 'Review workflow of the template; the built-in single review is the only choice.',
    },
    movable: {
      type: 'object',
      properties: {
        reorder: {
          type: 'boolean',
          description: 'Whether authors may swap the placement with its siblings.',
        },
        reparent: {
          type: 'boolean',
          description: 'Whether authors may move the placement under a different parent.',
        },
      },
      required: ['reorder', 'reparent'],
      additionalProperties: false,
      description: 'Moves authors may perform on the placement.',
    },
    completeTreePolicy: {
      type: 'object',
      properties: policyProperties,
      required: policyFields,
      additionalProperties: false,
      description: 'Complete tree policy; every field must be stated explicitly.',
    },
    partialTreePolicy: {
      type: 'object',
      properties: policyProperties,
      additionalProperties: false,
      description: 'Tree policy overrides; fields left out fall back to the template baseline.',
    },
    placementTreePolicy: {
      type: 'object',
      properties: {
        ...policyProperties,
        initial: {
          enum: ['included', 'omitted'],
          description: 'Whether instantiated documents start with the placement or wait until an author adds it.',
        },
      },
      additionalProperties: false,
      description: 'Tree policy for one placement, layered over the template baseline.',
    },
    treeCapabilities,
    treeAclOverride,
    treeRole: {
      type: 'object',
      properties: {
        label: {
          ...localizedText,
          description: 'Display name of the role in sharing and review views.',
        },
        capabilities: {
          $ref: '#/definitions/treeCapabilities',
          description: 'Tree actions the role may perform.',
        },
      },
      required: ['label', 'capabilities'],
      additionalProperties: false,
      description: 'A named role and the capabilities it grants on a tree.',
    },
    treeAcl: {
      type: 'object',
      properties: {
        owner: {
          $ref: '#/definitions/treeRole',
          description: 'Role held by whoever owns the instantiated document.',
        },
      },
      required: ['owner'],
      additionalProperties: {$ref: '#/definitions/treeRole'},
      description: 'Roles of trees instantiated from the template; every role besides owner is named by its key.',
    },
    hostRoleExpectations: {
      type: 'object',
      properties: {
        read: {
          type: 'array',
          items: {type: 'string'},
          description: 'Roles that must be able to read the hosted content.',
        },
        edit: {
          type: 'array',
          items: {type: 'string'},
          description: 'Roles that must be able to change the hosted content.',
        },
      },
      additionalProperties: false,
      description: 'Access the host integration expects for its content.',
    },
    content: {
      oneOf: [
        {
          type: 'object',
          properties: {
            kind: {
              const: 'document',
              description: 'Section content is authored in the editor from the section type blocks.',
            },
          },
          required: ['kind'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            kind: {
              const: 'host',
              description: 'Section content is embedded from a registered host integration.',
            },
            hostType: {
              type: 'string',
              minLength: 1,
              description: 'Registered host integration providing the content.',
            },
            hostConfig: {
              type: 'object',
              description: 'Settings handed to the host integration when the section is created.',
            },
            hostRoleExpectations: {
              $ref: '#/definitions/hostRoleExpectations',
              description: 'Roles the host integration needs to read and change its content.',
            },
          },
          required: ['kind', 'hostType', 'hostConfig'],
          additionalProperties: false,
        },
      ],
      description: 'What a section of the type holds: authored document blocks or embedded host content.',
    },
    sectionType: {
      type: 'object',
      properties: {
        label: {
          ...localizedText,
          description: 'Display name of sections created from this type.',
        },
        instructions: {
          ...localizedText,
          description: 'Guidance shown to authors of sections of this type.',
        },
        content: {
          $ref: '#/definitions/content',
          description: 'Whether the section holds authored blocks or embedded host content.',
        },
        hostTypes: {
          type: 'array',
          minItems: 1,
          items: {type: 'string'},
          description: 'Host integrations the section type may embed; required whenever content is a host.',
        },
        authoring: {
          $ref: '#/definitions/partialTreePolicy',
          description: 'Policy defaults inherited by placements of this section type.',
        },
        acl: {
          $ref: '#/definitions/treeAclOverride',
          description: 'Capability overrides per role for placements of this section type.',
        },
        blocks: {
          type: 'array',
          items: {$ref: '#/definitions/block'},
          description: 'Structured fields authors fill in for document sections of this type.',
        },
        checks: {
          type: 'array',
          items: {$ref: '#/definitions/check'},
          description: 'Rules evaluated against the blocks when a section is submitted.',
        },
        lockOverrideRoles: {
          type: 'array',
          items: {type: 'string'},
          description: 'Roles that may unlock a locked section of this type.',
        },
        review: {
          enum: ['required', 'optional', 'none'],
          description: 'Whether sections of this type pass review before changes take effect.',
        },
      },
      required: ['label', 'content'],
      additionalProperties: false,
      description: 'One section shape of the template: its content, blocks, checks, and policies.',
    },
    placement: {
      type: 'object',
      properties: {
        key: {
          ...nonEmptyString,
          description: 'Identifier of the placement, unique within the tree.',
        },
        type: {
          ...nonEmptyString,
          description: 'Section type instantiated at this placement.',
        },
        label: {
          ...localizedText,
          description: 'Display name of the placement in the tree.',
        },
        instructions: {
          ...localizedText,
          description: 'Guidance shown when the author focuses the placement.',
        },
        authoring: {
          $ref: '#/definitions/placementTreePolicy',
          description: 'Policy for this placement, layered over the template baseline.',
        },
        acl: {
          $ref: '#/definitions/treeAclOverride',
          description: 'Capability overrides per role for this placement.',
        },
        children: {
          type: 'array',
          items: {$ref: '#/definitions/placement'},
          description: 'Placements nested directly below this one.',
        },
      },
      required: ['key', 'type', 'label', 'children'],
      additionalProperties: false,
      description: 'Node of the tree naming the section type that appears there and its policies.',
    },
    rootPlacement: {
      type: 'object',
      properties: {
        key: {
          ...nonEmptyString,
          description: 'Identifier of the root placement.',
        },
        type: {
          ...nonEmptyString,
          description: 'Section type instantiated at the root of every document.',
        },
        label: {
          ...localizedText,
          description: 'Display name of the root placement in the tree.',
        },
        instructions: {
          ...localizedText,
          description: 'Guidance shown when the author focuses the root placement.',
        },
        authoring: {
          $ref: '#/definitions/completeTreePolicy',
          description: 'Complete policy of the root placement; every field must be stated here.',
        },
        acl: {
          $ref: '#/definitions/treeAclOverride',
          description: 'Capability overrides per role for the root placement.',
        },
        children: {
          type: 'array',
          items: {$ref: '#/definitions/placement'},
          description: 'Placements nested directly below the root.',
        },
      },
      required: ['key', 'type', 'label', 'authoring', 'children'],
      additionalProperties: false,
      description: 'Entry point of the tree; every instantiated document starts at this placement.',
    },
  },
  type: 'object',
  properties: {
    schema: {
      const: 1,
      description: 'Revision of the manifest format; schema 1 authors the tree-only template shape.',
    },
    kind: {
      const: 'tree',
      description: 'Template shape; schema 1 only authors section trees, not documents.',
    },
    id: {
      ...nonEmptyString,
      description: 'Identifier of the template in the registry, for example acme/policy.',
    },
    version,
    defaultLocale: {
      enum: ['en', 'ar'],
      description: 'Locale used when localized text has no entry for the reader\'s locale.',
    },
    label: {
      ...localizedText,
      description: 'Display name of the template in the registry.',
    },
    instructions: {
      ...localizedText,
      description: 'Guidance shown to authors while they work through the template.',
    },
    acl: {
      $ref: '#/definitions/treeAcl',
      description: 'Roles and capabilities granted on every tree instantiated from the template.',
    },
    authoring: {
      $ref: '#/definitions/completeTreePolicy',
      description: 'Baseline tree policy that placements inherit unless they override a field.',
    },
    workflow: {
      $ref: '#/definitions/workflow',
      description: 'Review workflow that sections of the template run; omit it to skip review.',
    },
    sectionTypes: {
      type: 'object',
      minProperties: 1,
      additionalProperties: {$ref: '#/definitions/sectionType'},
      description: 'Section shapes the template offers, keyed by type name.',
    },
    tree: {
      type: 'object',
      properties: {
        root: {
          $ref: '#/definitions/rootPlacement',
          description: 'Placement that every instantiated document starts from.',
        },
      },
      required: ['root'],
      additionalProperties: false,
      description: 'Root-first placement graph describing where each section type appears.',
    },
  },
  required: [
    'schema',
    'kind',
    'id',
    'version',
    'defaultLocale',
    'label',
    'acl',
    'authoring',
    'sectionTypes',
    'tree',
  ],
  additionalProperties: false,
};

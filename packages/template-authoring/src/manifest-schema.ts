// Advisory JSON Schema for the schema-1 tree authoring input, not normalized
// output. The server remains authoritative
// (packages/server/src/templates/validate.ts and tree-manifest.ts). Schema 1 is
// tree-only: blocks and checks belong to section types, and the tree is a
// root-first placement graph. Host content remains a schema-1 tree feature.

const nonEmptyString = {type: 'string', minLength: 1};
const version = {type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+$'};
const localizedText = {$ref: '#/definitions/localizedText'};

const blockProperties = {
  key: nonEmptyString,
  type: {
    enum: ['heading', 'paragraph', 'bulleted-list', 'numbered-list', 'table'],
  },
  level: {type: 'integer', minimum: 1, maximum: 6},
  label: localizedText,
  required: {type: 'boolean'},
  instructions: localizedText,
  initialText: localizedText,
  initialItems: {type: 'array', items: {type: 'string'}},
  table: {$ref: '#/definitions/table'},
  readonly: {type: 'boolean'},
};

const policyProperties = {
  presence: {enum: ['required', 'optional']},
  removal: {enum: ['subtree', 'promote', 'forbid']},
  addChildren: {
    oneOf: [
      {enum: ['any', 'none']},
      {type: 'array', items: {type: 'string'}},
    ],
  },
  minChildren: {type: 'integer', minimum: 0},
  maxChildren: {
    oneOf: [
      {type: 'integer', minimum: 0},
      {type: 'null'},
    ],
  },
  renamable: {type: 'boolean'},
  movable: {$ref: '#/definitions/movable'},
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
};

const treeAclOverride = {
  type: 'object',
  additionalProperties: treeCapabilities,
};

export const manifestSchema: Record<string, unknown> = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  definitions: {
    nonEmptyString,
    localizedText: {
      oneOf: [
        nonEmptyString,
        {
          type: 'object',
          properties: {
            en: {type: 'string'},
            ar: {type: 'string'},
          },
          additionalProperties: false,
          minProperties: 1,
        },
      ],
    },
    table: {
      type: 'object',
      properties: {
        columns: {type: 'array', minItems: 1, items: {type: 'string'}},
        initialRows: {
          type: 'array',
          items: {type: 'array', items: {type: 'string'}},
        },
      },
      required: ['columns'],
      additionalProperties: false,
    },
    block: {
      type: 'object',
      properties: blockProperties,
      required: ['key', 'type', 'label', 'required'],
      additionalProperties: false,
    },
    check: {
      type: 'object',
      properties: {
        id: nonEmptyString,
        kind: {
          enum: [
            'block_present',
            'block_filled',
            'block_min_words',
            'table_min_rows',
            'table_required_cells',
          ],
        },
        block: nonEmptyString,
        min: {type: 'integer'},
        columns: {type: 'array', items: {type: 'string'}},
        message: nonEmptyString,
        severity: {enum: ['blocking', 'advisory']},
      },
      required: ['id', 'kind', 'block', 'message'],
      additionalProperties: false,
    },
    workflow: {
      type: 'object',
      properties: {
        id: {const: 'flowdoc/single-review'},
        version: {const: 1},
      },
      required: ['id', 'version'],
      additionalProperties: false,
    },
    movable: {
      type: 'object',
      properties: {
        reorder: {type: 'boolean'},
        reparent: {type: 'boolean'},
      },
      required: ['reorder', 'reparent'],
      additionalProperties: false,
    },
    completeTreePolicy: {
      type: 'object',
      properties: policyProperties,
      required: policyFields,
      additionalProperties: false,
    },
    partialTreePolicy: {
      type: 'object',
      properties: policyProperties,
      additionalProperties: false,
    },
    placementTreePolicy: {
      type: 'object',
      properties: {
        ...policyProperties,
        initial: {enum: ['included', 'omitted']},
      },
      additionalProperties: false,
    },
    treeCapabilities,
    treeAclOverride,
    treeRole: {
      type: 'object',
      properties: {
        label: localizedText,
        capabilities: {$ref: '#/definitions/treeCapabilities'},
      },
      required: ['label', 'capabilities'],
      additionalProperties: false,
    },
    treeAcl: {
      type: 'object',
      properties: {
        owner: {$ref: '#/definitions/treeRole'},
      },
      required: ['owner'],
      additionalProperties: {$ref: '#/definitions/treeRole'},
    },
    hostRoleExpectations: {
      type: 'object',
      properties: {
        read: {type: 'array', items: {type: 'string'}},
        edit: {type: 'array', items: {type: 'string'}},
      },
      additionalProperties: false,
    },
    content: {
      oneOf: [
        {
          type: 'object',
          properties: {kind: {const: 'document'}},
          required: ['kind'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            kind: {const: 'host'},
            hostType: {type: 'string', minLength: 1},
            hostConfig: {type: 'object'},
            hostRoleExpectations: {$ref: '#/definitions/hostRoleExpectations'},
          },
          required: ['kind', 'hostType', 'hostConfig'],
          additionalProperties: false,
        },
      ],
    },
    sectionType: {
      type: 'object',
      properties: {
        label: localizedText,
        instructions: localizedText,
        content: {$ref: '#/definitions/content'},
        hostTypes: {type: 'array', minItems: 1, items: {type: 'string'}},
        authoring: {$ref: '#/definitions/partialTreePolicy'},
        acl: {$ref: '#/definitions/treeAclOverride'},
        blocks: {type: 'array', items: {$ref: '#/definitions/block'}},
        checks: {type: 'array', items: {$ref: '#/definitions/check'}},
        lockOverrideRoles: {type: 'array', items: {type: 'string'}},
        review: {enum: ['required', 'optional', 'none']},
      },
      required: ['label', 'content'],
      additionalProperties: false,
    },
    placement: {
      type: 'object',
      properties: {
        key: nonEmptyString,
        type: nonEmptyString,
        label: localizedText,
        instructions: localizedText,
        authoring: {$ref: '#/definitions/placementTreePolicy'},
        acl: {$ref: '#/definitions/treeAclOverride'},
        children: {
          type: 'array',
          items: {$ref: '#/definitions/placement'},
        },
      },
      required: ['key', 'type', 'label', 'children'],
      additionalProperties: false,
    },
    rootPlacement: {
      type: 'object',
      properties: {
        key: nonEmptyString,
        type: nonEmptyString,
        label: localizedText,
        instructions: localizedText,
        authoring: {$ref: '#/definitions/completeTreePolicy'},
        acl: {$ref: '#/definitions/treeAclOverride'},
        children: {
          type: 'array',
          items: {$ref: '#/definitions/placement'},
        },
      },
      required: ['key', 'type', 'label', 'authoring', 'children'],
      additionalProperties: false,
    },
  },
  type: 'object',
  properties: {
    schema: {const: 1},
    kind: {const: 'tree'},
    id: nonEmptyString,
    version,
    defaultLocale: {enum: ['en', 'ar']},
    label: localizedText,
    instructions: localizedText,
    acl: {$ref: '#/definitions/treeAcl'},
    authoring: {$ref: '#/definitions/completeTreePolicy'},
    workflow: {$ref: '#/definitions/workflow'},
    sectionTypes: {
      type: 'object',
      minProperties: 1,
      additionalProperties: {$ref: '#/definitions/sectionType'},
    },
    tree: {
      type: 'object',
      properties: {
        root: {$ref: '#/definitions/rootPlacement'},
      },
      required: ['root'],
      additionalProperties: false,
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

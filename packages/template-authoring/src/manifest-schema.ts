// Advisory JSON Schema for the template authoring input, not normalized output.
// The server remains authoritative (packages/server/src/templates/validate.ts and
// tree-manifest.ts). In particular, schemas 1/2 accept an omitted defaultLocale
// (the server defaults it to "en"), schema-2 ACL input accepts "edit" and
// normalizes it to "write", and a schema-2 section capability may be a single
// capability or an array (tree ACL capabilities must be arrays).

const nonEmptyString = {type: 'string', minLength: 1};
const version = {type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+$'};
const localizedText = {$ref: '#/definitions/localizedText'};
const instructions = {$ref: '#/definitions/localizedText'};

const blockProperties = {
  key: nonEmptyString,
  type: {
    enum: ['heading', 'paragraph', 'bulleted-list', 'numbered-list', 'table'],
  },
  level: {type: 'integer', minimum: 1, maximum: 6},
  label: localizedText,
  required: {type: 'boolean'},
  instructions,
  initialText: localizedText,
  initialItems: {type: 'array', items: {type: 'string'}},
  table: {$ref: '#/definitions/table'},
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

// The document ACL parser accepts one capability or a non-empty array; the
// tree parser requires arrays.
const documentCapability = {enum: ['read', 'comment', 'edit', 'write', 'review']};

const documentCapabilities = {
  oneOf: [documentCapability, {type: 'array', items: documentCapability}],
};

const treeCapabilities = {
  type: 'array',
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
    approval: {
      type: 'object',
      properties: {
        mode: {const: 'single'},
        role: {const: 'reviewer'},
      },
      required: ['mode', 'role'],
      additionalProperties: false,
    },
    table: {
      type: 'object',
      properties: {
        columns: {type: 'array', items: {type: 'string'}},
        initialRows: {
          type: 'array',
          items: {type: 'array', items: {type: 'string'}},
        },
      },
      required: ['columns'],
      additionalProperties: false,
    },
    schemaOneBlock: {
      type: 'object',
      properties: blockProperties,
      required: ['key', 'type', 'label', 'required'],
      additionalProperties: false,
    },
    schemaTwoBlock: {
      type: 'object',
      properties: {
        ...blockProperties,
        section: {type: 'string'},
        readonly: {type: 'boolean'},
      },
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
        id: nonEmptyString,
        version: {type: 'integer'},
      },
      required: ['id', 'version'],
      additionalProperties: false,
    },
    section: {
      type: 'object',
      properties: {
        key: nonEmptyString,
        label: localizedText,
        instructions,
        lockOverrideRoles: {type: 'array', items: {type: 'string'}},
      },
      required: ['key', 'label'],
      additionalProperties: false,
    },
    documentCapabilities,
    documentAcl: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        properties: {
          label: localizedText,
          sections: {
            type: 'object',
            additionalProperties: {$ref: '#/definitions/documentCapabilities'},
          },
        },
        required: ['label', 'sections'],
        additionalProperties: false,
      },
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
    partialTreePolicy: {
      type: 'object',
      properties: policyProperties,
      additionalProperties: false,
    },
    completeTreePolicy: {
      type: 'object',
      properties: policyProperties,
      required: policyFields,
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
    templateReference: {
      type: 'object',
      properties: {
        id: nonEmptyString,
        version,
      },
      required: ['id', 'version'],
      additionalProperties: false,
    },
    content: {
      oneOf: [
        {
          type: 'object',
          properties: {
            kind: {const: 'document'},
            template: {$ref: '#/definitions/templateReference'},
          },
          required: ['kind'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            kind: {const: 'host'},
            hostType: {type: 'string'},
            hostConfig: {type: 'object'},
            hostRoleExpectations: {
              type: 'object',
              properties: {
                read: {type: 'array', items: {type: 'string'}},
                edit: {type: 'array', items: {type: 'string'}},
              },
              additionalProperties: false,
            },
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
        instructions,
        content: {$ref: '#/definitions/content'},
        hostTypes: {type: 'array', items: {type: 'string'}},
        authoring: {$ref: '#/definitions/partialTreePolicy'},
        acl: {$ref: '#/definitions/treeAclOverride'},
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
        instructions,
        content: {$ref: '#/definitions/content'},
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
  },
  oneOf: [
    {
      type: 'object',
      properties: {
        schema: {const: 1},
        id: nonEmptyString,
        version,
        defaultLocale: nonEmptyString,
        label: localizedText,
        instructions,
        approval: {$ref: '#/definitions/approval'},
        blocks: {
          type: 'array',
          items: {$ref: '#/definitions/schemaOneBlock'},
        },
        checks: {
          type: 'array',
          items: {$ref: '#/definitions/check'},
        },
      },
      required: ['schema', 'id', 'version', 'label', 'approval', 'blocks', 'checks'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        schema: {const: 2},
        id: nonEmptyString,
        version,
        defaultLocale: nonEmptyString,
        label: localizedText,
        instructions,
        workflow: {$ref: '#/definitions/workflow'},
        sections: {
          type: 'array',
          minItems: 1,
          items: {$ref: '#/definitions/section'},
        },
        acl: {$ref: '#/definitions/documentAcl'},
        blocks: {
          type: 'array',
          items: {$ref: '#/definitions/schemaTwoBlock'},
        },
        checks: {
          type: 'array',
          items: {$ref: '#/definitions/check'},
        },
      },
      required: ['schema', 'id', 'version', 'label', 'workflow', 'sections', 'blocks', 'checks'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        schema: {const: 3},
        kind: {const: 'tree'},
        id: nonEmptyString,
        version,
        defaultLocale: {enum: ['en', 'ar']},
        label: localizedText,
        instructions,
        acl: {
          type: 'object',
          additionalProperties: {$ref: '#/definitions/treeRole'},
        },
        authoring: {$ref: '#/definitions/completeTreePolicy'},
        sectionTypes: {
          type: 'object',
          minProperties: 1,
          additionalProperties: {$ref: '#/definitions/sectionType'},
        },
        legacyMigration: {
          type: 'object',
          properties: {
            rootPlacement: nonEmptyString,
            sectionType: nonEmptyString,
          },
          required: ['rootPlacement', 'sectionType'],
          additionalProperties: false,
        },
        tree: {
          type: 'object',
          properties: {
            root: {$ref: '#/definitions/placement'},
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
    },
  ],
};

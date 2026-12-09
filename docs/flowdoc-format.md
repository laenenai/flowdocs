# FlowDoc document archive: PDF annotations

The archive profile writes `annotations.json` for every export, including when
there are no live annotations. The content profile does not write this entry or
any PDF-comment annotation references. The entry is versioned independently of
the outer FlowDoc format:

```json
{
  "version": 1,
  "annotations": [
    {
      "id": "3e3a1f42-42d4-4f42-bdbf-bd9a3d976a32",
      "assetId": "cf2716f5-c112-4c2f-8641-dc858b6456f0",
      "page": 0,
      "kind": "highlight",
      "geometry": {"quads": [{"x": 10, "y": 20, "w": 80, "h": 12}]},
      "quote": "selected text",
      "style": {"color": "#ffff00"},
      "authorId": "user_123",
      "createdAt": "2026-12-09T12:00:00.000Z",
      "updatedAt": "2026-12-09T12:00:00.000Z"
    }
  ]
}
```

`page` is zero-based and geometry is expressed in PDF points. Supported kinds
are `highlight`, `underline`, `strikeout`, `pin`, `rect`, and `ink`. Export omits
soft-deleted rows and caps the annotation entry and count within the existing
comment budgets. If annotations must be omitted to meet those budgets, export
records `annotations truncated to fit export limits`; any comment anchor whose
annotation was omitted degrades to a text anchor instead of producing an invalid
archive.

## Manifest

The manifest's `annotations` section is `{included, file, count}`. New archive
exports set it to `{included: true, file: "annotations.json", count: N}`; content
exports set it to `{included: false, file: null, count: 0}`. `count` must equal
the actual number of entries in `annotations.json`.

`features.pdfAnnotations` is true exactly when the annotation count is non-zero,
and is then included in `requiredFeatures`. PDF assets also set and require the
`pdfs` feature; the `images` feature describes non-PDF assets. Readers accept
legacy v1 manifests with no annotation declaration (or an explicitly empty one)
as archives without annotations.

## Validation and import remapping

`annotations.json` uses exact object key sets at every schema level, recursively
rejects prototype-related keys, bounds quotes and geometry, rejects duplicate
ids, and validates timestamps and author ids. Every annotation must reference a
PDF asset declared by the same archive, and its page must be within the parsed
PDF's page count. A PDF comment anchor must reference an annotation in the same
file and must match that annotation's source asset and page.

Import allocates fresh ids in this order:

1. document id;
2. asset ids, recording the source-to-destination asset map;
3. annotation ids, then annotation row remapping through the asset map;
4. comment thread ids, preserving the existing document-mark remap behavior;
5. comment reply ids, regenerated exactly as for other comment imports.

PDF comment anchors are rewritten through both the asset map and annotation map
while retaining their page. Annotations validate before comments, and database
inserts occur in the same order: assets, annotations, comments, then history.
Because ids are regenerated rather than preserved, importing the same source
archive into another document cannot collide with a global `pdf_annotations.id`
primary key. Every validation failure occurs before document content is staged;
later persistence failures use the existing import cleanup path.

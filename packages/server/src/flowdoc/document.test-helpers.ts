import type {SerializedEditorState} from 'lexical';

export type TestDocumentNode = Record<string, unknown> & {
  type: string;
  children?: TestDocumentNode[];
};

export type MakeDocumentOptions = {
  blockId?: string;
  duplicateBlockId?: string;
  markIds?: string[];
  state?: Record<string, unknown>;
  text?: string;
  style?: string;
  textStyle?: string;
  assetId?: string;
  node?: TestDocumentNode;
  link?: string;
};

export function makeText(text = 'Hello', markIds?: string[]): TestDocumentNode {
  return {
    type: 'text',
    version: 1,
    detail: 0,
    format: 0,
    mode: 'normal',
    style: '',
    text,
    ...(markIds === undefined ? {} : {$: {markIds}}),
  };
}

export function makeParagraph(
  children: TestDocumentNode[] = [makeText()],
  state?: Record<string, unknown>,
): TestDocumentNode {
  return {
    type: 'paragraph',
    version: 1,
    children,
    direction: null,
    format: '',
    indent: 0,
    textFormat: 0,
    textStyle: '',
    ...(state === undefined || Object.keys(state).length === 0 ? {} : {$: state}),
  };
}

export function makeDocument(
  options: MakeDocumentOptions = {},
): SerializedEditorState {
  const children = [makeText(options.text ?? 'Hello', options.markIds)];
  if (options.assetId !== undefined) {
    children.push({
      type: 'lce-image',
      version: 1,
      assetId: options.assetId,
      alt: 'Example image',
      width: 800,
      height: 600,
    });
  }
  if (options.node !== undefined) {
    children.push(options.node);
  }
  if (options.link !== undefined) {
    children.push({
      type: 'link',
      version: 1,
      children: [makeText('link')],
      direction: null,
      format: '',
      indent: 0,
      rel: 'noopener noreferrer',
      target: null,
      title: null,
      url: options.link,
    });
  }
  if (options.style !== undefined) {
    (children[0] as TestDocumentNode).style = options.style;
  }

  const paragraph = makeParagraph(children, {
    ...(options.blockId === undefined ? {} : {blockId: options.blockId}),
    ...options.state,
  });
  if (options.textStyle !== undefined) {
    paragraph.textStyle = options.textStyle;
  }
  const rootChildren = [paragraph];
  if (options.duplicateBlockId !== undefined) {
    rootChildren.push(
      makeParagraph([makeText('duplicate')], {blockId: options.duplicateBlockId}),
    );
  }

  return {
    root: {
      type: 'root',
      version: 1,
      children: rootChildren,
      direction: null,
      format: '',
      indent: 0,
    },
  } as unknown as SerializedEditorState;
}

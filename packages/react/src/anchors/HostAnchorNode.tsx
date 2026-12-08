import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {useLexicalEditable} from '@lexical/react/useLexicalEditable';
import {useLexicalNodeSelection} from '@lexical/react/useLexicalNodeSelection';
import {
  $createParagraphNode,
  $getDocument,
  $getNodeByKey,
  $getRoot,
  $isRootNode,
  DecoratorNode,
  type EditorConfig,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type SerializedPartial,
  type Spread,
} from 'lexical';
import {
  Component,
  useCallback,
  useEffect,
  useState,
  type JSX,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import {useHostAnchorContext} from './HostAnchorContext';
import {
  fixedHostRoute,
  validateHostAnchorPayload,
  type HostAnchorConfig,
  type HostAnchorPayload,
  type HostAnchorResolution,
} from './types';

export const HOST_ANCHOR_TYPE = 'host-anchor';
export const HOST_ANCHOR_NODE_VERSION = 1;

/** The JSON stored in a collaborative document for a host anchor. */
export type SerializedHostAnchorNode = Spread<
  {
    anchorType: string;
    ref: string;
    label: string;
    display: 'inline' | 'block';
  },
  SerializedLexicalNode
>;

function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function readDisplay(value: unknown): 'inline' | 'block' {
  return value === 'block' ? 'block' : 'inline';
}

type HostAnchorErrorBoundaryProps = {
  children: ReactNode;
  fallback: ReactNode;
};

type HostAnchorErrorBoundaryState = {
  failed: boolean;
};

/**
 * Keeps a broken host renderer from taking down the editor. The fallback is
 * always the plain stored label, never host markup.
 */
class HostAnchorErrorBoundary extends Component<
  HostAnchorErrorBoundaryProps,
  HostAnchorErrorBoundaryState
> {
  state: HostAnchorErrorBoundaryState = {failed: false};

  static getDerivedStateFromError(): HostAnchorErrorBoundaryState {
    return {failed: true};
  }

  componentDidCatch(): void {
    // The host owns its error reporting. The editor only guarantees a safe
    // label fallback.
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function HostAnchorLabel({
  title,
  label,
  className,
}: {
  title?: string;
  label: string;
  className: string;
}): JSX.Element {
  return (
    <span className={className} title={title}>
      {label}
    </span>
  );
}

function safeLabel(label: unknown): string {
  // Stored labels are never an authorization fallback. Valid author text is
  // available only inside the trusted host payload, not in failure chrome.
  return typeof label === 'string' && label.length > 0 ? 'Linked section' : 'Linked section';
}

function $rootChild(node: LexicalNode): LexicalNode | null {
  let current: LexicalNode = node;
  while (true) {
    const parent = current.getParent();
    if (parent === null) {
      return null;
    }
    if ($isRootNode(parent)) {
      return current;
    }
    current = parent;
  }
}

/**
 * Display is fixed at insertion. Changing it replaces the node with the same
 * payload at the level the new display requires: blocks must live under the
 * root, while inline anchors need a paragraph/text position.
 */
function $replaceForDisplayChange(
  node: HostAnchorNode,
  replacement: HostAnchorNode,
): void {
  const root = $getRoot();
  if (replacement.getDisplay() === 'block') {
    if (node.getParent() === root) {
      node.replace(replacement);
      return;
    }
    const rootChild = $rootChild(node);
    if (rootChild !== null) {
      rootChild.insertAfter(replacement);
      node.remove();
      return;
    }
    root.append(replacement);
    node.remove();
    return;
  }

  // Inline anchors are valid only inside inline content.
  if (node.getParent() === root) {
    const paragraph = $createParagraphNode();
    paragraph.append(replacement);
    node.replace(paragraph);
    return;
  }
  node.replace(replacement);
}

/**
 * Applies a host update in the current update. Same-display updates mutate the
 * node; a display change replaces it at the correct tree level. The whole
 * operation stays in one update/undo step.
 */
export function $updateHostAnchorNode(
  node: HostAnchorNode,
  next: HostAnchorPayload,
  config: HostAnchorConfig | null,
): void {
  const validation = validateHostAnchorPayload(next, config ?? {});
  if (!validation.ok) {
    return;
  }
  if (validation.anchor.display !== node.getDisplay()) {
    $replaceForDisplayChange(node, $createHostAnchorNode(validation.anchor));
    return;
  }
  node.setAnchorType(validation.anchor.anchorType);
  node.setRef(validation.anchor.ref);
  node.setLabel(validation.anchor.label);
}

function $removeHostAnchor(nodeKey: NodeKey): void {
  const node = $getNodeByKey(nodeKey);
  if (!$isHostAnchorNode(node)) {
    return;
  }
  node.remove();
  const root = $getRoot();
  if (root.getChildrenSize() === 0) {
    root.append($createParagraphNode());
  }
}

function HostAnchorDecorator({
  nodeKey,
  payload,
}: {
  nodeKey: NodeKey;
  payload: HostAnchorPayload;
}): JSX.Element {
  const [editor] = useLexicalComposerContext();
  const {
    config,readOnly: hostReadOnly,authorizationGeneration,authorizationEpoch,
  } = useHostAnchorContext();
  const editable = useLexicalEditable();
  const [isSelected, setSelected] = useLexicalNodeSelection(nodeKey);
  const Renderer = config?.render ?? null;
  // Imported/Yjs nodes are untrusted. Validation happens before the host
  // renderer sees the payload, not only in the create/update flow.
  const validation = validateHostAnchorPayload(payload, config ?? {});
  const anchor = validation.ok ? validation.anchor : null;
  const label = safeLabel(payload.label);
  const [resolved,setResolved] = useState<{key: string; value: HostAnchorResolution | null}>({key: '',value: null});
  const resolve = config?.resolve;
  const allowedRouteIds = config?.allowedRouteIds;
  const allowedOrigins = config?.allowedOrigins;
  const development = config?.development;
  const ref = anchor?.ref;
  const epoch = `${authorizationEpoch}\u0000${ref ?? ''}`;

  useEffect(() => {
    if (resolve === undefined || ref === undefined) {
      setResolved({key: epoch,value: null});
      return undefined;
    }
    const controller = new AbortController();
    void resolve({ref,generation: authorizationGeneration,signal: controller.signal}).then((resolution) => {
      const allowed = resolution !== null && /^[a-z][a-z0-9-]{0,63}$/.test(resolution.routeId) &&
        (allowedRouteIds ?? ['section']).includes(resolution.routeId);
      const url = allowed && resolution !== null
        ? fixedHostRoute(resolution.routeId,allowedOrigins ?? [],development === true)
        : null;
      const admitted = allowed && (allowedOrigins === undefined || allowedOrigins.length === 0 || url !== null);
      if (!controller.signal.aborted) setResolved({key: epoch,value: admitted && resolution !== null ? {...resolution,url} : null});
    }).catch(() => {
      if (!controller.signal.aborted) setResolved({key: epoch,value: null});
    });
    return () => {
      controller.abort();
      // Drop route/target references and result closures at every epoch change.
      setResolved({key: '',value: null});
    };
  }, [allowedOrigins,allowedRouteIds,authorizationGeneration,development,epoch,ref,resolve]);
  const resolution = resolved.key === epoch ? resolved.value : null;
  const awaitingResolution = anchor !== null && resolve !== undefined && resolved.key !== epoch;

  const update = useCallback(
    (next: HostAnchorPayload) => {
      editor.update(
        () => {
          const node = $getNodeByKey(nodeKey);
          if ($isHostAnchorNode(node)) {
            $updateHostAnchorNode(node, next, config);
          }
        },
        {discrete: true},
      );
    },
    [config, editor, nodeKey],
  );

  const remove = useCallback(() => {
    editor.update(() => $removeHostAnchor(nodeKey), {discrete: true});
  }, [editor, nodeKey]);

  const selectNode = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setSelected(true);
  };

  const fallback = (
    <HostAnchorLabel
      className="lce-host-anchor-fallback"
      label="Unavailable link"
      title={payload.anchorType}
    />
  );

  const canRender = Renderer !== null && anchor !== null && !awaitingResolution &&
    (resolve === undefined || resolution !== null);

  return (
    <span
      className={`lce-host-anchor-content lce-host-anchor-content--${
        payload.display
      }${isSelected ? ' lce-host-anchor-content--selected' : ''}`}
      contentEditable={false}
      onClick={selectNode}
    >
      {canRender && Renderer !== null && anchor !== null ? (
        <HostAnchorErrorBoundary
          fallback={fallback}
          key={`${nodeKey}:${authorizationEpoch}:${anchor.anchorType}:${anchor.ref}:${anchor.display}`}
        >
          <Renderer
            anchor={anchor}
            authorizationGeneration={authorizationGeneration}
            resolution={resolution}
            readOnly={hostReadOnly || !editable}
            remove={remove}
            update={update}
          />
        </HostAnchorErrorBoundary>
      ) : (
        <HostAnchorLabel
          className={
            anchor === null
              ? 'lce-host-anchor-fallback'
              : 'lce-host-anchor-label'
          }
          label={anchor === null ? 'Unavailable link' : awaitingResolution ? 'Linked section' : resolve !== undefined && resolution === null ? 'Unavailable link' : label}
          title={payload.anchorType}
        />
      )}
    </span>
  );
}

/**
 * A decorator that stores only an opaque host ref plus display metadata. The
 * host supplies creation and rendering; the editor never fetches the ref and
 * never injects host markup into the document.
 */
export class HostAnchorNode extends DecoratorNode<JSX.Element> {
  __anchorType: string;
  __ref: string;
  __label: string;
  __display: 'inline' | 'block';

  $config() {
    return this.config(HOST_ANCHOR_TYPE, {extends: DecoratorNode});
  }

  constructor(
    anchorType = '',
    ref = '',
    label = '',
    display: 'inline' | 'block' = 'inline',
    key?: NodeKey,
  ) {
    super(key);
    this.__anchorType = anchorType;
    this.__ref = ref;
    this.__label = label;
    this.__display = display;
  }

  static getType(): string {
    return HOST_ANCHOR_TYPE;
  }

  static clone(node: HostAnchorNode): HostAnchorNode {
    return new HostAnchorNode(
      node.__anchorType,
      node.__ref,
      node.__label,
      node.__display,
      node.__key,
    );
  }

  static importJSON(
    serializedNode: SerializedPartial<SerializedHostAnchorNode>,
  ): HostAnchorNode {
    return new HostAnchorNode(
      readString(serializedNode.anchorType),
      readString(serializedNode.ref),
      readString(serializedNode.label),
      readDisplay(serializedNode.display),
    );
  }

  exportJSON(compact?: false): SerializedHostAnchorNode;
  exportJSON(compact: boolean): SerializedPartial<SerializedHostAnchorNode>;
  exportJSON(_compact = false): SerializedPartial<SerializedHostAnchorNode> {
    return {
      type: HOST_ANCHOR_TYPE,
      version: HOST_ANCHOR_NODE_VERSION,
      anchorType: this.__anchorType,
      ref: this.__ref,
      label: this.__label,
      display: this.__display,
    };
  }

  createDOM(_config: EditorConfig): HTMLElement {
    const element = $getDocument().createElement(
      this.__display === 'inline' ? 'span' : 'div',
    );
    element.className = `lce-host-anchor lce-host-anchor--${this.__display}`;
    element.contentEditable = 'false';
    element.setAttribute('data-host-anchor-type', this.__anchorType);
    element.setAttribute('data-host-anchor-display', this.__display);
    return element;
  }

  updateDOM(): false {
    return false;
  }

  decorate(): JSX.Element {
    return (
      <HostAnchorDecorator
        nodeKey={this.getKey()}
        payload={this.getPayload()}
      />
    );
  }

  isInline(): boolean {
    return this.getLatest().__display === 'inline';
  }

  getTextContent(): string {
    return this.__label;
  }

  getPayload(): HostAnchorPayload {
    const latest = this.getLatest();
    return {
      anchorType: latest.__anchorType,
      ref: latest.__ref,
      label: latest.__label,
      display: latest.__display,
    };
  }

  getAnchorType(): string {
    return this.getLatest().__anchorType;
  }

  setAnchorType(anchorType: string): this {
    const self = this.getWritable();
    self.__anchorType = anchorType;
    return self;
  }

  getRef(): string {
    return this.getLatest().__ref;
  }

  setRef(ref: string): this {
    const self = this.getWritable();
    self.__ref = ref;
    return self;
  }

  getLabel(): string {
    return this.getLatest().__label;
  }

  setLabel(label: string): this {
    const self = this.getWritable();
    self.__label = label;
    return self;
  }

  getDisplay(): 'inline' | 'block' {
    return this.getLatest().__display;
  }
}

export function $createHostAnchorNode(
  payload: HostAnchorPayload,
): HostAnchorNode {
  return new HostAnchorNode(
    payload.anchorType,
    payload.ref,
    payload.label,
    payload.display,
  );
}

export function $isHostAnchorNode(
  node: LexicalNode | null | undefined,
): node is HostAnchorNode {
  return node instanceof HostAnchorNode;
}

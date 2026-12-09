import {buildEditorFromExtensions} from '@lexical/extension';
import {
  $getDocument,
  DecoratorNode,
  defineExtension,
  type EditorConfig,
} from 'lexical';
import {describe, expect, it} from 'vitest';

import {createHeadlessEditor} from '../editor.js';
import {CanonicalUnsupportedNodeError} from './errors.js';
import {assertCanonicalRegistryComplete} from './registry.js';

class ThrowawayWidgetNode extends DecoratorNode<null> {
  $config() {
    return this.config('throwaway-widget', {extends: DecoratorNode});
  }

  static clone(node: ThrowawayWidgetNode): ThrowawayWidgetNode {
    return new ThrowawayWidgetNode(node.__key);
  }

  createDOM(_config: EditorConfig): HTMLElement {
    return $getDocument().createElement('div');
  }

  updateDOM(): false {
    return false;
  }

  decorate(): null {
    return null;
  }

  isInline(): boolean {
    return false;
  }
}

function createThrowawayEditor() {
  return buildEditorFromExtensions(
    defineExtension({
      name: 'test/throwaway-node',
      nodes: () => [ThrowawayWidgetNode],
    }),
  );
}

describe('canonical registry', () => {
  it('has a handler or an explicit ignore for every node the headless editor registers', () => {
    expect(() =>
      assertCanonicalRegistryComplete(createHeadlessEditor()),
    ).not.toThrow();
  });

  it('fails for a registered node type with no handler or explicit ignore', () => {
    let error: unknown;
    try {
      assertCanonicalRegistryComplete(createThrowawayEditor());
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(CanonicalUnsupportedNodeError);
    expect(error).toMatchObject({
      nodeType: 'throwaway-widget',
      message: expect.stringContaining('registered without a canonical handler'),
    });
  });
});

import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {useEffect} from 'react';

export type EditablePluginProps = {
  /** When true, the Lexical editor itself rejects all local edits. */
  readOnly: boolean;
};

/**
 * Enforces the host's `readOnly` prop on the Lexical editor itself.
 *
 * Hiding the toolbar and floating chrome is not enough: the contenteditable
 * stays writable, so a viewer can still type into the document (and Yjs then
 * ships those edits to every collaborator). Calling `editor.setEditable`
 * makes Lexical set `contenteditable="false"`, which blocks local input
 * while remote updates and undo history keep flowing. The effect re-runs
 * whenever `readOnly` changes, so a role switch re-arms the same editor.
 */
export function EditablePlugin({readOnly}: EditablePluginProps): null {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    editor.setEditable(!readOnly);
  }, [editor, readOnly]);

  return null;
}

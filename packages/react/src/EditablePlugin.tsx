import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {useEffect} from 'react';

export type EditablePluginProps = {
  /** When true, the Lexical editor itself rejects all local edits. */
  readOnly?: boolean;
};

/** Applies host authorization to input, not just to toolbar visibility. */
export function EditablePlugin({readOnly = false}: EditablePluginProps): null {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    editor.setEditable(!readOnly);
  }, [editor, readOnly]);

  return null;
}

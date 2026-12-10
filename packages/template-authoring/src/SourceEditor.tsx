import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  startCompletion,
} from '@codemirror/autocomplete';
import {defaultKeymap, history, historyKeymap} from '@codemirror/commands';
import {json} from '@codemirror/lang-json';
import {yaml, yamlLanguage} from '@codemirror/lang-yaml';
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from '@codemirror/language';
import {lintGutter, lintKeymap, linter} from '@codemirror/lint';
import {highlightSelectionMatches, search, searchKeymap} from '@codemirror/search';
import {Compartment, EditorState, Transaction, type Extension} from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  hoverTooltip,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import {handleRefresh, jsonSchema, stateExtensions} from '@valtown/codemirror-json-schema';
import {yamlSchemaHover, yamlSchemaLinter} from '@valtown/codemirror-json-schema/yaml';
import type {JSONSchema7} from 'json-schema';
import {useEffect, useRef, type JSX} from 'react';

import {externalValueChange} from './editor-utils.js';
import type {TemplateSourceFormat} from './types.js';
import {yamlManifestCompletion} from './yaml-completion.js';

export type SourceEditorProps = {
  value: string;
  format: TemplateSourceFormat;
  onChange: (value: string) => void;
  schema: Record<string, unknown>;
  assistEnabled: boolean;
  labelId: string;
  hintId: string;
};

function languageExtensions(
  format: TemplateSourceFormat,
  schema: Record<string, unknown>,
  assistEnabled: boolean,
): Extension {
  if (!assistEnabled) return format === 'yaml' ? yaml() : json();
  if (format !== 'yaml') return jsonSchema(schema as unknown as JSONSchema7);
  // The bundled yamlSchema() registers the library's own root-only YAML
  // completion, which would duplicate the nested source below, so the
  // linter, hover, and schema state are composed by hand instead.
  return [
    yaml(),
    linter(yamlSchemaLinter(), {needsRefresh: handleRefresh}),
    yamlLanguage.data.of({autocomplete: yamlManifestCompletion(schema)}),
    hoverTooltip(yamlSchemaHover()),
    stateExtensions(schema as unknown as JSONSchema7),
  ];
}

const editorTheme = EditorView.theme({
  '&': {
    backgroundColor: '#fff',
    color: '#0f172a',
    fontSize: '0.85rem',
  },
  '.cm-content': {
    fontFamily: "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace",
    lineHeight: '1.55',
  },
  '.cm-gutters': {
    backgroundColor: '#f8fafc',
    color: '#64748b',
    border: 'none',
  },
  '.cm-activeLine': {
    backgroundColor: '#f1f5f9',
  },
  '.cm-activeLineGutter': {
    backgroundColor: '#e2e8f0',
  },
  '.cm-selectionBackground, &.cm-focused .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: '#bfdbfe',
  },
  '.cm-lintRange-error': {
    backgroundImage: 'none',
    textDecoration: 'underline wavy #dc2626',
  },
  '.cm-lintRange-warning': {
    backgroundImage: 'none',
    textDecoration: 'underline wavy #d97706',
  },
  '.cm-lintRange-info': {
    backgroundImage: 'none',
    textDecoration: 'underline wavy #1d4ed8',
  },
});

export function SourceEditor({
  value,
  format,
  onChange,
  schema,
  assistEnabled,
  labelId,
  hintId,
}: SourceEditorProps): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const language = useRef(new Compartment()).current;
  const onChangeRef = useRef(onChange);
  const applyingExternal = useRef(false);
  onChangeRef.current = onChange;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          lintGutter(),
          highlightActiveLineGutter(),
          highlightSpecialChars(),
          history(),
          foldGutter(),
          drawSelection(),
          dropCursor(),
          indentOnInput(),
          syntaxHighlighting(defaultHighlightStyle, {fallback: true}),
          bracketMatching(),
          closeBrackets(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          autocompletion(),
          search({top: true}),
          EditorState.tabSize.of(2),
          indentUnit.of('  '),
          EditorView.lineWrapping,
          keymap.of([
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...completionKeymap,
            // The pinned autocomplete distribution binds Ctrl-Space only.
            {mac: 'Cmd-Space', run: startCompletion},
            ...lintKeymap,
          ]),
          language.of(languageExtensions(format, schema, assistEnabled)),
          EditorView.contentAttributes.of({
            role: 'textbox',
            'aria-labelledby': labelId,
            'aria-describedby': hintId,
            'aria-multiline': 'true',
            spellcheck: 'false',
            autocapitalize: 'off',
          }),
          editorTheme,
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return;
            if (applyingExternal.current) {
              applyingExternal.current = false;
              return;
            }
            onChangeRef.current(update.state.doc.toString());
          }),
        ],
      }),
    });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: language.reconfigure(languageExtensions(format, schema, assistEnabled)),
    });
  }, [format, schema, assistEnabled, language]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const change = externalValueChange(view.state.doc.toString(), value);
    if (!change) return;
    applyingExternal.current = true;
    view.dispatch({...change, annotations: Transaction.addToHistory.of(false)});
  }, [value]);

  return <div className="fta-editor" ref={hostRef} />;
}

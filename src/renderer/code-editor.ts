// CodeMirror wrapped to the bits the file editor needs.
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  bracketMatching,
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
  type StreamParser,
} from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { EditorState, type Extension } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { sql } from '@codemirror/lang-sql';
import { xml } from '@codemirror/lang-xml';
import { yaml } from '@codemirror/lang-yaml';
import { diff } from '@codemirror/legacy-modes/mode/diff';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { languageFor, type LanguageKey } from '../shared/languages';

const legacy = (p: StreamParser<unknown>): Extension => StreamLanguage.define(p);

const LANGUAGES: Record<LanguageKey, () => Extension> = {
  shell: () => legacy(shell),
  nginx: () => legacy(nginx),
  yaml: () => yaml(),
  json: () => json(),
  javascript: () => javascript(),
  typescript: () => javascript({ typescript: true }),
  python: () => python(),
  xml: () => xml(),
  html: () => html(),
  css: () => css(),
  markdown: () => markdown(),
  sql: () => sql(),
  properties: () => legacy(properties),
  toml: () => legacy(toml),
  dockerfile: () => legacy(dockerFile),
  lua: () => legacy(lua),
  diff: () => legacy(diff),
};

const theme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--bg)',
    color: 'var(--text)',
    fontSize: 'var(--mono-size)',
  },
  '.cm-scroller': { fontFamily: 'var(--mono-font)', lineHeight: '1.5' },
  '.cm-content': { caretColor: 'var(--text)' },
  '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--muted)', border: 'none' },
  '.cm-activeLine, .cm-activeLineGutter': {
    backgroundColor: 'color-mix(in srgb, var(--text) 5%, var(--bg))',
  },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--selection) !important',
  },
  '.cm-panels': { backgroundColor: 'var(--panel)', color: 'var(--text)' },
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 20%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--accent) 55%, transparent)',
  },
});

const colors = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier], color: 'var(--magenta)' },
  { tag: [t.string, t.special(t.string), t.regexp], color: 'var(--green)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--yellow)' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--comment)', fontStyle: 'italic' },
  { tag: [t.propertyName, t.attributeName, t.definition(t.variableName)], color: 'var(--blue)' },
  { tag: [t.variableName, t.special(t.variableName)], color: 'var(--warn)' },
  { tag: [t.typeName, t.className, t.tagName], color: 'var(--cyan)' },
  { tag: [t.heading, t.strong], color: 'var(--blue)', fontWeight: 'bold' },
  { tag: t.inserted, color: 'var(--green)' },
  { tag: t.deleted, color: 'var(--bad)' },
  { tag: t.meta, color: 'var(--muted)' },
]);

export interface CodeEditor {
  view: EditorView;
  value(): string;
  focus(): void;
}

export function createCodeEditor(
  parent: HTMLElement,
  path: string,
  doc: string,
  on: { save: () => void; change: () => void },
): CodeEditor {
  const key = languageFor(path);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        drawSelection(),
        bracketMatching(),
        history(),
        search({ top: true }),
        highlightSelectionMatches(),
        keymap.of([
          { key: 'Mod-s', preventDefault: true, run: () => (on.save(), true) },
          ...searchKeymap,
          ...historyKeymap,
          ...defaultKeymap,
          indentWithTab,
        ]),
        theme,
        syntaxHighlighting(colors),
        key ? LANGUAGES[key]() : [],
        EditorView.updateListener.of((u) => u.docChanged && on.change()),
      ],
    }),
  });
  return { view, value: () => view.state.doc.toString(), focus: () => view.focus() };
}

import { Children, isValidElement, useCallback, useMemo, useRef } from 'react';
import type { ChangeEvent, ClipboardEvent, KeyboardEvent, MouseEvent, ReactNode, RefObject } from 'react';
import CodeMirror, { ExternalChange } from '@uiw/react-codemirror';
import { markdown, markdownLanguage, insertNewlineContinueMarkup } from '@codemirror/lang-markdown';
import { HighlightStyle, LanguageDescription, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { Prec, StateField } from '@codemirror/state';
import type { EditorState } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { tags } from '@lezer/highlight';

const composerLanguage = markdown({ base: markdownLanguage, codeLanguages: languages });

type Props = {
  input: string;
  renderInputWithMentions: (text: string) => ReactNode;
  textareaRef: RefObject<HTMLTextAreaElement>;
  onInputChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  onTextareaClick: (event: MouseEvent<HTMLTextAreaElement>) => void;
  onTextareaKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onTextareaPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onInputFocusChange?: (focused: boolean) => void;
  placeholder: string;
  menuOpen: boolean;
};

class ListBullet extends WidgetType {
  toDOM() {
    const bullet = document.createElement('span');
    bullet.textContent = '•';
    bullet.setAttribute('aria-hidden', 'true');
    return bullet;
  }
}

class CodeLanguageLabel extends WidgetType {
  constructor(readonly label: string) { super(); }
  eq(other: CodeLanguageLabel) { return this.label === other.label; }
  toDOM() {
    const label = document.createElement('span');
    label.textContent = this.label;
    return label;
  }
  ignoreEvent() { return false; }
}

const hiddenMarker = Decoration.replace({});
const listBullet = Decoration.replace({ widget: new ListBullet() });
const inlineCode = Decoration.mark({ tagName: 'code', class: 'cm-composer-inline-code' });
// Leave Markdown source visible on any line the selection touches.
function formatMarkdown(state: EditorState) {
  const ranges: ReturnType<typeof hiddenMarker.range>[] = [];
  const editing = (from: number, to: number) => state.selection.ranges.some((range) =>
    range.from <= state.doc.lineAt(to).to && range.to >= state.doc.lineAt(from).from);
  syntaxTree(state).iterate({ enter(node) {
    if (node.name === 'FencedCode') {
      const first = state.doc.lineAt(node.from);
      const last = state.doc.lineAt(node.to);
      const info = node.node.getChild('CodeInfo');
      const language = info && state.doc.sliceString(info.from, info.to).split(/\s+/)[0];
      const label = language ? LanguageDescription.matchLanguageName(languages, language, false)?.name ?? language : 'Code';
      const close = node.node.getChildren('CodeMark')[1];
      for (let number = first.number; number <= last.number; number += 1) {
        const line = state.doc.line(number);
        const classes = ['cm-composer-code'];
        if (number === first.number) classes.push('cm-composer-code-header');
        if (number === last.number) classes.push('cm-composer-code-end');
        if (close && number === last.number && !editing(close.from, close.to)) classes.push('cm-composer-code-footer');
        ranges.push(Decoration.line({ class: classes.join(' ') }).range(line.from));
      }
      if (!editing(first.from, first.to)) {
        ranges.push(Decoration.replace({ widget: new CodeLanguageLabel(label) }).range(node.from, first.to));
      }
      if (close && !editing(close.from, close.to)) ranges.push(hiddenMarker.range(close.from, last.to));
      return false;
    }
    if (node.name === 'InlineCode') {
      const [open, close] = node.node.getChildren('CodeMark');
      if (open && close && open.to < close.from) ranges.push(inlineCode.range(open.to, close.from));
    }
    if (node.name !== 'ListMark' && editing(node.from, node.to)) return;
    if (node.name === 'HeaderMark') {
      const rest = state.doc.sliceString(node.to, state.doc.lineAt(node.to).to);
      const spaces = rest.match(/^[ \t]*/)?.[0].length ?? 0;
      ranges.push(hiddenMarker.range(node.from, node.to + spaces));
    } else if (node.name === 'EmphasisMark' || node.name === 'CodeMark' || node.name === 'StrikethroughMark') {
      ranges.push(hiddenMarker.range(node.from, node.to));
    } else if (node.name === 'ListMark' && /^[-+*]$/.test(state.doc.sliceString(node.from, node.to))) {
      ranges.push(listBullet.range(node.from, node.to));
    }
  } });
  return Decoration.set(ranges, true);
}

const markdownFormatting = StateField.define({
  create: formatMarkdown,
  update(ranges, transaction) {
    return transaction.docChanged || transaction.selection || syntaxTree(transaction.startState) !== syntaxTree(transaction.state)
      ? formatMarkdown(transaction.state) : ranges;
  },
  provide: (field) => EditorView.decorations.from(field),
});

function markdownNodeAt(state: EditorState, position: number, names: string[]) {
  const line = state.doc.lineAt(position);
  const bias = position === line.from && line.length ? 1 : -1;
  for (let node: SyntaxNode | null = syntaxTree(state).resolve(position, bias); node; node = node.parent) {
    if (names.includes(node.name)) return node;
  }
  return null;
}

function exitCodeBlock(view: EditorView) {
  const { state } = view;
  const { head, empty } = state.selection.main;
  if (!empty || head !== state.doc.lineAt(head).to) return false;
  const block = markdownNodeAt(state, head, ['FencedCode']);
  if (!block) return false;
  const [open, close] = block.getChildren('CodeMark');
  const last = state.doc.lineAt(block.to);
  const current = state.doc.lineAt(head);
  if (current.number < last.number - (close ? 1 : 0)) return false;

  if (close && last.number < state.doc.lines) {
    view.dispatch({ selection: { anchor: state.doc.line(last.number + 1).from }, scrollIntoView: true });
  } else {
    const prefix = state.doc.sliceString(state.doc.lineAt(open.from).from, open.from);
    const fence = state.doc.sliceString(open.from, open.to);
    // Keep blockquote markers and align a fence nested in a list item.
    const closingLine = prefix.replace(/[^>\t ]/g, ' ') + fence;
    const insert = close ? '\n' : `\n${closingLine}\n`;
    view.dispatch({ changes: { from: last.to, insert }, selection: { anchor: last.to + insert.length },
      scrollIntoView: true, userEvent: 'input' });
  }
  return true;
}

function wrapSelection(view: EditorView, marker: string) {
  const { state } = view;
  const { from, to, anchor, head } = state.selection.main;
  const text = state.sliceDoc(from, to);
  if (marker === '`') {
    const ticks = Math.max(0, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length));
    marker = '`'.repeat(ticks + 1);
    if (/^[ `]|[ `]$/.test(text) && /[^ ]/.test(text)) marker += ' ';
  }
  const closing = marker.trimEnd() === marker ? marker : ` ${marker.trimEnd()}`;
  view.dispatch({ changes: { from, to, insert: marker + text + closing },
    selection: { anchor: anchor + marker.length, head: head + marker.length }, scrollIntoView: true, userEvent: 'input' });
  return true;
}

function insertBackticks(view: EditorView) {
  const { state } = view;
  const { from, empty } = state.selection.main;
  if (!empty) return wrapSelection(view, '`');
  const inline = markdownNodeAt(state, from, ['InlineCode']);
  const previous = state.sliceDoc(Math.max(0, from - 1), from);
  const next = state.sliceDoc(from, from + 1);
  const close = inline?.getChildren('CodeMark')[1];
  if (next === '`' && (close?.from === from || previous === '`')) {
    view.dispatch({ selection: { anchor: close?.to ?? from + 1 }, scrollIntoView: true });
    return true;
  }
  // A third consecutive backtick can start a fence.
  return !inline && previous !== '`' && wrapSelection(view, '`');
}

const markdownStyle = syntaxHighlighting(HighlightStyle.define([
  { tag: tags.heading1, fontSize: '1.4em', fontWeight: '700' },
  { tag: tags.heading2, fontSize: '1.25em', fontWeight: '700' },
  { tag: [tags.heading3, tags.heading4, tags.heading5, tags.heading6], fontSize: '1.1em', fontWeight: '700' },
  { tag: tags.monospace, fontFamily: 'ui-monospace, monospace' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.keyword, tags.bool, tags.null], class: 'cm-composer-keyword' },
  { tag: [tags.string, tags.regexp, tags.number], class: 'cm-composer-literal' },
  { tag: tags.comment, class: 'cm-composer-comment' },
]));

/** Markdown editing with a textarea compatibility bridge for existing composer hooks. */
export default function ComposerMarkdown(props: Props) {
  const latest = useRef(props);
  latest.current = props;
  const compositionEnded = useRef(0);
  const sync = useCallback((view: EditorView) => {
    const target = latest.current.textareaRef.current;
    if (!target) return;
    target.value = view.state.doc.toString();
    target.selectionStart = view.state.selection.main.from;
    target.selectionEnd = view.state.selection.main.to;
  }, []);
  // Read the renderer through the ref: its identity changes on every keystroke, and
  // a new extension would make CodeMirror reconfigure and remount its styles each time.
  const mentions = useMemo(() => EditorView.decorations.compute(['doc'], (state) => {
    const ranges: ReturnType<ReturnType<typeof Decoration.mark>['range']>[] = [];
    let offset = 0;
    for (const child of Children.toArray(latest.current.renderInputWithMentions(state.doc.toString()))) {
      if (typeof child === 'string') { offset += child.length; continue; }
      if (!isValidElement<{ children?: ReactNode; className?: string }>(child)) continue;
      const text = typeof child.props.children === 'string' ? child.props.children : '';
      if (text && child.props.className?.includes('bg-blue-200')) {
        ranges.push(Decoration.mark({ class: 'rounded-md bg-blue-200/70 dark:bg-blue-300/40' }).range(offset, offset + text.length));
      }
      offset += text.length;
    }
    return Decoration.set(ranges);
  }), []);
  const extensions = useMemo(() => [
    composerLanguage, markdownStyle, markdownFormatting, mentions, EditorView.lineWrapping,
    EditorView.contentAttributes.of({ dir: 'auto', role: 'textbox', 'aria-multiline': 'true', 'aria-label': props.placeholder }),
    EditorView.theme({
      '&': { fontSize: '0.875rem', color: 'hsl(var(--foreground))', backgroundColor: 'transparent' },
      '.cm-scroller': { fontFamily: 'inherit', maxHeight: 'min(40vh, 300px)', overflow: 'auto', lineHeight: '1.5rem' },
      '.cm-content': { padding: '0.5rem 1rem', caretColor: 'currentColor' },
      '.cm-placeholder': { color: 'hsl(var(--muted-foreground) / 0.65)' },
      '.cm-cursor': { borderLeftColor: 'hsl(var(--foreground))' },
      '.cm-line': { padding: '0' },
      '.cm-composer-inline-code': {
        backgroundColor: 'hsl(var(--muted))', color: 'inherit', fontFamily: 'ui-monospace, monospace',
        borderRadius: '0.25rem', paddingInline: '0.1875rem',
      },
      '.cm-line.cm-composer-code': {
        backgroundColor: 'hsl(var(--muted) / 0.55)', fontFamily: 'ui-monospace, monospace',
        fontSize: '0.8125rem', lineHeight: '1.25rem', paddingInline: '0.75rem',
        borderInline: '1px solid hsl(var(--border))', tabSize: '4',
      },
      '.cm-line.cm-composer-code-header': {
        backgroundColor: 'hsl(var(--muted))', color: 'hsl(var(--muted-foreground))',
        borderStartStartRadius: 'var(--radius)', borderStartEndRadius: 'var(--radius)',
        borderBlockStart: '1px solid hsl(var(--border))', borderBlockEnd: '1px solid hsl(var(--border))',
        marginBlockStart: '0.25rem', paddingBlock: '0.1875rem', fontWeight: '600',
      },
      '.cm-line.cm-composer-code-end': {
        borderEndStartRadius: 'var(--radius)', borderEndEndRadius: 'var(--radius)',
        borderBlockEnd: '1px solid hsl(var(--border))', marginBlockEnd: '0.25rem',
      },
      '.cm-line.cm-composer-code-footer': { lineHeight: '0.5rem' },
      '.cm-composer-code .cm-composer-keyword': { color: 'hsl(var(--primary))', fontWeight: '600' },
      '.cm-composer-code .cm-composer-literal': { color: 'hsl(var(--foreground))', fontWeight: '600' },
      '.cm-composer-code .cm-composer-comment': { color: 'hsl(var(--muted-foreground))', fontStyle: 'italic' },
      '&.cm-focused': { outline: 'none' },
    }),
    EditorView.updateListener.of((update) => {
      sync(update.view);
      if (update.transactions.some((transaction) => transaction.annotation(ExternalChange))) return;
      const target = latest.current.textareaRef.current;
      if (!target) return;
      if (update.docChanged) latest.current.onInputChange({ target, currentTarget: target } as ChangeEvent<HTMLTextAreaElement>);
      if (update.docChanged || update.selectionSet) latest.current.onTextareaClick({ currentTarget: target } as MouseEvent<HTMLTextAreaElement>);
    }),
    // The composer shortcuts take precedence over CodeMirror’s editing keymap.
    Prec.highest(EditorView.domEventHandlers({
      keydown(event, view) {
        const target = latest.current.textareaRef.current;
        if (!target) return false;
        sync(view);
        if (event.isComposing || view.composing) return false;
        if (event.key === 'Enter' && performance.now() - compositionEnded.current < 30) return true;

        const { key, shiftKey, ctrlKey, metaKey, altKey } = event;
        const noModifiers = !ctrlKey && !metaKey && !altKey;
        if (key === 'Enter' && shiftKey && noModifiers) return insertNewlineContinueMarkup(view);

        if (!latest.current.menuOpen) {
          if (key === 'Tab') {
            if (!noModifiers || shiftKey) return false;
            view.dispatch(view.state.replaceSelection('\t'), { scrollIntoView: true, userEvent: 'input' });
            return true;
          }
          if (key === 'ArrowDown' && noModifiers && !shiftKey && exitCodeBlock(view)) return true;
          if (!markdownNodeAt(view.state, view.state.selection.main.head, ['FencedCode', 'CodeBlock'])) {
            if (key === '`' && noModifiers) return insertBackticks(view);
            if ((ctrlKey || metaKey) && !altKey) {
              const letter = key.toLowerCase();
              if (shiftKey && letter === 'x') return wrapSelection(view, '~~');
              if (!shiftKey && letter === 'b') return wrapSelection(view, '**');
              if (!shiftKey && letter === 'i') return wrapSelection(view, '*');
              if (!shiftKey && letter === 'e') return wrapSelection(view, '`');
            }
          }
        }
        const adapted = {
          key: event.key, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey,
          nativeEvent: event, currentTarget: target, target,
          preventDefault: () => event.preventDefault(), stopPropagation: () => event.stopPropagation(),
        } as unknown as KeyboardEvent<HTMLTextAreaElement>;
        latest.current.onTextareaKeyDown(adapted);
        return event.defaultPrevented;
      },
      compositionend() { compositionEnded.current = performance.now(); return false; },
      paste(event) {
        latest.current.onTextareaPaste(event as unknown as ClipboardEvent<HTMLTextAreaElement>);
        return false;
      },
      focus() { latest.current.onInputFocusChange?.(true); return false; },
      blur() { latest.current.onInputFocusChange?.(false); return false; },
    })),
  ], [sync, props.placeholder, mentions]);
  const onCreate = useCallback((view: EditorView) => {
    const target = latest.current.textareaRef.current;
    if (!target) return;
    target.focus = () => view.focus();
    target.setSelectionRange = (start, end) => {
      // Callers schedule caret movement after replacing a draft. Wait for the
      // controlled value to arrive, then apply both changes atomically.
      requestAnimationFrame(() => {
        if (!view.dom.isConnected) return;
        const value = latest.current.input;
        const anchor = Math.min(Math.max(start ?? 0, 0), value.length);
        const head = Math.min(Math.max(end ?? start ?? 0, 0), value.length);
        view.dispatch({
          changes: view.state.doc.toString() === value ? undefined : { from: 0, to: view.state.doc.length, insert: value },
          selection: { anchor, head },
          annotations: ExternalChange.of(true),
        });
      });
    };
    target.matches = (selector) => selector === ':focus' ? view.hasFocus : HTMLElement.prototype.matches.call(target, selector);
    target.getBoundingClientRect = () => view.dom.getBoundingClientRect();
    sync(view);
  }, [sync]);
  return <>
    <textarea ref={props.textareaRef} tabIndex={-1} aria-hidden="true" style={{ display: 'none' }} readOnly />
    <CodeMirror theme="none" value={props.input} onCreateEditor={onCreate} extensions={extensions} placeholder={props.placeholder}
      basicSetup={{ lineNumbers: false, foldGutter: false, highlightActiveLine: false, highlightActiveLineGutter: false, autocompletion: false }} />
  </>;
}

import { Children, isValidElement, useCallback, useMemo, useRef } from 'react';
import type { ChangeEvent, ClipboardEvent, KeyboardEvent, MouseEvent, ReactNode, RefObject } from 'react';
import CodeMirror, { ExternalChange } from '@uiw/react-codemirror';
import { markdown, insertNewlineContinueMarkup } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { Prec } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import { tags } from '@lezer/highlight';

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

const hiddenMarker = Decoration.replace({});
const listBullet = Decoration.replace({ widget: new ListBullet() });
// Markers stay visible on the lines being edited, and on a whole fenced block
// while the caret is inside it, so typing `code` or ``` never hides the text.
const markdownMarkers = EditorView.decorations.compute(['doc', 'selection'], (state) => {
  const ranges: ReturnType<typeof hiddenMarker.range>[] = [];
  const editing = (from: number, to: number) => state.selection.ranges.some((range) =>
    range.from <= state.doc.lineAt(to).to && range.to >= state.doc.lineAt(from).from);
  syntaxTree(state).iterate({ enter(node) {
    if (node.name === 'FencedCode' && editing(node.from, node.to)) return false;
    if (node.name !== 'ListMark' && editing(node.from, node.to)) return;
    if (node.name === 'HeaderMark') {
      const rest = state.doc.sliceString(node.to, state.doc.lineAt(node.to).to);
      const spaces = rest.match(/^[ \t]*/)?.[0].length ?? 0;
      ranges.push(hiddenMarker.range(node.from, node.to + spaces));
    } else if (node.name === 'CodeMark' && node.node.parent?.name === 'FencedCode') {
      const line = state.doc.lineAt(node.from);
      ranges.push(hiddenMarker.range(node.from, line.to));
    } else if (node.name === 'EmphasisMark' || node.name === 'CodeMark') {
      ranges.push(hiddenMarker.range(node.from, node.to));
    } else if (node.name === 'ListMark' && /^[-+*]$/.test(state.doc.sliceString(node.from, node.to))) {
      ranges.push(listBullet.range(node.from, node.to));
    }
  } });
  return Decoration.set(ranges, true);
});

const codeBlockLines = EditorView.decorations.compute(['doc'], (state) => {
  const lines = new Set<number>();
  syntaxTree(state).iterate({ enter(node) {
    if (node.name !== 'FencedCode') return;
    const first = state.doc.lineAt(node.from).number;
    const last = state.doc.lineAt(node.to).number;
    for (let number = first; number <= last; number += 1) lines.add(number);
  } });
  return Decoration.set([...lines].sort((a, b) => a - b).map((number) =>
    Decoration.line({ class: 'cm-composer-code' }).range(state.doc.line(number).from)));
});

const markdownStyle = syntaxHighlighting(HighlightStyle.define([
  { tag: tags.heading1, fontSize: '1.4em', fontWeight: '700' },
  { tag: tags.heading2, fontSize: '1.25em', fontWeight: '700' },
  { tag: [tags.heading3, tags.heading4, tags.heading5, tags.heading6], fontSize: '1.1em', fontWeight: '700' },
  { tag: tags.monospace, fontFamily: 'ui-monospace, monospace' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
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
  const mentions = useMemo(() => EditorView.decorations.compute(['doc'], (state) => {
    const ranges: ReturnType<ReturnType<typeof Decoration.mark>['range']>[] = [];
    let offset = 0;
    for (const child of Children.toArray(props.renderInputWithMentions(state.doc.toString()))) {
      if (typeof child === 'string') { offset += child.length; continue; }
      if (!isValidElement<{ children?: ReactNode; className?: string }>(child)) continue;
      const text = typeof child.props.children === 'string' ? child.props.children : '';
      if (text && child.props.className?.includes('bg-blue-200')) {
        ranges.push(Decoration.mark({ class: 'rounded-md bg-blue-200/70 dark:bg-blue-300/40' }).range(offset, offset + text.length));
      }
      offset += text.length;
    }
    return Decoration.set(ranges);
  }), [props.renderInputWithMentions]);
  const extensions = useMemo(() => [
    markdown(), markdownStyle, codeBlockLines, markdownMarkers, mentions, EditorView.lineWrapping,
    EditorView.contentAttributes.of({ dir: 'auto', role: 'textbox', 'aria-multiline': 'true', 'aria-label': props.placeholder }),
    EditorView.theme({
      '&': { fontSize: '0.875rem', color: 'hsl(var(--foreground))', backgroundColor: 'transparent' },
      '.cm-scroller': { fontFamily: 'inherit', maxHeight: 'min(40vh, 300px)', overflow: 'auto', lineHeight: '1.5rem' },
      '.cm-content': { padding: '0.5rem 1rem', caretColor: 'currentColor' },
      '.cm-placeholder': { color: 'hsl(var(--muted-foreground) / 0.65)' },
      '.cm-cursor': { borderLeftColor: 'hsl(var(--foreground))' },
      '.cm-line': { padding: '0' },
      '.cm-composer-code': { backgroundColor: 'hsl(var(--muted))', fontFamily: 'ui-monospace, monospace', fontSize: '0.86em', paddingInline: '0.5rem' },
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
        if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
          && !event.isComposing && performance.now() - compositionEnded.current >= 30
          && !latest.current.menuOpen && insertNewlineContinueMarkup(view)) return true;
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

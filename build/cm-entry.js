// CodeMirror 6 bundle for the GOATeX editor (window.CM)
import { EditorView, basicSetup } from 'codemirror';
import { EditorState, Compartment } from '@codemirror/state';
import { StreamLanguage, foldGutter, indentOnInput, syntaxHighlighting, defaultHighlightStyle, bracketMatching, foldKeymap } from '@codemirror/language';
import { stex } from '@codemirror/legacy-modes/mode/stex';
import { keymap, lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection, dropCursor,
         rectangularSelection, crosshairCursor, highlightActiveLine } from '@codemirror/view';
import { indentWithTab, undo, redo, history, defaultKeymap, historyKeymap } from '@codemirror/commands';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { closeBrackets, autocompletion, acceptCompletion, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { lintKeymap } from '@codemirror/lint';

// basicSetup (codemirror 6.0.2) in two parts: what the editor's state needs whether it shows or not
// (the undo history, the key bindings), and what only a visible editor needs (gutters, highlighting,
// bracket matching, completion, ...). In the page view the source editor is hidden, and the view
// part would be worked on for every keystroke for nothing: it goes in a compartment, emptied there.
const coreSetup = () => [
  history(),
  EditorState.allowMultipleSelections.of(true),
  keymap.of([{key: 'Tab', run: acceptCompletion}, ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap,
             ...foldKeymap, ...completionKeymap, ...lintKeymap]),
];
const viewSetup = () => [
  lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), foldGutter(), drawSelection(),
  dropCursor(), indentOnInput(), syntaxHighlighting(defaultHighlightStyle, {fallback: true}),
  bracketMatching(), closeBrackets(), autocompletion({activateOnTypingDelay: 30, interactionDelay: 0}), rectangularSelection(), crosshairCursor(),
  highlightActiveLine(), highlightSelectionMatches(),
];

window.CM = { EditorView, EditorState, Compartment, basicSetup, coreSetup, viewSetup, StreamLanguage, stex, keymap,
              indentWithTab, undo, redo };

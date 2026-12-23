// node tools/review/edit-conformance.cjs PATH/TO/preview.js PATH/TO/edit-driver[.exe] [--sweep] [--out=PATH]
// To inspect reference output before compiling the native port, pass --oracle instead of the driver.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const [reference, driver, ...flags] = process.argv.slice(2);
if (!reference || !driver) throw Error('Provide preview.js and a native executable, or --oracle.');
const source = fs.readFileSync(reference, 'utf8');
const context = vm.createContext({
  window: { matchMedia: () => ({ matches: false, addEventListener() {} }) },
  document: { addEventListener() {} }, // preview.js registers a pointer listener on load.
  navigator: { platform: 'Win32' },
  $: () => null, // onInput checks whether the context menu is visible.
});
vm.runInContext(source, context, { filename: path.resolve(reference) });
// Only the view state, transaction sink, and drawing side effects are adapted.
// The loaded web functions choose every range, separator, replacement, and caret.
const web = vm.runInContext(`(() => {
  const state = { doc: '', sliceDoc(a,b) { return this.doc.slice(a,b); } };
  globalThis.S = { view: { state }, file: 'main.tex' };
  function place(offset) { PV.caret = { offset, p:1, file:S.file }; PV.anchor = null; }
  edit = (a,b,ins) => { state.doc = state.doc.slice(0,a) + ins + state.doc.slice(b); place(a+ins.length); };
  setCaret = place; moveTo = place; drawSelection = () => {};
  let clipboard = '';
  return {
    reset(text, caret) { state.doc = text; place(caret); clipboard = ''; },
    step(op, anchor, ins, command, then) {
      if (op === 'command') {
        const r = cmdEdit(docText(),PV.caret.offset,command,then);
        edit(r.a,r.b,r.ins); place(r.caret);
      } else if (['replace','type','copy','cut','paste','paste-copy'].includes(op)) {
        PV.anchor = anchor;
        if (op === 'copy' || op === 'cut') {
          const r = selRange();
          const selection = r ? latexCopy(docText(),r[0],r[1]) : null;
          clipboard = selection ? selection.text : '';
          if (selection && op === 'cut') cutCopied(selection);
        } else if (op === 'type') onInput({ type:'input',target:{value:ins},isComposing:false });
        else if (op === 'replace') {
          if (ins) replaceSel(ins); else deleteSel();
        } else pasteText(op === 'paste-copy' ? clipboard : ins);
      } else if (op === 'enter' || op === 'shift-enter') pageEnterKey(op === 'shift-enter');
      else pageDeleteKey(op === 'backspace' ? -1 : 1);
      return { text:state.doc, caret:PV.caret.offset, clipboard };
    }
  };
})()`, context);

const R = String.raw;
const doc = body => '\\documentclass{article}\n\\begin{document}\n' + body + '\n\\end{document}\n';
const cases = [];
const add = (name, marked, keys, options = {}) => cases.push({name, marked, keys, ...options});
const B = 'backspace', D = 'delete', E = 'enter', S = 'shift-enter';
const replace = text => ({ op:'replace', text });
const paste = text => ({ op:'paste', text });
const type = text => ({ op:'type', text });
const catalog = new Map(vm.runInContext('Array.from(CMDS, ([name,[glyph,kind]]) => [name, kind])',context));
const command = (name, then = '') => ({ op:'command', command:name, then });

add('prose / trim spaces between words', 'Night  |  skies', [E]);
add('prose / absorb a single newline', 'Night|\nskies', [E]);
add('prose / soft break', 'Night | skies', [S]);
add('prose / repeated blank paragraphs', 'Night| skies', [E,E,E,B,B,D]);
add('prose / protected soft break before a paragraph', 'Before.\n\n|After.', [S]);
add('heading / start', R`\section{|Cold night}`, [E]);
add('heading / split starred optional title', R`\section*[Short]{Cold |night}`, [E]);
add('heading / end with label and following paragraph', R`\section{Night|}\label{sec:night}
The sky.`, [E]);
add('heading / soft break inside', R`\chapter{Cold| sky}`, [S]);
add('heading / merge adjacent with label', R`\section{North}\label{north}
\subsection{|East}`, [B]);
add('heading / merge forward', R`\section{North|}
\subsection{East}`, [D]);
add('heading / join previous paragraph', 'Night fell.\n\n'+R`\section{|Reports}`+'\nDay broke.', [B]);
add('heading / empty heading', 'Before\n'+R`\section{|}`+'\nAfter', [B]);
add('heading / move into a heading without changing text', R`\section{North}|`, [B,B]);
add('markup / nested emphasis', R`Observe \emph{the \textbf{bright |stars}} tonight.`, [E]);
add('markup / declared font with argument', R`{\large\bfseries Cold |stars}`, [E]);
add('markup / soft break in emphasis', R`\emph{Cold |stars}`, [S]);
add('markup / footnote paragraph', R`Observation\footnote{Cold |stars}`, [E]);
add('front matter / author', R`\author{Mira |Stone}`, [E]);
add('front matter / title end', R`\title{Northern sky|}`, [E]);
add('front matter / caption guard', R`\caption{Northern |sky}`, [E,S]);
add('front matter / preamble guard', R`\title{Northern |sky}
\begin{document}Hello\end{document}`, [E], { raw:true });
add('list / split keeping indentation', R`\begin{itemize}
  \item Cold |stars
\end{itemize}`, [E]);
add('list / exit empty last item', R`\begin{enumerate}
  \item Cold
  \item |
\end{enumerate}
After.`, [E]);
add('list / remove empty only item', R`\begin{itemize}
  \item |
\end{itemize}`, [E]);
add('list / optional label guard', R`\begin{description}
\item[La|bel] Value
\end{description}`, [E]);
add('list / nested environment', R`\begin{itemize}\item Outer
  \begin{enumerate}
    \item Inner |night
  \end{enumerate}
\end{itemize}`, [E]);
add('list / formatted split', R`\begin{itemize}\item \emph{Cold |stars}\end{itemize}`, [E]);
add('table / cell enter guard', R`\begin{tabular}{lr}North & Tw|elve\\\end{tabular}`, [E,S]);
add('table / delete separator guard', R`\begin{tabular}{lr}North |& Twelve\\\end{tabular}`, [D]);
add('table / backspace separator guard', R`\begin{tabular}{lr}North &| Twelve\\\end{tabular}`, [B]);
add('table / row break guard', R`\begin{tabular}{lr}North & 2|\\ East & 1\end{tabular}`, [D]);
add('formula / inline enter guard', R`The ratio is $x|+y$.`, [E,S]);
add('formula / display end', R`Before \[x+y|\] After`, [E]);
add('formula / split an align row', R`\begin{align}a &= b|+c\end{align}`, [E]);
add('formula / protect aligned fraction body', R`\begin{align}x &= \frac{a|}{b}\end{align}`, [E]);
add('formula / move between fraction arguments', R`$\frac{a|}{b}$`, [D]);
add('formula / skip invisible math spaces', R`$a  |b$`, [B]);
add('formula / delete complete command', R`$\alpha|+b$`, [B]);
add('formula / protect a delimiter', R`$\left(|x\right)$`, [B]);
add('delete / command name', R`\sect|ion{Reports}`, [D,B]);
add('delete / silent label', R`a\label{first}|b`, [B]);
add('delete / protected reference', R`a|\cite{ref} b`, [D]);
add('delete / protect comment line', 'Text % invisible\n|Next', [B]);
add('delete / preserve command separator', R`\LaTeX| works`, [D]);
add('delete / escaped ampersand', R`North\&|South`, [B]);
add('Unicode / forward supplementary character', 'Été |🪐 nord', [D,D,B]);
add('Unicode / backward supplementary character', '北🪐|夜', [B,B]);
add('Unicode / combining mark', 'Cafe\u0301| 雪', [B,B]);
add('Unicode / title split and repeated edits', R`\section{北方 🌌 |observations}`, [E,D,B,E]);
add('CRLF / paragraph breaks and UTF-8 bytes', 'Été 🪐| night\nAnother line.', [E,B,S], { crlf:true });
add('literal / verbatim line break', R`\begin{verbatim}
if a| then b
\end{verbatim}`, [E]);
add('replace / ordinary multi-character word', 'The ⟦clear| night.', [replace('cold')]);
add('replace / Unicode selection and insertion', '北 ⟦🪐 é| 南', [replace('星🌙'),B,E]);
add('replace / command separation on typing', R`\item| word`, [replace('next')]);
add('replace / whole heading argument', R`\section{⟦Northern sky|}`, [replace('Stars')]);
add('replace / nested markup boundary', R`A \emph{star⟦ry} nig|ht.`, [replace('lit ')]);
add('replace / delete across a wrapper', R`Read ⟦all \textbf{the| stars}.`, [replace('')]);
add('replace / protected table marks', R`\begin{tabular}{lr}Nor⟦th & Tw|elve\\\end{tabular}`, [replace('X')]);
add('replace / optional argument bracket', R`\begin{description}\item⟦[Wel|come] Text\end{description}`, [replace('Hi')]);
add('replace / half a paired math delimiter', R`$\left(⟦x\right)|$`, [replace('y')]);
add('replace / insert before word after accent', R`La \TeX|studio`, [replace(' code '),B]);
add('replace / cut across two nested formatting commands', R`A \emph{nor⟦thern \textbf{blue}} \textit{even|ing}.`, [replace('')]);
add('replace / from heading into following prose', R`\section{Nor⟦thern sky}
Before da|wn the stars shine.`, [replace('midnight')]);
add('replace / across adjacent math arguments', R`Ratio $\frac{a⟦b}{c|d}$.`, [replace('k')]);
add('replace / span entire field between ordinary words', R`N⟦orth \cite{sky} guid|e.`, [replace('ew not')]);
add('replace / cross list boundary into paragraph', R`\begin{itemize}
\item Nor⟦thern night
\end{itemize}
After da|wn.`, [replace('sun')]);
add('replace / between formatted table cells', R`\begin{tabular}{lr}\emph{A⟦bc} & \textbf{D|ef}\\\end{tabular}`, [replace('X')]);
add('clipboard / duplicate an ordinary word', 'The ⟦cold| sky.', ['copy','paste-copy']);
add('clipboard / duplicate an entire heading', R`\section{⟦Cold skies|}\label{sky}
Next paragraph.`, ['copy','paste-copy']);
add('clipboard / copy across lists', R`\begin{enumerate}
\item Nor⟦thern stars
\item At da|wn
\end{enumerate}`, ['copy','paste-copy']);
add('clipboard / copy from inside bold text into prose', R`\textbf{Nor⟦thern} da|wn.`, ['copy','paste-copy']);
add('clipboard / copy an entire formula argument', R`$\frac{⟦a+c|}{b}$`, ['copy','paste-copy']);
add('clipboard / partial expression to prose', R`North $x⟦+y$ da|wn`, ['copy','paste-copy']);
add('clipboard / preserve LF content in CRLF document', 'North ⟦sky\nand stars|.', ['copy','paste-copy'], {crlf:true});
add('paste / strip dollar delimiters inside formula', R`$ab|+c$`, [paste('$x+y$')]);
add('paste / strip bracketed display inside formula', R`\[r|+s\]`, [paste(R`\[a+b\]`)]);
add('paste / separate pasted heading from prose', 'North |stars', [paste(R`\section{Notes}`)]);
add('paste / duplicate raw selected text', R`\section{⟦North|}`, [paste('North')]);
add('paste / replace formatted selection', R`A \emph{Nor⟦thern} da|wn.`, [paste('star 🌙')]);
add('paste / normalise clipboard CRLF and CR', 'At |dawn', [paste('North\r\nstar\rSouth')]);
add('paste / empty clipboard no-op', 'At |dawn', [paste('')]);
add('cut / nested formatting and paste from clipboard', R`A \emph{cold ⟦\textbf{blue} sk|y}.`, ['cut','paste-copy']);
add('cut / leave enclosing list intact', R`\begin{itemize}
\item Nor⟦th
\item So|uth
\end{itemize}`, ['cut','paste-copy']);
add('typing / normal space then repeated spaces', 'Night|sky', [type(' '),type(' '),type(' '),type('blue')]);
add('typing / before existing spaces', 'Night| sky', [type(' ')]);
add('typing / after indentation', 'First line\n  |Next', [type(' ')]);
add('typing / Unicode whitespace', 'North\u00a0|sky', [type(' ')]);
add('typing / replace selected space', 'Clear⟦ |sky', [type(' ')]);
add('typing / star list and next item', 'Previous.\n\n|\n\nNext.', [type('*'),type(' '),type('North'),E,type('South')]);
add('typing / dash before existing paragraph text', 'Previous.\n\n|-tail\n\nNext.', [type('-'),type(' '),type('North')]);
add('typing / ordered list with period', 'Previous.\n\n1.|\n\nNext.', [type(' '),type('North')]);
add('typing / ordered list with parenthesis', 'Previous.\n\n1)|\n\nNext.', [type(' '),type('South')]);
add('typing / middle of paragraph stays prose', 'Earlier stars\n-| drift', [type(' ')]);
add('typing / command line stays prose', R`\section{-|}`, [type(' ')]);
add('typing / indented marker', 'Previous.\n\n   -|\n\nNext.', [type(' ')]);
add('typing / formatted selection', R`\textbf{nor⟦thern} n|ight`, [type('星🪐')]);
add('typing / ordinary word followed by punctuation', 'A| star', [type(' blue'),type('.'),type(' ')]);
add('command / enter script and type inside', 'Near | dawn', [command('alpha','^'),type('2')]);
add('command / unknown command with following letter', 'Use |again', [command('newsky')]);
add('command / unknown command with following input', 'Use |.', [command('newsky','x')]);

if (flags.includes('--sweep')) {
  const commandContexts = [
    ['prose','Night | sky',''], ['math',R`$x|+y$`,''],
    ['prior dollar',R`$x$| night`,''], ['next dollar',R`Night |$x$`,''],
    ['escaped dollar',R`cost \$| each`,''],
    ['subscript','Night | sky','_'], ['superscript','Night | sky','^'],
    ['math subscript',R`$x|+y$`,'_'], ['math superscript',R`$x|+y$`,'^'],
    ['following source letter','Night |sky',''], ['following key','Night | sky','r'],
    ['Unicode prose','夜 🌙| 星','.'],
  ];
  for (const name of [...catalog.keys(),'newsky']) {
    for (const [label,marked,then] of commandContexts) add('command '+name+' / '+label,marked,[command(name,then)]);
  }
  const fragments = [R`\section{北方 🌌} prose \emph{été}.`, R`\begin{itemize}\item[Cold] North\end{itemize}`,
    R`\begin{tabular}{lr}A&B\\C&D\end{tabular}`, R`$\frac{x^2}{y}+\alpha$`, R`\begin{align}a&=b+c\end{align}`];
  for (const [i, fragment] of fragments.entries()) {
    let offset = 0;
    for (const point of [...fragment, '']) {
      for (const key of [E,S,B,D]) {
        add(`sweep ${i} / ${offset} / ${key}`, fragment.slice(0,offset)+'|'+fragment.slice(offset), [key]);
      }
      offset += point.length;
    }
  }
  // Selections begin and end in visible words, including the text inside TeX
  // constructs. This tests realistic cross-construct selections independently
  // of the point-operation sweep, with and without inserted text.
  const selections = [
    [R`\section{Polar window}\label{obs}
Night \emph{cold \textbf{winter} air} and \textit{snow}.`, ['Polar','window','Night','cold','winter','air','snow']],
    [R`First. \begin{itemize}
\item Early \textbf{observations}
\item Later frost
\end{itemize}
Last.`, ['First','Early','observations','Later','frost','Last']],
    [R`North $\frac{wx}{yz}+\left(mn\right)$ beside $pq$ at dawn.`, ['North','wx','yz','mn','beside','pq','dawn']],
    [R`\begin{tabular}{lr}\emph{North} & \textbf{Cold}\\West & Sunset\end{tabular}`, ['North','Cold','West','Sunset']],
    [R`Meet \href{https://example.org}{北方 stars} or \cite{atlas} by \footnote{winter moon}night.`, ['Meet','北方','stars','by','winter','moon','night']],
  ];
  for (const [i, [fragment, words]] of selections.entries()) {
    const stops = [...new Set(words.flatMap(word => {
      const start = fragment.indexOf(word);
      if (start < 0) throw Error('Missing visible word: '+word);
      return [start, start+1, start+word.length];
    }))].sort((a,b) => a-b);
    for (const [n, a] of stops.entries()) {
      for (const b of stops.slice(n+1)) {
        const marked = fragment.slice(0,a)+'⟦'+fragment.slice(a,b)+'|'+fragment.slice(b);
        for (const insert of ['', '夜']) add(`range ${i} / ${a}–${b} / ${insert || 'remove'}`, marked, [replace(insert)]);
        add(`clipboard ${i} / ${a}–${b}`, marked, ['copy','paste-copy']);
        add(`cut ${i} / ${a}–${b}`, marked, ['cut']);
      }
    }
  }
}

const hex = text => Buffer.from(text).toString('hex') || '-';
const requests = [], comparisons = [];
for (const test of cases) {
  const marked = test.raw ? test.marked : doc(test.marked);
  const [before, after, extra] = marked.split('|');
  if (after === undefined || extra !== undefined) throw Error('Expect exactly one caret in ' + test.name);
  const anchor = before.indexOf('⟦');
  const prefix = before.replace('⟦','');
  let state = {text:prefix+after, caret:prefix.length};
  const disk = s => test.crlf ? s.replace(/\n/g, '\r\n') : s;
  const position = (s,p) => Buffer.byteLength(disk(s.slice(0,p)));
  requests.push(`reset ${position(state.text,state.caret)} ${hex(disk(state.text))}`);
  web.reset(state.text, state.caret);
  let savedAnchor = anchor;
  test.keys.forEach((action, index) => {
    const op = typeof action === 'string' ? action : action.op;
    const selection = savedAnchor >= 0 ? savedAnchor : state.caret;
    const ins = typeof action === 'object' ? action.text ?? '' : '';
    const range = ['replace','type','copy','cut','paste','paste-copy'].includes(op);
    const argument = op === 'replace' || op === 'type' ? hex(disk(ins)) : op === 'paste' ? hex(ins) : '';
    if (op === 'command') {
      const kind = catalog.get(action.command) || '';
      requests.push(`command ${hex(action.command)} ${kind.charCodeAt(0) || 0} ${action.then.charCodeAt(0) || 0}`);
    } else requests.push(range ? `${op} ${position(state.text,selection)} ${argument}`.trimEnd() : op);
    const input = {text:disk(state.text), caret:position(state.text,state.caret)};
    if (range) Object.assign(input,{anchor:position(state.text,selection),insert:op === 'paste' ? ins : disk(ins)});
    if (op === 'command') Object.assign(input,{command:action.command,kind:catalog.get(action.command) ?? null,then:action.then});
    state = web.step(op, selection, ins, action.command, action.then);
    if (state.caret < 0 || state.caret > state.text.length) throw Error('Invalid web caret: ' + test.name);
    const expected = {text:disk(state.text), caret:position(state.text,state.caret)};
    if (op === 'copy' || op === 'cut') expected.clipboard = state.clipboard;
    if (op !== 'copy') savedAnchor = -1;
    comparisons.push({name:test.name, step:index+1, op, input, expected});
  });
}

const oracleOnly = driver === '--oracle';
const report = {reference:path.resolve(reference), sha256:createHash('sha256').update(source).digest('hex'),
  mode:oracleOnly ? 'web oracle only' : 'native comparison', catalogEntries:catalog.size,
  scenarios:cases.length, transactions:comparisons.length};
if (oracleOnly) report.expected = comparisons;
else {
  report.driver = path.resolve(driver);
  report.driverSha256 = createHash('sha256').update(fs.readFileSync(report.driver)).digest('hex');
  const run = spawnSync(report.driver, [], {input:requests.join('\n')+'\n', encoding:'utf8', maxBuffer:32*1024*1024});
  if (run.error) throw run.error;
  if (run.status !== 0) throw Error('Native driver failed: '+run.status+' '+run.stderr);
  const rows = run.stdout.trimEnd().split(/\r?\n/);
  if (rows.length !== comparisons.length) throw Error(`Received ${rows.length} replies to ${comparisons.length} operations`);
  report.failures = [];
  const decode = payload => {
    if (payload === '-') return '';
    if (!/^(?:[0-9a-f]{2})+$/.test(payload)) throw Error('Invalid hex returned by native driver');
    return new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(Buffer.from(payload,'hex'));
  };
  comparisons.forEach((item, i) => {
    const [status, caret, payload, copied] = rows[i].split(' ');
    let actual;
    try {
      if (status === 'ERROR') throw Error(rows[i].slice(6));
      actual = {text:decode(payload), caret:Number(caret)};
      if (copied !== undefined) actual.clipboard = decode(copied);
    } catch (e) {
      actual = {error:e.message, raw:rows[i]};
    }
    if (item.expected.text !== actual.text || item.expected.caret !== actual.caret ||
        item.expected.clipboard !== actual.clipboard) report.failures.push({...item,actual});
  });
  report.passed = comparisons.length - report.failures.length;
  console.log(`${report.passed}/${comparisons.length} native transactions agree across ${cases.length} scenarios`);
  for (const f of report.failures.slice(0,12)) console.log(`FAIL ${f.name} (step ${f.step}, ${f.op})`);
  process.exitCode = Number(report.failures.length > 0);
}
const file = flags.find(f => f.startsWith('--out='))?.slice(6) ||
  path.join('build','review',oracleOnly ? 'edit-oracle.json' : 'edit-conformance.json');
fs.mkdirSync(path.dirname(file), {recursive:true});
fs.writeFileSync(file, JSON.stringify(report,null,2)+'\n');
console.log(`${report.scenarios} scenarios / ${report.transactions} transactions; report ${file}`);

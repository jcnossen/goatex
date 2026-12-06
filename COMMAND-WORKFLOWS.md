# LaTeX command workflows in GOATeX

This inventory covers everyday paper writing in the browser editor. Its starting points are the core Learn LaTeX lessons, every entry in the page command picker, and every template offered by New paper. Each table describes what its browser tests actually do. The compiler in this audit is the shipped pdfTeX engine with BibTeX. [Learn LaTeX lessons](https://www.learnlatex.org/en/)

## Writing and document structure

The fixtures use `\documentclass{article}`, `book` or `beamer` and `\begin{document}…\end{document}`. Package fixtures load `natbib`, `hyperref`, `graphicx` and `booktabs` where the example uses them. Each document is entered via Split and checked against typeset output and the project's saved source after reload. The direct-edit cases additionally exercise the typeset page. Commands on the same row are used together in that workflow. [Authoring fixtures and assertions](tests/latex_authoring.cjs)

| Workflow | Commands and environments | Action verified |
| --- | --- | --- |
| undefined command recovery in Split | `\textbf` | Break a command in Split, inspect the TeX error, correct it and reload. |
| native heading and list creation | `\section` `enumerate` `\item` | Document menu and Enter create the heading, list and next item. |
| book parts, chapters and page styles | `\frontmatter` `\chapter` `\mainmatter` `\part` `\section` `\subparagraph` `\backmatter` `\pagestyle` `\thispagestyle` | Split source edit, render and reload. |
| presentation frames, blocks and overlays | `\pause` `\frametitle` `frame` `block` | Split source edit, render and reload. |
| front matter and section hierarchy | `\title` `\author` `\date` `\setcounter` `\maketitle` `\tableofcontents` `\section` `\label` `\subsection` `\subsubsection` `\paragraph` `\ref` `\appendix` `abstract` | Split and a direct page edit to the marked text. |
| formatting, typefaces, sizes and accents | `\textbf` `\textit` `\emph` `\underline` `\texttt` `\textsf` `\textrm` `\textsc` `\small` `\large` `\itshape` `\bfseries` `\'` `\ss` `\"` `\i` | Split and a direct page edit to the marked text. |
| lists, quotes, footnotes and literal text | `\item` `\verb` `\footnote` `itemize` `enumerate` `description` `quote` `quotation` `center` `verbatim` | Split and a direct page edit to the list item. |
| tables, rows, columns and floats | `\usepackage` `\centering` `\hline` `\\` `\cline` `\multicolumn` `\toprule` `\midrule` `\bottomrule` `\caption` `\label` `\ref` `table` `tabular` | Split and a direct page edit to the marked text. |
| figures, captions, graphics and cross-references | `\usepackage` `\graphicspath` `\centering` `\includegraphics` `\caption` `\label` `\ref` `\pageref` `figure` | Split and a direct page edit to the marked text. |
| links, URLs, bibliography and citations | `\usepackage` `\href` `\url` `\cite` `\bibitem` `thebibliography` | Split source edit, render and reload. |
| external BibTeX database and bibliography style | `\cite` `\bibliographystyle` `\bibliography` | Split source edit, render and reload. |
| paragraphs, breaks, spacing, boxes and reserved characters | `\noindent` `\quad` `\qquad` `\par` `\hspace` `\\` `\newline` `\vspace` `\fbox` `\mbox` `\rule` `\%` `\#` `\&` `\_` `\$` `\{` `\}` `\textbackslash` `\newpage` | Split source edit, render and reload. |
| multifile project, new commands and environments | `\newcommand` `\planet` `\renewcommand` `\providecommand` `\mission` `\newenvironment` `\newtheorem` `\input` `\include` `quote` `observation` `claim` | Split source edit, render and reload. |

## Math

Each expression below has its own pointer and keyboard test. The browser points at TeX output, opens the centered source box with Enter, changes the expression, and checks the generated glyph, compiler result, and saved source. The fixtures load `amsmath` and `amssymb`. The test's `--list` option prints every expression on its own line. [Math cases](tests/math_workflows.cjs)

| Family | Expressions |
| --- | --- |
| greek | `$\alpha$` `$\beta$` `$\gamma$` `$\delta$` `$\epsilon$` `$\varepsilon$` `$\zeta$` `$\eta$` `$\theta$` `$\vartheta$` `$\iota$` `$\kappa$` `$\lambda$` `$\mu$` `$\nu$` `$\xi$` `$\pi$` `$\varpi$` `$\rho$` `$\varrho$` `$\sigma$` `$\varsigma$` `$\tau$` `$\upsilon$` `$\phi$` `$\varphi$` `$\chi$` `$\psi$` `$\omega$` `$\Gamma$` `$\Delta$` `$\Theta$` `$\Lambda$` `$\Xi$` `$\Pi$` `$\Sigma$` `$\Upsilon$` `$\Phi$` `$\Psi$` `$\Omega$` |
| relation | `$\sim$` `$\simeq$` `$\approx$` `$\cong$` `$\equiv$` `$\ne$` `$\neq$` `$\le$` `$\leq$` `$\ge$` `$\geq$` `$\ll$` `$\gg$` `$\propto$` `$\in$` `$\ni$` `$\notin$` `$\subset$` `$\subseteq$` `$\supset$` `$\supseteq$` `$\parallel$` `$\perp$` `$\mid$` `$\prec$` `$\succ$` `$\preceq$` `$\succeq$` `$\vdash$` `$\models$` |
| binary | `$\pm$` `$\mp$` `$\times$` `$\div$` `$\cdot$` `$\circ$` `$\bullet$` `$\ast$` `$\star$` `$\oplus$` `$\otimes$` `$\cap$` `$\cup$` `$\setminus$` `$\wedge$` `$\vee$` `$\ominus$` `$\odot$` |
| arrow | `$\to$` `$\gets$` `$\mapsto$` `$\leftarrow$` `$\rightarrow$` `$\leftrightarrow$` `$\Leftarrow$` `$\Rightarrow$` `$\Leftrightarrow$` `$\longrightarrow$` `$\hookrightarrow$` `$\uparrow$` `$\downarrow$` `$\implies$` `$\iff$` `$\longleftarrow$` |
| special | `$\infty$` `$\partial$` `$\nabla$` `$\forall$` `$\exists$` `$\neg$` `$\emptyset$` `$\ell$` `$\hbar$` `$\Re$` `$\Im$` `$\aleph$` `$\angle$` `$\prime$` `$\ldots$` `$\cdots$` `$\vdots$` `$\ddots$` `$\varnothing$` `$\nexists$` `$\triangle$` `$\wp$` `$\dagger$` `$\top$` `$\bot$` `$\square$` `$\Box$` `$\diamond$` `$\clubsuit$` `$\heartsuit$` `$\spadesuit$` `$\flat$` `$\sharp$` `$\natural$` |
| operator | `$\sin x$` `$\cos x$` `$\tan x$` `$\arcsin x$` `$\arccos x$` `$\arctan x$` `$\sinh x$` `$\cosh x$` `$\exp x$` `$\log x$` `$\ln x$` `$\det x$` `$\dim x$` `$\gcd x$` `$\ker x$` `$\min x$` `$\max x$` `$\inf x$` `$\sup x$` `$\lim x$` `$\sum_{a}^{b}x$` `$\prod_{a}^{b}x$` `$\coprod_{a}^{b}x$` `$\bigcup_{a}^{b}x$` `$\bigcap_{a}^{b}x$` `$\bigoplus_{a}^{b}x$` `$\int_{a}^{b}x$` `$\iint_{a}^{b}x$` `$\iiint_{a}^{b}x$` `$\oint_{a}^{b}x$` |
| layout | `$\frac{a}{b}$` `$\dfrac{a}{b}$` `$\tfrac{a}{b}$` `$\binom{a}{b}$` `$\dbinom{a}{b}$` `$\tbinom{a}{b}$` `$\overset{a}{b}$` `$\underset{a}{b}$` `$\stackrel{a}{b}$` `$\sqrt{x}$` `$\overline{x}$` `$\underline{x}$` `$\hat{x}$` `$\widehat{x}$` `$\tilde{x}$` `$\widetilde{x}$` `$\vec{x}$` `$\bar{x}$` `$\dot{x}$` `$\ddot{x}$` `$\overbrace{x}$` `$\underbrace{x}$` `$\boxed{x}$` `$\mathrm{x}$` `$\mathit{x}$` `$\mathbf{x}$` `$\mathsf{x}$` `$\mathtt{x}$` `$\mathcal{R}$` `$\mathbb{R}$` `$\mathfrak{x}$` `$\boldsymbol{x}$` `$\text{x}$` `$\operatorname{x}$` `$\sqrt[3]{x}$` `$a_{i}^{2}$` `$\left(\frac{x}{y}\right)$` `$\left\{x\middle\|y\right\}$` `$\langle x,y\rangle$` `$\lfloor x\rfloor+\lceil y\rceil$` `$\lvert x\rvert+\lVert y\rVert$` `$x\,y\:z\;a\!b\quad c\qquad d$` |
| array | `$\begin{matrix}a&b\\c&d\end{matrix}$` `$\begin{pmatrix}a&b\\c&d\end{pmatrix}$` `$\begin{bmatrix}a&b\\c&d\end{bmatrix}$` `$\begin{Bmatrix}a&b\\c&d\end{Bmatrix}$` `$\begin{vmatrix}a&b\\c&d\end{vmatrix}$` `$\begin{Vmatrix}a&b\\c&d\end{Vmatrix}$` `$\begin{smallmatrix}a&b\\c&d\end{smallmatrix}$` `$\begin{array}{cc}a&b\\c&d\end{array}$` `$\begin{cases}a&x>0\\b&x\le0\end{cases}$` |
| delimiter | `\(x+y\)` `\[x+y\]` `$$x+y$$` |
| environment | `\begin{equation}a+b\end{equation}` `\begin{equation*}a+b\end{equation*}` `\begin{align}a&=b\\c&=d\end{align}` `\begin{align*}a&=b\\c&=d\end{align*}` `\begin{alignat}{1}a&=b\\c&=d\end{alignat}` `\begin{alignat*}{1}a&=b\\c&=d\end{alignat*}` `\begin{gather}a+b\\c+d\end{gather}` `\begin{gather*}a+b\\c+d\end{gather*}` `\begin{multline}a+b\\c+d\end{multline}` `\begin{multline*}a+b\\c+d\end{multline*}` `\begin{displaymath}a+b\end{displaymath}` `\begin{math}a+b\end{math}` `\begin{flalign}a&=b&&\\c&=d&&\end{flalign}` `\begin{flalign*}a&=b&&\\c&=d&&\end{flalign*}` `\begin{eqnarray}a&=&b\\c&=&d\end{eqnarray}` `\begin{eqnarray*}a&=&b\\c&=&d\end{eqnarray*}` |
| nested | `\[\begin{aligned}a&=b\\c&=d\end{aligned}\]` `\begin{equation}\begin{split}a&=b\\&=c\end{split}\end{equation}` |

## Text symbols, citations and insertion

- The page picker test types a backslash, enters each registered command, accepts it with Enter, compares the full resulting document and undoes the insertion. For citation and cross-reference commands it also chooses a key. Seven reference entries cover `\autoref`, `\eqref`, `\ref`, `\cref`, `\Cref`, `\pageref` and `\nameref`. The three citation entries are `\cite`, `\citep` and `\citet`. The fixture checks the fallback for a reference command when cleveref is absent. [Command picker](tests/command_picker.cjs)
- Text symbol workflows exercise `\ldots`, `\dots`, `\S`, `\P`, `\dag`, `\ddag`, `\copyright`, `\textregistered`, `\texttrademark`, `\pounds`, `\textdegree`, `\textbullet`, `\textemdash`, `\textendash`, `\textasciitilde`, `\textbackslash`, `\textbar`, `\textless`, `\textgreater`, `\ss`, `\ae`, `\AE`, `\oe`, `\OE`, `\o`, `\O`, `\aa`, `\AA`, `\l`, `\L`, `\i`, `\LaTeX`, `\TeX`, `\today`, `\textperthousand`, `\textmu` and `\checkmark`. [Text symbol tests](tests/text_symbol_workflows.cjs)
- The environment picker inserts `equation`, `equation*`, `align`, `align*`, `gather`, `itemize`, `enumerate`, `description`, `quote`, `center` and a user-defined theorem with matching end commands. [Environment insertion](tests/command_picker.cjs)
- The standalone `$\sim$` fixture checks whole-formula selection, exit to either exterior edge, and vertical entry from both neighboring paragraphs. It also checks two neighboring math symbols, whole-command selection for `\cite{ref}` and `\citep[see][p.~4]{ref,other}`, preview and edit styling, literal dollars in comments and verbatim text, and creation of a new inline fraction with Alt+=. [Element regressions](tests/element_workflows.cjs)
- Whole-equation arrows are also exercised on adjacent inline formulas, hidden conditional source, long numbered equations and multiline alignments, with Shift selection, tight-punctuation exterior stops, `Home`/`End` at math/reference line edges, `Ctrl+A` body selection, TeX accent deletion, and native character movement after Enter. [Keyboard regressions](tests/atomic_arrows.cjs)
- Add reference searches Crossref without signing in. The online smoke test performs a title search, looks up a known DOI and reads back the BibTeX record from the local project. Classic BibTeX rendering and resolved citations have a separate offline fixture. [Crossref lookup](tests/reference_lookup.cjs) · [BibTeX rendering](tests/latex_authoring.cjs)

- Reopening a citation keeps one editing caret. The browser test adds an uncited BibTeX entry by title, completes a partial citation key, selects a live OpenAlex suggestion, and verifies that the original citation notes and the project bibliography survive the change. Add reference also suggests titles as you type. Recent public searches are cached for the life of the tab. [Citation re-entry](tests/citation_reentry.cjs)
- The boundary suite traverses generated headings, numbering and cross-references, attempts edits on generated text, and checks that nearby source-backed text remains editable. [Caret boundaries](tests/caret_boundaries.cjs)

- Typing `\includegraphics{` in Document or Split can temporarily stop TeX. The browser test checks that previously typeset pages stay visible, completing the filename renders the graphic, and a subsequent successful edit can shorten the document. [Incomplete image commands](tests/incomplete_graphics.cjs)

## Keyboard and page geometry

- The independent keyboard matrix starts with an actual click on each of 14 rendered targets. It exercises Left, Right, Up, Down, Ctrl+Left, Ctrl+Right, Delete, Backspace and backslash in both Document and Split. Targets include a real PNG, the printed command in the Science placeholder, citations, both kinds of references, inline and display math, nested formatting, an escape, punctuation, generated text, a footnote, a list item and a table cell. The checks compare source bytes and visible caret or selection state, then reload the paper. [Keyboard matrix](tests/keyboard_elements.cjs)
- The Springer Results fixture tests clicks 2, 35 and 90 CSS pixels after sentence punctuation, including periods after formatted text, inline math, references, `natbib` citations and commands. Enter above its framed figure must shift the complete frame. A two-column article checks that opening a line in the left column leaves the neighboring text and centered page number in place. [Page hit testing and layout](tests/page_hit_layout.cjs)
- Plain arrows may hold only when they point outward at the first or last navigable position. Up on the first visible row goes to its beginning, and Down on the final row goes to its end. Ctrl+Up and Ctrl+Down move between paragraphs. The reachability test explores pointer and keyboard states in mixed math, citation, reference and generated text, and across four consecutive blank pages with additional empty first and last pages. It measures the visible caret and selection after each press in Document and Split. [Arrow reachability](tests/arrow_reachability.cjs)
- Two Right presses while the destination page is loading must produce two moves. A new click while the keys are pending takes precedence. [Delayed page navigation](tests/arrow_repeat.cjs)
- The wrapping fixture exercises both directions through automatic and explicit hyphenation, each printed alternative of `\discretionary`, and the trailing period in a paper containing only that word. It verifies column-relative vertical movement through four columns on two pages. [Wrapped words and columns](tests/wrapped_columns.cjs)
- The encoded-letter fixture deletes and selects individual letters inside common ligatures, Unicode text, braced and unbraced TeX accents, a stacked accent and letter commands with an argument or space delimiter. Each gesture compares the surrounding source and undoes the edit in Document and Split. [Encoded letter editing](tests/encoded_letters.cjs)
- The matrix covers shared interaction behavior by element family. The command, math, package and template inventories record the separately tested workflows for individual commands.

## Editing a paper across files and packages

- The figure tests paste a clipboard PNG, edit its caption and label, then select the figure by a word that occurs only in the caption. Rename tests start with two numbered figures and existing references. They compare the source and rendered numbers in Document and Split, repeat after reload, and exercise undo and redo across linked source files. [Clipboard and caption search](tests/figure_authoring.cjs) · [Existing references](tests/figure_rename.cjs) · [Linked-source rename](tests/figure_rename_project.cjs)
- The mixed-paper test edits prose outside a formula, changes the formula, selects an included chapter by title, completes a multi-key citation and edits the chapter in Split. It reloads the project and checks the rendered paper and bibliography. [Mixed manuscript](tests/mixed_authoring.cjs)
- Package tests edit actual settings and content and measure their effect on the page or exported PDF. They cover margins and baseline spacing with geometry and setspace, table rules and column widths with booktabs and tabularx, image dimensions with graphicx, PDF link destinations with hyperref, glyph color with xcolor, affiliations with authblk, list markers with enumitem, and rounded quantities with siunitx. [Package editing](tests/package_authoring.cjs)
- Fresh math entry tests click typeset text in the main file and in an included chapter. They verify closing dollar delimiters while typing, inline math inside a text argument, and prose following a display. The long-list reference and citation tests use keyboard selection and wheel scrolling. [Dollar entry](tests/formula_dollars.cjs) · [Reference navigation](tests/label_navigation.cjs) · [Citation navigation](tests/citation_keyboard.cjs)

## Templates and limits

Article, Two-column, Preprint, Beamer, Letter, Optica, Science, Springer, PNAS, MNRAS, Scientific Reports and PLOS ONE each go through New paper, a Split edit inserting `\textit{Quasar}`, rendering, saving and reopening. The templates also exercise `\address`, `\affil`, `\and`, `\bigskip`, `\closing`, `\columnwidth`, `\normalsize`, `\onehalfspacing`, `\opening`, `\parbox`, `\signature`, `\string`, `\textwidth`, `\thanks`, `\titlepage` and `\usetheme`, along with the `letter` environment. These checks cover each shipped template as a whole. [Template tests](tests/template_workflows.cjs)

The inventory covers the named commands, environments, templates and editing routes. TeX supports arbitrary package and user-defined commands. A custom macro is exercised in the multifile fixture. External toolchains such as Biber, shell-escape workflows and XeLaTeX/LuaLaTeX require separate integration tests.

## Reproducing the audit

Point `GOATEX_URL` at a running editor with browser TeX assets, and make the Playwright package and its Chromium installation available to Node. Set `PLAYWRIGHT_MODULE` to an absolute module path if Playwright is installed outside the project. Each suite uses temporary browser storage. Paper lookup tests use the internet. Set `SKIP_ONLINE=1` to run the project-only portion of the citation re-entry suite.

```sh
node tests/command_picker.cjs
node tests/keyboard_elements.cjs
node tests/atomic_arrows.cjs
node tests/arrow_reachability.cjs
node tests/arrow_repeat.cjs
node tests/wrapped_columns.cjs
node tests/encoded_letters.cjs
node tests/page_hit_layout.cjs
node tests/element_workflows.cjs
node tests/math_workflows.cjs
node tests/text_symbol_workflows.cjs
node tests/latex_authoring.cjs
node tests/template_workflows.cjs
node tests/reference_lookup.cjs
node tests/citation_reentry.cjs
node tests/caret_boundaries.cjs
node tests/incomplete_graphics.cjs
node tests/formula_dollars.cjs
node tests/package_authoring.cjs
node tests/mixed_authoring.cjs
node tests/figure_paste.cjs
node tests/figure_authoring.cjs
node tests/figure_rename.cjs
node tests/figure_rename_project.cjs
node tests/live_references.cjs
node tests/label_keyboard.cjs
node tests/label_navigation.cjs
node tests/reference_keys.cjs
node tests/citation_keyboard.cjs
node tests/cut_delimiters.cjs
```

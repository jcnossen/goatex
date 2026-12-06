// templates.js -- the papers "New paper" starts from (localproj.js's dialog): a few general ones
// and a starter set of journals, each a main.tex and, for the journals, a references.bib cited from
// it with the journal's bibliography style.
// A journal whose class comes with TeX Live (REVTeX, IEEEtran, elsarticle) uses it. For the ones
// whose class is only on the publisher's site (Optica, Science, Springer Nature, PNAS) the template
// lays the paper out as the journal's author guidelines ask, on the standard article class, and
// says so in its first lines: their own files are not bundled here.
// LP_TEMPLATES[key] = {label, note, group: 'general' | 'journal', files: {path: text}, hidden}
// (hidden: a template not offered in the dialog. REVTeX, IEEEtran and elsarticle are not in the
// engine's TeX Live tree: the server adds them as a tree of its own, TEXMFLOCAL)

const LP_BIB = String.raw`% references.bib -- the bibliography's entries: cite one with \cite{key}.
% (BibTeX lists only the entries cited, in the journal's style.)

@article{maiman1960,
  author  = {Maiman, Theodore H.},
  title   = {Stimulated optical radiation in ruby},
  journal = {Nature},
  volume  = {187},
  number  = {4736},
  pages   = {493--494},
  year    = {1960},
  doi     = {10.1038/187493a0}
}

@article{shannon1948,
  author  = {Shannon, Claude E.},
  title   = {A mathematical theory of communication},
  journal = {Bell System Technical Journal},
  volume  = {27},
  number  = {3},
  pages   = {379--423},
  year    = {1948},
  doi     = {10.1002/j.1538-7305.1948.tb01338.x}
}

@book{born1999,
  author    = {Born, Max and Wolf, Emil},
  title     = {Principles of Optics},
  edition   = {7th},
  publisher = {Cambridge University Press},
  address   = {Cambridge},
  year      = {1999}
}

@inproceedings{krizhevsky2012,
  author    = {Krizhevsky, Alex and Sutskever, Ilya and Hinton, Geoffrey E.},
  title     = {{ImageNet} classification with deep convolutional neural networks},
  booktitle = {Advances in Neural Information Processing Systems},
  volume    = {25},
  pages     = {1097--1105},
  year      = {2012}
}
`;

// (a figure without an image file: a framed box where the graphic goes)
const LP_FIG = (w) => String.raw`\begin{figure}[htbp]
  \centering
  \fbox{\parbox[c][3cm][c]{0.9` + w + String.raw`}{\centering Figure here (\texttt{\string\includegraphics})}}
  \caption{A caption describing the figure.}
  \label{fig:first}
\end{figure}`;

const LP_TEMPLATES = {
  article: {label: 'Article', note: 'One column, sections, math, a figure and references', group: 'general', files: {'main.tex': String.raw`\documentclass[11pt]{article}
\usepackage{amsmath,amssymb}
\usepackage{graphicx}
\usepackage{hyperref}

\title{Title of the paper}
\author{Your Name}
\date{\today}

\begin{document}
\maketitle

\begin{abstract}
A short summary of the paper.
\end{abstract}

\section{Introduction}
Write here. Edit directly on the page, or switch to Split to see the LaTeX source.
An equation:
\begin{equation}
  E = m c^2 .
  \label{eq:energy}
\end{equation}
Equation~\eqref{eq:energy} is referenced like this.

\section{Method}
More text.

\section{Conclusion}
The end.

\end{document}
`}},
  twocolumn: {label: 'Two-column article', note: 'Conference-style two-column layout', group: 'general', files: {'main.tex': String.raw`\documentclass[10pt,twocolumn]{article}
\usepackage[margin=0.75in]{geometry}
\usepackage{amsmath,amssymb}
\usepackage{graphicx}

\title{Title of the paper}
\author{First Author \and Second Author}
\date{}

\begin{document}
\maketitle

\begin{abstract}
A short summary of the paper.
\end{abstract}

\section{Introduction}
Write here. Text flows from the left column to the right one.

\section{Related work}
More text.

\section{Method}
An equation:
\begin{equation}
  y = W x + b .
\end{equation}

\section{Results}
More text.

\section{Conclusion}
The end.

\end{document}
`}},
  preprint: {label: 'Preprint (arXiv)', note: 'article with author–year citations (natbib) and a bibliography', group: 'general', files: {'main.tex': String.raw`\documentclass[11pt]{article}
\usepackage[a4paper,margin=1in]{geometry}
\usepackage{amsmath,amssymb}
\usepackage{graphicx}
\usepackage{authblk}
\usepackage[round]{natbib}
\usepackage{hyperref}

\title{Title of the preprint}
\author[1]{First Author}
\author[2]{Second Author}
\affil[1]{Department, University, City, Country}
\affil[2]{Institute, City, Country}
\date{\today}

\begin{document}
\maketitle

\begin{abstract}
A short summary of the paper: the question, what was done, and what was found.
\end{abstract}

\section{Introduction}
Cite a paper by its authors, as \citet{shannon1948} did, or in parentheses
\citep{maiman1960,born1999}. The entries are in \texttt{references.bib}.

\section{Method}
An equation:
\begin{equation}
  H = -\sum_i p_i \log_2 p_i .
  \label{eq:entropy}
\end{equation}
Equation~\eqref{eq:entropy} is referenced like this.

` + LP_FIG('\\textwidth') + String.raw`

\section{Results}
Figure~\ref{fig:first} shows the result.

\section{Conclusion}
The end.

\bibliographystyle{plainnat}
\bibliography{references}

\end{document}
`, 'references.bib': LP_BIB}},
  beamer: {label: 'Slides (beamer)', note: 'A presentation with a title slide and frames', group: 'general', files: {'main.tex': String.raw`\documentclass{beamer}
\usetheme{default}

\title{Title of the talk}
\author{Your Name}
\date{\today}

\begin{document}

\begin{frame}
  \titlepage
\end{frame}

\begin{frame}{Outline}
  \begin{itemize}
    \item First point
    \item Second point
    \item Third point
  \end{itemize}
\end{frame}

\begin{frame}{An equation}
  \[ \int_0^1 x^2 \, dx = \frac{1}{3} \]
\end{frame}

\end{document}
`}},
  letter: {label: 'Letter', note: 'A formal letter', group: 'general', files: {'main.tex': String.raw`\documentclass[11pt]{letter}
\signature{Your Name}
\address{Your Street 1 \\ 1234 AB City}

\begin{document}
\begin{letter}{Recipient Name \\ Their Street 2 \\ 5678 CD Town}
\opening{Dear Recipient,}

Write the letter here.

\closing{Kind regards,}
\end{letter}
\end{document}
`}},

  optica: {label: 'Optica journals', note: 'Optics Letters, Optics Express, Optica: numbered references', group: 'journal', files: {'main.tex': String.raw`% A manuscript for Optica Publishing Group's journals (Optics Letters, Optics Express, Optica),
% laid out after their author guidelines on the standard article class. Optica's own LaTeX
% template is not included: some journals ask for it with the final files.
% Two columns, as Optics Letters; Optics Express and Optica are one column: remove "twocolumn".
\documentclass[10pt,twocolumn]{article}
\usepackage[letterpaper,margin=0.75in,columnsep=0.25in]{geometry}
\usepackage{amsmath,amssymb}
\usepackage{graphicx}
\usepackage{authblk}
\usepackage[numbers,sort&compress]{natbib}
\usepackage{hyperref}

\title{Title of the letter}
\author[1]{First Author}
\author[1,2]{Second Author}
\author[2,*]{Third Author}
\affil[1]{Department, University, City, Country}
\affil[2]{Institute, City, Country}
\affil[*]{Corresponding author: name@example.com}
\date{}

\begin{document}
\maketitle

\begin{abstract}
The abstract: a short summary of the work and its result, in one paragraph of up to
100 words for Optics Letters.
\end{abstract}

The first paragraph introduces the problem. Since the first laser \cite{maiman1960},
the textbook treatment of optics \cite{born1999} has grown to cover it. Optics Letters
has no section headings; Optics Express and Optica do.

An equation:
\begin{equation}
  I(z) = I_0 \exp(-\alpha z) .
  \label{eq:beer}
\end{equation}
Equation~\eqref{eq:beer} is referenced like this.

` + LP_FIG('\\columnwidth') + String.raw`

Figure~\ref{fig:first} shows the measured result.

\paragraph{Funding.} Funding agency (grant number).

\paragraph{Acknowledgment.} The people and facilities that helped.

\paragraph{Disclosures.} The authors declare no conflicts of interest.

\paragraph{Data availability.} Data underlying the results presented in this paper are
available from the authors upon reasonable request.

\bibliographystyle{ieeetr}
\bibliography{references}

\end{document}
`, 'references.bib': LP_BIB}},
  science: {label: 'Science', note: 'Science / Science Advances: one column, numbered references and notes', group: 'journal', files: {'main.tex': String.raw`% A research article for Science or Science Advances, laid out after Science's instructions for
% an initial submission on the standard article class (Science's own template files are not
% included). The references and notes are numbered in the order they are cited.
\documentclass[12pt]{article}
\usepackage[letterpaper,margin=1in]{geometry}
\usepackage{amsmath,amssymb}
\usepackage{graphicx}
\usepackage{setspace}
\usepackage[numbers,round,sort&compress]{natbib}
\usepackage{hyperref}
\onehalfspacing

\title{Title of the research article}
\author{First Author$^{1\ast}$, Second Author$^{1}$, Third Author$^{2}$\\[1ex]
  \normalsize $^{1}$Department, University, City, Country.\\
  \normalsize $^{2}$Institute, City, Country.\\
  \normalsize $^\ast$Corresponding author. Email: name@example.com}
\date{}

\begin{document}
\maketitle

\begin{abstract}
The abstract: one paragraph of up to 125 words for a research article, saying what was
done, what was found and why it matters, for a general scientific reader.
\end{abstract}

\paragraph{One-sentence summary:} The result in one sentence.

\bigskip

The main text starts without a heading. Ruby gave the first laser \cite{maiman1960};
the theory of light it builds on is in \cite{born1999}.

\subsection*{A subheading}
An equation:
\begin{equation}
  E = h \nu .
  \label{eq:photon}
\end{equation}
Equation~\eqref{eq:photon} is referenced like this.

` + LP_FIG('\\textwidth') + String.raw`

Figure~\ref{fig:first} shows the result.

\bibliographystyle{ieeetr}
\bibliography{references}

\section*{Acknowledgments}
\paragraph{Funding:} Funding agency (grant number).
\paragraph{Author contributions:} Who did what.
\paragraph{Competing interests:} The authors declare that they have no competing interests.
\paragraph{Data and materials availability:} Where the data and code can be found.

\section*{Supplementary Materials}
Materials and Methods\\
Figs.~S1 to S3\\
References~(5--10)

\end{document}
`, 'references.bib': LP_BIB}},
  aps: {label: 'Physical Review (APS)', note: 'REVTeX 4.2: Physical Review A–X, Physical Review Letters', group: 'journal', files: {'main.tex': String.raw`% A paper for the Physical Review journals with REVTeX 4.2 (APS). For another journal change
% the "prb" option: pra, prc, prd, pre, prapplied, prfluids, prmaterials, prresearch, prx,
% prxquantum, or prl (a Letter: no section headings, an abstract of up to 600 characters).
% "reprint" shows the journal's two-column look; "preprint" is one column, double spaced.
\documentclass[aps,prb,reprint,superscriptaddress,amsmath,amssymb]{revtex4-2}
\usepackage{graphicx}
\usepackage{hyperref}

\begin{document}

\title{Title of the paper}

\author{First Author}
\email{name@example.com}
\affiliation{Department of Physics, University, City, Country}
\author{Second Author}
\affiliation{Institute, City, Country}

\date{\today}

\begin{abstract}
The abstract: what was done and what was found, in one paragraph of up to 500 words.
\end{abstract}

\maketitle

\section{Introduction}
Cite like this \cite{maiman1960,born1999}. The entries are in \texttt{references.bib};
REVTeX picks the APS bibliography style.

An equation:
\begin{equation}
  i\hbar \frac{\partial \psi}{\partial t} = \hat H \psi .
  \label{eq:schrodinger}
\end{equation}
Equation~\eqref{eq:schrodinger} is referenced like this.

` + LP_FIG('\\columnwidth') + String.raw`

\section{Results}
Figure~\ref{fig:first} shows the result.

\begin{acknowledgments}
We thank the people and facilities that helped. This work was supported by a funding
agency (grant number).
\end{acknowledgments}

\bibliography{references}

\end{document}
`, 'references.bib': LP_BIB}},
  aip: {label: 'AIP journals', note: 'REVTeX 4.2: Applied Physics Letters, J. Chem. Phys., J. Appl. Phys.', group: 'journal', files: {'main.tex': String.raw`% A paper for AIP Publishing's journals with REVTeX 4.2. For another journal change the "apl"
% option: jap, jcp, rsi, pof, pop, aipa, cha, jmp.
% "reprint" shows the journal's two-column look; "preprint" is one column, double spaced.
\documentclass[aip,apl,reprint,amsmath,amssymb]{revtex4-2}
\usepackage{graphicx}
\usepackage{hyperref}

\begin{document}

\title{Title of the paper}

\author{First Author}
\email{name@example.com}
\affiliation{Department, University, City, Country}
\author{Second Author}
\affiliation{Institute, City, Country}

\date{\today}

\begin{abstract}
The abstract: what was done and what was found, in one paragraph of up to 250 words.
\end{abstract}

\maketitle

\section{Introduction}
Cite like this \cite{maiman1960,born1999}. The entries are in \texttt{references.bib};
REVTeX picks AIP's bibliography style.

An equation:
\begin{equation}
  n_1 \sin\theta_1 = n_2 \sin\theta_2 .
  \label{eq:snell}
\end{equation}
Equation~\eqref{eq:snell} is referenced like this.

` + LP_FIG('\\columnwidth') + String.raw`

\section{Results}
Figure~\ref{fig:first} shows the result.

\begin{acknowledgments}
This work was supported by a funding agency (grant number).
\end{acknowledgments}

\section*{Author declarations}
\subsection*{Conflict of interest}
The authors have no conflicts to disclose.

\section*{Data availability}
The data that support the findings of this study are available from the corresponding
author upon reasonable request.

\bibliography{references}

\end{document}
`, 'references.bib': LP_BIB}},
  ieee: {label: 'IEEE', note: 'IEEEtran: IEEE Transactions and journals, two columns', group: 'journal', files: {'main.tex': String.raw`% A paper for the IEEE Transactions and journals with IEEEtran. For a conference paper change
% the class option "journal" to "conference".
\documentclass[journal]{IEEEtran}
\usepackage{amsmath,amssymb}
\usepackage{graphicx}
\usepackage{cite}

\begin{document}

\title{Title of the Paper}

\author{First~Author,~\IEEEmembership{Member,~IEEE,}
  and~Second~Author%
\thanks{Manuscript received Month Day, Year. This work was supported by a funding
agency (grant number).}%
\thanks{F. Author and S. Author are with the Department, University, City, Country
(e-mail: name@example.com).}}

\maketitle

\begin{abstract}
The abstract: what was done and what was found, in one paragraph of 150 to 250 words.
\end{abstract}

\begin{IEEEkeywords}
First keyword, second keyword, third keyword.
\end{IEEEkeywords}

\section{Introduction}
\IEEEPARstart{T}{his} paper starts with a large first letter, as IEEE journals do.
Information theory \cite{shannon1948} and deep networks \cite{krizhevsky2012} are
cited like this.

\section{Method}
An equation:
\begin{equation}
  C = B \log_2\left(1 + \frac{S}{N}\right) .
  \label{eq:capacity}
\end{equation}
Equation~\eqref{eq:capacity} is referenced like this.

` + LP_FIG('\\columnwidth') + String.raw`

\section{Results}
Fig.~\ref{fig:first} shows the result.

\section{Conclusion}
The end.

\section*{Acknowledgment}
The authors thank the people and facilities that helped.

\bibliographystyle{IEEEtran}
\bibliography{references}

\end{document}
`, 'references.bib': LP_BIB}},
  elsevier: {label: 'Elsevier', note: 'elsarticle: Elsevier journals, numbered references', group: 'journal', files: {'main.tex': String.raw`% A paper for Elsevier's journals with elsarticle. "preprint" is the submission layout; for the
% journal's look use "final,5p,times,twocolumn" (or 1p, 3p). For author-year citations add the
% class option "authoryear" and use \bibliographystyle{elsarticle-harv}.
\documentclass[preprint,12pt]{elsarticle}
\usepackage{amsmath,amssymb}
\usepackage{graphicx}
\usepackage{hyperref}

\journal{Journal Name}

\begin{document}

\begin{frontmatter}

\title{Title of the paper}

\author[inst1]{First Author\corref{cor1}}
\ead{name@example.com}
\cortext[cor1]{Corresponding author}
\author[inst2]{Second Author}

\affiliation[inst1]{organization={Department, University},
  city={City}, country={Country}}
\affiliation[inst2]{organization={Institute},
  city={City}, country={Country}}

\begin{abstract}
The abstract: what was done and what was found, in one paragraph.
\end{abstract}

\begin{keyword}
first keyword \sep second keyword \sep third keyword
\end{keyword}

\end{frontmatter}

\section{Introduction}
Cite like this \cite{maiman1960,shannon1948}. The entries are in \texttt{references.bib}.

\section{Method}
An equation:
\begin{equation}
  \nabla \cdot \mathbf{E} = \frac{\rho}{\varepsilon_0} .
  \label{eq:gauss}
\end{equation}
Equation~\eqref{eq:gauss} is referenced like this.

` + LP_FIG('\\textwidth') + String.raw`

\section{Results}
Figure~\ref{fig:first} shows the result.

\section{Conclusion}
The end.

\section*{Declaration of competing interest}
The authors declare that they have no known competing financial interests or personal
relationships that could have appeared to influence the work reported in this paper.

\section*{Data availability}
Data will be made available on request.

\bibliographystyle{elsarticle-num}
\bibliography{references}

\end{document}
`, 'references.bib': LP_BIB}},
  mnras: {label: 'Monthly Notices of the Royal Astronomical Society', note: 'MNRAS class, astronomy keywords and author-year citations', group: 'journal', files: {'main.tex': String.raw`% MNRAS manuscript. Author instructions:
% https://academic.oup.com/mnras/pages/General_Instructions
\documentclass[fleqn,usenatbib]{mnras}
\usepackage{graphicx}
\title[Short title]{Title of the paper}
\author[A. Author]{A. Author\\Institution, City, Country}
\date{}
\begin{document}
\maketitle
\begin{abstract}
A short summary of the observations, analysis and principal finding.
\end{abstract}
\begin{keywords}
methods: data analysis -- techniques: photometric
\end{keywords}

\section{Introduction}
Introduce the astronomical question. An example citation is \citet{shannon1948}.

\section{Observations and methods}
Describe the sample, observing conditions and analysis.

\section{Results}
Present the measurements and their uncertainties.

\section{Discussion and conclusions}
Explain what the measurements imply.

\section*{Acknowledgements}
Credit the facilities, funding and contributors.

\section*{Data availability}
Give the archive and persistent identifiers for the observations and code.

\bibliographystyle{mnras}
\bibliography{references}
\end{document}
`, 'references.bib': LP_BIB}},

  scientificreports: {label: 'Scientific Reports', note: 'Article-class manuscript starter with Nature-style references', group: 'journal', files: {'main.tex': String.raw`% GOATeX drafting starter using the standard article class.
% Journal guidance and the recommended Springer Nature submission template:
% https://www.nature.com/srep/author-instructions/submission-guidelines
\documentclass[11pt]{article}
\usepackage{graphicx}
\usepackage[superscript]{cite}
\title{Title of the paper}
\author{A. Author\\Institution, City, Country}
\date{}
\begin{document}
\maketitle
\begin{abstract}
A short summary of the question, approach and main result.
\end{abstract}

\section*{Introduction}
Explain the question and its context. An example citation follows\cite{maiman1960}.

\section*{Results}
Present the findings.

\section*{Discussion}
Explain the implications and limitations.

\section*{Methods}
Describe how the work can be reproduced.

\section*{Data availability}
State where the underlying data can be accessed.

\bibliographystyle{naturemag}
\bibliography{references}

\section*{Author contributions}
Describe each author's contribution.

\section*{Competing interests}
Disclose any competing interests.
\end{document}
`, 'references.bib': LP_BIB}},

  plosone: {label: 'PLOS ONE', note: 'Article-class manuscript starter with numbered lines and Vancouver references', group: 'journal', files: {'main.tex': String.raw`% GOATeX drafting starter using the standard article class.
% For the publisher's submission template and bibliography files, see:
% https://journals.plos.org/plosone/s/latex
\documentclass[12pt]{article}
\usepackage{setspace}
\usepackage{lineno}
\usepackage{graphicx}
\title{Title of the paper}
\author{A. Author\\Institution, City, Country}
\date{}
\begin{document}
\doublespacing
\maketitle
\linenumbers
\begin{abstract}
A short summary of the objective, methods, results and conclusions.
\end{abstract}

\section*{Introduction}
Describe the problem and earlier work \cite{maiman1960}.

\section*{Materials and methods}
Describe the study design, materials and analysis.

\section*{Results}
Report the findings.

\section*{Discussion}
Interpret the findings and their limitations.

\section*{Acknowledgments}
Credit contributors who are not listed as authors.

\bibliographystyle{vancouver}
\bibliography{references}

\section*{Supporting information}
List the titles and captions for accompanying files.
\end{document}
`, 'references.bib': LP_BIB}},

  springer: {label: 'Springer Nature', note: 'Springer Nature journals: one column, declarations, numbered references', group: 'journal', files: {'main.tex': String.raw`% An article for Springer Nature's journals, laid out after their submission guidelines on the
% standard article class (Springer Nature's own LaTeX template is not included). The
% declarations at the end are required by most of their journals.
\documentclass[11pt]{article}
\usepackage[a4paper,margin=1in]{geometry}
\usepackage{amsmath,amssymb}
\usepackage{graphicx}
\usepackage{authblk}
\usepackage[numbers,sort&compress]{natbib}
\usepackage{hyperref}

\title{Title of the article}
\author[1]{First Author\thanks{Corresponding author: name@example.com}}
\author[2]{Second Author}
\affil[1]{Department, University, City, Country}
\affil[2]{Institute, City, Country}
\date{}

\begin{document}
\maketitle

\begin{abstract}
The abstract: the purpose, methods, results and conclusions, in one paragraph of up to
250 words.
\end{abstract}

\noindent\textbf{Keywords:} first keyword, second keyword, third keyword

\section{Introduction}
Cite like this \cite{maiman1960,born1999}. The entries are in \texttt{references.bib}.

\section{Results}
An equation:
\begin{equation}
  \lambda = \frac{h}{p} .
  \label{eq:debroglie}
\end{equation}
Equation~\eqref{eq:debroglie} is referenced like this.

` + LP_FIG('\\textwidth') + String.raw`

Figure~\ref{fig:first} shows the result.

\section{Discussion}
What the result means.

\section{Methods}
How it was done.

\section*{Declarations}
\paragraph{Funding} Funding agency (grant number).
\paragraph{Competing interests} The authors declare no competing interests.
\paragraph{Data availability} Where the data can be found.
\paragraph{Code availability} Where the code can be found.
\paragraph{Author contributions} Who did what.

\bibliographystyle{unsrtnat}
\bibliography{references}

\end{document}
`, 'references.bib': LP_BIB}},
  pnas: {label: 'PNAS', note: 'Proceedings of the National Academy of Sciences: significance statement, numbered references', group: 'journal', files: {'main.tex': String.raw`% A research report for PNAS, laid out after its submission guidelines on the standard article
% class (PNAS's own LaTeX template is not included). PNAS asks for a significance statement
% and puts Materials and Methods after the discussion.
\documentclass[11pt]{article}
\usepackage[letterpaper,margin=1in]{geometry}
\usepackage{amsmath,amssymb}
\usepackage{graphicx}
\usepackage{authblk}
\usepackage{setspace}
\usepackage[numbers,round,sort&compress]{natbib}
\usepackage{hyperref}
\onehalfspacing

\title{Title of the research report}
\author[a,1]{First Author}
\author[b]{Second Author}
\affil[a]{Department, University, City, Country}
\affil[b]{Institute, City, Country}
\affil[1]{To whom correspondence should be addressed. E-mail: name@example.com}
\date{}

\begin{document}
\maketitle

\begin{abstract}
The abstract: what was done and what was found, in one paragraph of up to 250 words.
\end{abstract}

\noindent\textbf{Keywords:} first keyword $|$ second keyword $|$ third keyword

\section*{Significance Statement}
Why the work matters, for a reader outside the field, in up to 120 words.

\section*{Introduction}
Cite like this \cite{maiman1960,shannon1948}. The entries are in \texttt{references.bib}.

\section*{Results}
An equation:
\begin{equation}
  \frac{dN}{dt} = r N \left(1 - \frac{N}{K}\right) .
  \label{eq:logistic}
\end{equation}
Equation~\eqref{eq:logistic} is referenced like this.

` + LP_FIG('\\textwidth') + String.raw`

Figure~\ref{fig:first} shows the result.

\section*{Discussion}
What the result means.

\section*{Materials and Methods}
How it was done.

\paragraph{Data, Materials, and Software Availability.} Where the data can be found.

\paragraph{Acknowledgments.} Funding agency (grant number).

\bibliographystyle{ieeetr}
\bibliography{references}

\end{document}
`, 'references.bib': LP_BIB}},
};

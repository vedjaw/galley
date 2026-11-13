export interface TemplateFile {
  path: string;
  content: string;
}

const escapeTex = (value: string) => value.replace(/([\\{}$&#%_^~])/g, (char) => (char === '\\' ? '\\textbackslash{}' : `\\${char}`));

const article = (title: string, author: string): TemplateFile[] => [
  {
    path: 'main.tex',
    content: String.raw`\documentclass[11pt]{article}
\usepackage[T1]{fontenc}
\usepackage{lmodern}
\usepackage{amsmath,amssymb}
\usepackage{graphicx}
\usepackage[margin=1in]{geometry}
\usepackage[hidelinks]{hyperref}

\title{${escapeTex(title)}}
\author{${escapeTex(author)}}
\date{\today}

\begin{document}
\maketitle

\begin{abstract}
A short summary of the document.
\end{abstract}

\section{Introduction}
Write your introduction here. Cite related work like this~\cite{knuth1984}.

\section{Method}
Equations are numbered automatically:
\begin{equation}
  e^{i\pi} + 1 = 0.
  \label{eq:euler}
\end{equation}
Equation~\eqref{eq:euler} is Euler's identity.

\section{Conclusion}
Summarise your findings.

\bibliographystyle{plain}
\bibliography{references}

\end{document}
`,
  },
  {
    path: 'references.bib',
    content: `@book{knuth1984,
  author    = {Donald E. Knuth},
  title     = {The {\\TeX}book},
  publisher = {Addison-Wesley},
  year      = {1984}
}
`,
  },
];

const blank = (title: string): TemplateFile[] => [
  {
    path: 'main.tex',
    content: String.raw`\documentclass{article}

\title{${escapeTex(title)}}

\begin{document}
\maketitle

\end{document}
`,
  },
];

const beamer = (title: string, author: string): TemplateFile[] => [
  {
    path: 'main.tex',
    content: String.raw`\documentclass{beamer}
\usetheme{Madrid}

\title{${escapeTex(title)}}
\author{${escapeTex(author)}}
\date{\today}

\begin{document}

\begin{frame}
  \titlepage
\end{frame}

\begin{frame}{Outline}
  \begin{itemize}
    \item First point
    \item Second point
  \end{itemize}
\end{frame}

\end{document}
`,
  },
];

export const TEMPLATES: Record<string, { label: string; files: (title: string, author: string) => TemplateFile[] }> = {
  article: { label: 'Article', files: article },
  beamer: { label: 'Presentation (Beamer)', files: beamer },
  blank: { label: 'Blank', files: blank },
};

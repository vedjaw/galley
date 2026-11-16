import { Download, ExternalLink, Maximize2, MessageSquarePlus, ZoomIn, ZoomOut } from 'lucide-react';
import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import type { PdfSelection } from './pdfSelection.ts';
import type { ClickedText, Rect } from './synctex.ts';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

interface Props {
  url: string;
  /** Bumped after every successful compile. */
  version: number;
  hasPdf: boolean;
  busy: boolean;
  emptyMessage: string;
  /** Changing the nonce scrolls to the boxes and flashes them, even when they repeat. */
  highlight: PdfHighlight | null;
  /** A click on a page, in PDF points from the page's top-left corner, with the text under it when there is any. */
  onSyncClick: (page: number, x: number, y: number, clicked: ClickedText | null) => void;
  /** Opens the PDF in a tab of its own. Without it (in that tab) the button is hidden. */
  onPopOut?: () => void;
  /** Starts a comment on text selected in the PDF; without it, selections only copy. */
  onComment?: (selection: PdfSelection) => void;
}

export interface PdfHighlight {
  page: number;
  rects: Rect[];
  nonce: number;
}

interface Slot {
  page: PDFPageProxy;
  element: HTMLDivElement;
  rendered: boolean;
}

const ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

const isWordChar = (char: string | undefined) => Boolean(char && /[\p{L}\p{N}]/u.test(char));

/** The word under a click on the text layer, with the text on either side, for matching against the source. */
function clickedText(event: ReactMouseEvent): ClickedText | null {
  const span = (event.target as HTMLElement).closest('.textLayer span');
  const text = span?.textContent ?? '';
  if (!span || !text) return null;
  let offset = -1;
  const caret = document.caretPositionFromPoint?.(event.clientX, event.clientY);
  if (caret && span.contains(caret.offsetNode)) offset = caret.offset;
  if (offset < 0) {
    const bounds = span.getBoundingClientRect();
    offset = Math.round(((event.clientX - bounds.left) / bounds.width) * text.length);
  }
  let start = Math.max(0, Math.min(offset, text.length));
  let end = start;
  while (start > 0 && isWordChar(text[start - 1])) start -= 1;
  while (end < text.length && isWordChar(text[end])) end += 1;
  // pdf.js often splits a line into several spans, so take a little from the neighbours too.
  const neighbours = (step: 'previousElementSibling' | 'nextElementSibling') => {
    const parts: string[] = [];
    for (let node = span[step]; node && parts.length < 3; node = node[step]) parts.push(node.textContent ?? '');
    return step === 'previousElementSibling' ? parts.reverse().join(' ') : parts.join(' ');
  };
  return {
    word: text.slice(start, end),
    before: `${neighbours('previousElementSibling')} ${text.slice(0, start)}`,
    after: `${text.slice(end)} ${neighbours('nextElementSibling')}`,
  };
}

export function PdfViewer({ url, version, hasPdf, busy, emptyMessage, highlight, onSyncClick, onPopOut, onComment }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  /** Where the Comment button for the current text selection sits, in the scroll area; null without a selection. */
  const [commentButton, setCommentButton] = useState<{ top: number; left: number } | null>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const slotsRef = useRef<Slot[]>([]);
  const scaleRef = useRef(1);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [width, setWidth] = useState(0);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = scrollRef.current!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Re-rendering every page is expensive, so wait for a resize (e.g. dragging the splitter) to settle.
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => setWidth(element.clientWidth), element.clientWidth && width ? 150 : 0);
    });
    observer.observe(element);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!hasPdf) return;
    let cancelled = false;
    const task = pdfjs.getDocument({ url: `${url}?v=${version}`, withCredentials: true });
    task.promise.then(
      (loaded) => {
        if (cancelled) return void loaded.loadingTask.destroy();
        setError('');
        setDoc(loaded);
      },
      (err: Error) => !cancelled && setError(err.message),
    );
    return () => {
      cancelled = true;
    };
  }, [url, version, hasPdf]);

  useEffect(() => () => void doc?.loadingTask.destroy(), [doc]);

  useEffect(() => {
    if (!doc || !width) return;
    let cancelled = false;
    let observer: IntersectionObserver | null = null;
    const scroller = scrollRef.current!;
    const container = pagesRef.current!;
    const maxScroll = scroller.scrollHeight - scroller.clientHeight;
    const position = maxScroll > 0 ? scroller.scrollTop / maxScroll : 0;
    const dpr = window.devicePixelRatio || 1;

    (async () => {
      const pages = await Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)));
      if (cancelled) return;
      const natural = pages[0].getViewport({ scale: 1 }).width;
      const scale = zoom === 'fit' ? Math.max(0.3, (width - 36) / natural) : zoom;

      const renderSlot = async (slot: Slot) => {
        if (slot.rendered) return;
        slot.rendered = true;
        const viewport = slot.page.getViewport({ scale: scale * dpr });
        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = '100%';
        canvas.style.height = '100%';
        try {
          await slot.page.render({ canvas, viewport }).promise;
          if (!cancelled) {
            // Swap only the canvas, so highlight marks on the page survive a (re)render.
            slot.element.querySelector('canvas')?.remove();
            slot.element.prepend(canvas);
          }
        } catch {
          slot.rendered = false;
          return;
        }
        // Invisible text laid over the canvas, so the PDF's text can be selected and copied.
        const text = document.createElement('div');
        text.className = 'textLayer';
        try {
          await new pdfjs.TextLayer({ textContentSource: slot.page.streamTextContent(), container: text, viewport: slot.page.getViewport({ scale }) }).render();
          if (!cancelled) slot.element.querySelector('canvas')?.after(text);
        } catch {
          // The page still shows; only copying from it is unavailable.
        }
      };

      const slots: Slot[] = pages.map((page) => {
        const viewport = page.getViewport({ scale });
        const element = document.createElement('div');
        element.className = 'pdf-page';
        element.style.width = `${viewport.width}px`;
        element.style.height = `${viewport.height}px`;
        // pdf.js sizes and positions the text layer from this.
        element.style.setProperty('--total-scale-factor', String(scale));
        return { page, element, rendered: false };
      });

      // Render the pages around the old scroll position before swapping, so recompiles don't flicker.
      const focus = Math.min(slots.length - 1, Math.floor(position * slots.length));
      await Promise.all(slots.slice(Math.max(0, focus - 1), focus + 2).map(renderSlot));
      if (cancelled) return;
      container.replaceChildren(...slots.map((slot) => slot.element));
      slotsRef.current = slots;
      scaleRef.current = scale;
      scroller.scrollTop = position * (scroller.scrollHeight - scroller.clientHeight);

      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) void renderSlot(slots[Number((entry.target as HTMLElement).dataset.index)]);
          }
        },
        { root: scroller, rootMargin: '800px 0px' },
      );
      slots.forEach((slot, index) => {
        slot.element.dataset.index = String(index);
        observer!.observe(slot.element);
      });
    })();

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [doc, zoom, width]);

  useEffect(() => {
    const slot = highlight && slotsRef.current[highlight.page - 1];
    if (!highlight || !slot || !highlight.rects.length) return;
    const scale = scaleRef.current;
    const marks = highlight.rects.map((rect) => {
      const mark = document.createElement('div');
      mark.className = 'pdf-sync-mark';
      Object.assign(mark.style, { left: `${rect.x * scale}px`, top: `${rect.y * scale}px`, width: `${rect.width * scale}px`, height: `${rect.height * scale}px` });
      return mark;
    });
    slot.element.append(...marks);
    const [first] = highlight.rects;
    const scroller = scrollRef.current!;
    scroller.scrollTo({
      top: slot.element.offsetTop + (first.y + first.height / 2) * scale - scroller.clientHeight / 2,
      left: slot.element.offsetLeft + first.x * scale - 24,
      behavior: 'smooth',
    });
    const timer = setTimeout(() => marks.forEach((mark) => mark.remove()), 1800);
    return () => {
      clearTimeout(timer);
      marks.forEach((mark) => mark.remove());
    };
  }, [highlight]);

  // Selecting text on the pages offers a Comment button just below the end of the selection.
  useEffect(() => {
    if (!onComment) return;
    const place = () => {
      const selection = window.getSelection();
      const pages = pagesRef.current;
      const scroller = scrollRef.current;
      const inPages = selection && !selection.isCollapsed && selection.rangeCount > 0 && pages?.contains(selection.anchorNode);
      const rects = inPages ? selection.getRangeAt(0).getClientRects() : null;
      const end = rects?.[rects.length - 1];
      if (!end || !scroller) return setCommentButton(null);
      const box = scroller.getBoundingClientRect();
      setCommentButton({ top: end.bottom - box.top + scroller.scrollTop + 6, left: Math.max(4, end.right - box.left + scroller.scrollLeft - 60) });
    };
    document.addEventListener('selectionchange', place);
    return () => document.removeEventListener('selectionchange', place);
  }, [onComment]);

  function commentOnSelection() {
    const selection = window.getSelection();
    if (!onComment || !selection || selection.isCollapsed || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    const first = range.getClientRects()[0];
    const container = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
    const page = container?.closest<HTMLElement>('.pdf-page');
    if (!first || !page) return;
    const bounds = page.getBoundingClientRect();
    const scale = scaleRef.current;
    onComment({
      page: Number(page.dataset.index) + 1,
      x: (first.left + 1 - bounds.left) / scale,
      y: (first.top + first.height / 2 - bounds.top) / scale,
      text: selection.toString(),
    });
    selection.removeAllRanges();
    setCommentButton(null);
  }

  const syncClick = (event: ReactMouseEvent) => {
    // Selecting text (a drag or a double-click) is not a request to jump to the source.
    if (event.detail > 1 || !(window.getSelection()?.isCollapsed ?? true)) return;
    const page = (event.target as HTMLElement).closest<HTMLElement>('.pdf-page');
    if (!page) return;
    const bounds = page.getBoundingClientRect();
    const scale = scaleRef.current;
    onSyncClick(Number(page.dataset.index) + 1, (event.clientX - bounds.left) / scale, (event.clientY - bounds.top) / scale, clickedText(event));
  };

  const changeZoom = (direction: 1 | -1) => {
    const current = zoom === 'fit' ? (doc ? (width - 36) / 612 : 1) : zoom;
    const next = direction > 0 ? ZOOM_STEPS.find((step) => step > current + 0.01) : [...ZOOM_STEPS].reverse().find((step) => step < current - 0.01);
    setZoom(next ?? current);
  };

  return (
    <section className="pdf-pane">
      <div className="pane-head">
        <span className="muted">{doc && hasPdf ? `${doc.numPages} page${doc.numPages === 1 ? '' : 's'}` : 'PDF'}</span>
        <div className="spacer" />
        <button className="icon-btn" title="Zoom out" aria-label="Zoom out" onClick={() => changeZoom(-1)} disabled={!doc}>
          <ZoomOut size={15} />
        </button>
        <span className="small muted" style={{ minWidth: 38, textAlign: 'center' }}>
          {zoom === 'fit' ? 'Fit' : `${Math.round(zoom * 100)}%`}
        </span>
        <button className="icon-btn" title="Zoom in" aria-label="Zoom in" onClick={() => changeZoom(1)} disabled={!doc}>
          <ZoomIn size={15} />
        </button>
        <button className="icon-btn" title="Fit width" aria-label="Fit width" onClick={() => setZoom('fit')} disabled={!doc}>
          <Maximize2 size={14} />
        </button>
        {onPopOut && (
          <button className="icon-btn" title="Open in a new tab (clicks there still show the source here)" aria-label="Open the PDF in a new tab" onClick={onPopOut}>
            <ExternalLink size={14} />
          </button>
        )}
        <a className="icon-btn" title="Download PDF" aria-label="Download PDF" href={hasPdf ? url : undefined} download="output.pdf">
          <Download size={14} />
        </a>
      </div>
      <div className="pdf-scroll" ref={scrollRef}>
        {busy && <span className="pdf-busy badge badge-accent">Compiling…</span>}
        {(!hasPdf || error) && <div className="pdf-empty">{error || emptyMessage}</div>}
        <div
          className="pdf-pages"
          ref={pagesRef}
          hidden={!hasPdf || Boolean(error)}
          onClick={syncClick}
          title={onComment ? 'Click to show this spot in the source, or select text to comment on it' : 'Click to show this spot in the source'}
        />
        {commentButton && (
          <button
            className="btn btn-small btn-primary pdf-comment-button"
            style={commentButton}
            // Keeps the selection, which a click would otherwise clear before this runs.
            onMouseDown={(event) => event.preventDefault()}
            onClick={commentOnSelection}
          >
            <MessageSquarePlus size={14} /> Comment
          </button>
        )}
      </div>
    </section>
  );
}

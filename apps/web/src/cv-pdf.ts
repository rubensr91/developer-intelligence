import { CV_MAX_TEXT, extractCvDraft, type CvProfile } from '../../api/src/cv-profile';
import type { PDFDocumentLoadingTask, PDFWorker } from 'pdfjs-dist';

export const CV_MAX_BYTES = 5 * 1024 * 1024;
const MAX_PAGES = 20;
const MAX_MS = 15_000;
const invalid = () => new Error('No se pudo leer un PDF de texto dentro de los límites. Usa la entrada manual.');

/** File bytes remain in this browser; explicitly supply a real same-origin module worker so no fake main-thread fallback is used. */
export async function readCvPdf(file: File, signal?: AbortSignal): Promise<CvProfile> {
  if (file.size < 8 || file.size > CV_MAX_BYTES || !/\.pdf$/i.test(file.name) || (file.type && file.type !== 'application/pdf') || signal?.aborted) throw invalid();
  let worker: Worker | undefined, pdfWorker: PDFWorker | undefined, loading: PDFDocumentLoadingTask | undefined, expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const deadline = new Promise<never>((_, reject) => {
    abort = () => { expired = true; worker?.terminate(); reject(invalid()); };
    timer = setTimeout(abort, MAX_MS);
    signal?.addEventListener('abort', abort, { once: true });
  });
  const extract = async () => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (expired || new TextDecoder().decode(bytes.subarray(0,5)) !== '%PDF-') throw invalid();
    const pdfjs = await import('pdfjs-dist');
    if (expired) throw invalid();
    const workerUrl = new URL('cv-pdf/pdf.worker.min.mjs', document.baseURI);
    if (workerUrl.origin !== location.origin) throw invalid();
    worker = new Worker(workerUrl, { type: 'module', name: 'di-cv-text' });
    pdfWorker = pdfjs.PDFWorker.create({ port: worker, verbosity: 0 });
    loading = pdfjs.getDocument({ data: bytes, worker: pdfWorker, verbosity: 0, stopAtErrors: true,
      disableAutoFetch: true, disableStream: true, disableRange: true, disableFontFace: true, useSystemFonts: false,
      useWorkerFetch: false, useWasm: false, enableXfa: false, maxImageSize: 1, isOffscreenCanvasSupported: false, isImageDecoderSupported: false });
    // Never ask for a PDF password or execute/inspect annotations, scripts, attachments or links.
    loading.onPassword = () => { worker?.terminate(); abort?.(); };
    const pdf = await loading.promise;
    if (expired || pdf.numPages < 1 || pdf.numPages > MAX_PAGES) throw invalid();
    let text = '';
    for (let index = 1; index <= pdf.numPages; index++) {
      if (expired) throw invalid();
      const page = await pdf.getPage(index);
      const reader = page.streamTextContent().getReader();
      try {
        for (;;) {
          const result = await reader.read();
          if (result.done) break;
          for (const item of result.value.items) {
            if ('str' in item) {
              if (text.length + item.str.length + 1 > CV_MAX_TEXT) throw invalid();
              text += item.str + (item.hasEOL ? '\n' : ' ');
            }
          }
        }
      } finally { reader.releaseLock(); }
      page.cleanup();
    }
    return extractCvDraft(text);
  };
  try { return await Promise.race([extract(), deadline]); }
  catch { throw invalid(); }
  finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
    // Don't wait indefinitely for an adversarial PDF or a faulted worker.
    try { if (loading) void loading.destroy().catch(() => undefined); } catch { /* No file detail. */ }
    try { pdfWorker?.destroy(); } catch { /* No file detail. */ }
    worker?.terminate();
  }
}

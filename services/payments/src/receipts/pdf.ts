/**
 * The PDF writer moved to `@finfusion/platform` (`src/documents/pdf.ts`) when the
 * merchant suite's invoices needed it too. Re-exported here so the receipt and
 * statement templates, and their tests, read exactly as before.
 */
export { A4, PdfPage, renderPdf, renderPdfPages, sanitise, widthOf } from '@finfusion/platform';
export type { FontName, PdfMeta } from '@finfusion/platform';

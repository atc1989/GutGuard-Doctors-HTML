// The Clinical Partner briefer (public/Gutguard-Clinical-Partner-Briefer.pdf) ends with a
// "SCAN TO REGISTER" QR. Each partner downloads a copy with their own referral QR over it.

export const BRIEFER_PDF_PATH = "/Gutguard-Clinical-Partner-Briefer.pdf";

// Where the printed QR sits on the last page, in PDF points measured from the page's
// top-left corner. Re-measure these if the Canva file is re-exported with a new layout.
const QR_BOX = { left: 455, top: 711, size: 106 };

/** Returns the briefer with `qrPng` (PNG bytes or a data URL, with its own white margin) over the last page's QR. */
export async function stampBrieferQr(pdf: ArrayBuffer | Uint8Array, qrPng: Uint8Array | string) {
  const { PDFDocument } = await import("pdf-lib");
  const doc = await PDFDocument.load(pdf);
  const page = doc.getPage(doc.getPageCount() - 1);
  const box = page.getMediaBox();
  page.drawImage(await doc.embedPng(qrPng), {
    x: box.x + QR_BOX.left,
    y: box.y + box.height - QR_BOX.top - QR_BOX.size,
    width: QR_BOX.size,
    height: QR_BOX.size,
  });
  return doc.save();
}

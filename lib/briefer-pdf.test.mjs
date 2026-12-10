import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PDFDocument, PDFName } from "pdf-lib";
import { BRIEFER_PDF_PATH, stampBrieferQr } from "./briefer-pdf.ts";

// 1x1 PNG.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
const source = readFileSync(new URL(`../public${BRIEFER_PDF_PATH}`, import.meta.url));
const images = (doc, index) => doc.getPage(index).node.Resources().lookup(PDFName.of("XObject")).keys().length;

const before = await PDFDocument.load(source);
const after = await PDFDocument.load(await stampBrieferQr(source, png));
const last = before.getPageCount() - 1;

assert.equal(after.getPageCount(), before.getPageCount(), "no pages added or lost");
assert.equal(images(after, last), images(before, last) + 1, "the QR is drawn on the last page");
assert.equal(images(after, 0), images(before, 0), "other pages are untouched");

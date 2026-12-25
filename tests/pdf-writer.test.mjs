import assert from "node:assert/strict";
import test from "node:test";

import {
  A4_HEIGHT_PT,
  A4_WIDTH_PT,
  MAX_PDF_IMAGE_BYTES,
  PDF_MAX_PAGE_PT,
  PDF_MIME_TYPE,
  buildPdfBlobFromJpegPages,
  buildPdfFromJpegPages,
  computeA4Placement,
  computeSinglePageSizePt,
  parseJpegInfo,
} from "../src/lib/pdf-writer.js";

function makeMinimalJpeg({ width = 100, height = 80, components = 3, bitsPerComponent = 8 } = {}) {
  // Minimal valid SOI + APP0 + SOF0 + SOS + EOI structure sufficient for JPEG header parsing and PDF embedding tests
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sofLength = 8 + components * 3;
  const sof0 = [
    0xff, 0xc0,
    (sofLength >> 8) & 0xff, sofLength & 0xff,
    bitsPerComponent,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    components,
  ];
  for (let i = 1; i <= components; i += 1) {
    sof0.push(i, 0x11, 0x00);
  }
  const sos = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00];
  return new Uint8Array([0xff, 0xd8, ...app0, ...sof0, ...sos, 0xff, 0xd9]);
}

function assertValidPdfXref(pdfBytes) {
  const latin1 = new TextDecoder("latin1").decode(pdfBytes);
  assert.ok(latin1.startsWith("%PDF-1.4\n"), "PDF must start with %PDF-1.4 header");
  assert.ok(latin1.endsWith("%%EOF\n"), "PDF must end with %%EOF");

  const startXrefMatch = /startxref\n(\d+)\n%%EOF\n$/.exec(latin1);
  assert.ok(startXrefMatch, "PDF must contain startxref offset");
  const xrefOffset = Number(startXrefMatch[1]);
  assert.equal(latin1.slice(xrefOffset, xrefOffset + 5), "xref\n");

  const xrefSection = latin1.slice(xrefOffset);
  const countMatch = /^xref\n0 (\d+)\n/.exec(xrefSection);
  assert.ok(countMatch, "xref header must declare object count");
  const objectCount = Number(countMatch[1]);
  const entryLines = xrefSection
    .split("\n")
    .slice(2, 2 + objectCount);
  assert.equal(entryLines[0], "0000000000 65535 f ");

  for (let id = 1; id < objectCount; id += 1) {
    const entryMatch = /^(\d{10}) 00000 n $/.exec(entryLines[id]);
    assert.ok(entryMatch, `xref entry ${id} must be formatted cleanly`);
    const offset = Number(entryMatch[1]);
    assert.ok(
      latin1.startsWith(`${id} 0 obj\n`, offset),
      `xref offset for object ${id} (${offset}) must point directly to "${id} 0 obj"`,
    );
  }
  return latin1;
}

test("parseJpegInfo extracts dimensions and color space from JPEG headers", () => {
  const rgb = parseJpegInfo(makeMinimalJpeg({ width: 640, height: 480, components: 3 }));
  assert.deepEqual(rgb, {
    width: 640,
    height: 480,
    components: 3,
    bitsPerComponent: 8,
    colorSpace: "/DeviceRGB",
  });

  const gray = parseJpegInfo(makeMinimalJpeg({ width: 32, height: 16, components: 1 }));
  assert.equal(gray.colorSpace, "/DeviceGray");

  assert.throws(
    () => parseJpegInfo(new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
    (error) => error?.code === "IMAGE_ENCODE_FAILED",
  );
  // Reject non-8-bit JPEG (unsupported by PDF 1.4 /DCTDecode)
  assert.throws(
    () => parseJpegInfo(makeMinimalJpeg({ width: 32, height: 32, bitsPerComponent: 12 })),
    (error) => error?.code === "IMAGE_ENCODE_FAILED",
  );
  // Reject lossless SOF3 JPEG (unsupported by PDF /DCTDecode)
  const sof3 = makeMinimalJpeg({ width: 32, height: 32 });
  const sof0Index = sof3.findIndex((byte, index) => byte === 0xff && sof3[index + 1] === 0xc0);
  sof3[sof0Index + 1] = 0xc3;
  assert.throws(
    () => parseJpegInfo(sof3),
    (error) => error?.code === "IMAGE_ENCODE_FAILED",
  );
  // Reject stuffed 0xFF 0x00 outside scan data
  assert.throws(
    () => parseJpegInfo(new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9])),
    (error) => error?.code === "IMAGE_ENCODE_FAILED",
  );
});

test("computeSinglePageSizePt converts 96 DPI pixels to points and clamps above PDF 1.4 limit", () => {
  assert.deepEqual(computeSinglePageSizePt(800, 600), {
    pageWidth: 600,
    pageHeight: 450,
    drawWidth: 600,
    drawHeight: 450,
    x: 0,
    y: 0,
  });

  const clamped = computeSinglePageSizePt(32000, 16000);
  assert.equal(clamped.pageWidth, PDF_MAX_PAGE_PT);
  assert.equal(clamped.pageHeight, PDF_MAX_PAGE_PT / 2);

  // Extreme aspect ratio must never round page height down to zero
  const extremeSingle = computeSinglePageSizePt(10_000_000, 1);
  assert.equal(extremeSingle.pageWidth, PDF_MAX_PAGE_PT);
  assert.ok(extremeSingle.pageHeight >= 0.01);
});

test("computeA4Placement fits images to ISO A4 top-aligned without distortion", () => {
  const exactA4 = computeA4Placement(1000, Math.round(1000 * 297 / 210));
  assert.equal(exactA4.pageWidth, A4_WIDTH_PT);
  assert.equal(exactA4.pageHeight, A4_HEIGHT_PT);
  assert.ok(Math.abs(exactA4.drawWidth - A4_WIDTH_PT) <= 0.5);
  assert.ok(Math.abs(exactA4.drawHeight - A4_HEIGHT_PT) <= 0.5);

  const wide = computeA4Placement(1000, 500);
  assert.equal(wide.drawWidth, A4_WIDTH_PT);
  assert.equal(wide.drawHeight, Math.round((A4_WIDTH_PT / 2) * 100) / 100);
  assert.equal(wide.x, 0);
  assert.equal(wide.y, Math.round((A4_HEIGHT_PT - wide.drawHeight) * 100) / 100);

  const extremeWide = computeA4Placement(10_000_000, 1);
  assert.ok(extremeWide.drawHeight >= 0.01);
  assert.ok(extremeWide.x >= 0 && extremeWide.y >= 0);
});

test("buildPdfFromJpegPages creates a valid single-page image-size PDF", () => {
  const jpegBytes = makeMinimalJpeg({ width: 400, height: 200 });
  const pdfBytes = buildPdfFromJpegPages([
    { jpegBytes, width: 400, height: 200, pageMode: "image-size" },
  ]);
  const text = assertValidPdfXref(pdfBytes);

  assert.match(text, /\/Type \/Pages \/Kids \[3 0 R\] \/Count 1/);
  assert.match(text, /\/MediaBox \[0 0 300 150\]/);
  assert.match(text, /q 300 0 0 150 0 0 cm \/Im1 Do Q/);
  assert.match(text, /\/Width 400 \/Height 200 \/ColorSpace \/DeviceRGB \/BitsPerComponent 8 \/Filter \/DCTDecode/);
});

test("buildPdfBlobFromJpegPages creates a valid multi-page A4 PDF", async () => {
  const a4PxHeight = Math.round(1000 * 297 / 210);
  const page1 = makeMinimalJpeg({ width: 1000, height: a4PxHeight });
  const page2 = makeMinimalJpeg({ width: 1000, height: a4PxHeight });
  const page3 = makeMinimalJpeg({ width: 1000, height: a4PxHeight });

  const blob = buildPdfBlobFromJpegPages([
    { jpegBytes: page1, width: 1000, height: a4PxHeight, pageMode: "a4" },
    { jpegBytes: page2, width: 1000, height: a4PxHeight, pageMode: "a4" },
    { jpegBytes: page3, width: 1000, height: a4PxHeight, pageMode: "a4" },
  ]);
  assert.equal(blob.type, PDF_MIME_TYPE);

  const bytes = new Uint8Array(await blob.arrayBuffer());
  const text = assertValidPdfXref(bytes);
  assert.match(text, /\/Type \/Pages \/Kids \[3 0 R 6 0 R 9 0 R\] \/Count 3/);
  assert.equal((text.match(/\/MediaBox \[0 0 595\.28 841\.89\]/g) || []).length, 3);
  assert.equal((text.match(/\/Filter \/DCTDecode/g) || []).length, 3);
});

test("buildPdfFromJpegPages rejects empty pages and oversized combined payloads", () => {
  assert.throws(
    () => buildPdfFromJpegPages([]),
    (error) => error?.code === "IMAGE_EMPTY",
  );

  const oversizedMock = new Uint8Array(0);
  Object.defineProperty(oversizedMock, "byteLength", { value: MAX_PDF_IMAGE_BYTES + 1 });
  assert.throws(
    () => buildPdfFromJpegPages([{ jpegBytes: oversizedMock }]),
    (error) => error?.code === "IMAGE_TOO_LARGE",
  );
});

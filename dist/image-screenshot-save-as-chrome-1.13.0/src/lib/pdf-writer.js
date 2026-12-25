import { IMAGE_ERROR_CODES, ImageProcessingError } from "./image-encoding.js";

export const PDF_MIME_TYPE = "application/pdf";
export const A4_WIDTH_PT = 595.28;
export const A4_HEIGHT_PT = 841.89;
export const PDF_MAX_PAGE_PT = 14400;
export const CSS_PX_TO_PT = 0.75;
export const MAX_PDF_IMAGE_BYTES = 128 * 1024 * 1024;

const ASCII_ENCODER = new TextEncoder();
const PDF_HEADER = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, // %PDF-1.4\n
  0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a, // binary comment line
]);

// PDF /DCTDecode supports Huffman-coded baseline (SOF0), extended sequential (SOF1), and progressive (SOF2) JPEG frames.
const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2]);

const COLOR_SPACE_BY_COMPONENTS = Object.freeze({
  1: "/DeviceGray",
  3: "/DeviceRGB",
  4: "/DeviceCMYK",
});

export function parseJpegInfo(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 4) {
    throw new ImageProcessingError(
      IMAGE_ERROR_CODES.IMAGE_ENCODE_FAILED,
      "PDF image payload must be a valid JPEG byte sequence.",
    );
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new ImageProcessingError(
      IMAGE_ERROR_CODES.IMAGE_ENCODE_FAILED,
      "PDF image payload is missing the JPEG SOI marker.",
    );
  }

  let offset = 2;
  while (offset < bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      throw new ImageProcessingError(
        IMAGE_ERROR_CODES.IMAGE_ENCODE_FAILED,
        "Malformed JPEG marker stream while building PDF.",
      );
    }

    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) {
      break;
    }

    const marker = bytes[offset];
    offset += 1;

    if (marker === 0x00) {
      throw new ImageProcessingError(
        IMAGE_ERROR_CODES.IMAGE_ENCODE_FAILED,
        "Malformed JPEG stuffed byte outside scan data while building PDF.",
      );
    }

    // Standalone markers without length payload
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      if (marker === 0xd9) {
        break;
      }
      continue;
    }

    if (offset + 2 > bytes.byteLength) {
      break;
    }
    const segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) {
      throw new ImageProcessingError(
        IMAGE_ERROR_CODES.IMAGE_ENCODE_FAILED,
        "Malformed JPEG segment length while building PDF.",
      );
    }

    if (SOF_MARKERS.has(marker)) {
      if (segmentLength < 8) {
        throw new ImageProcessingError(
          IMAGE_ERROR_CODES.IMAGE_ENCODE_FAILED,
          "Truncated JPEG SOF header while building PDF.",
        );
      }
      const bitsPerComponent = bytes[offset + 2];
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      const components = bytes[offset + 7];
      if (
        bitsPerComponent !== 8 ||
        !width ||
        !height ||
        !Object.hasOwn(COLOR_SPACE_BY_COMPONENTS, components)
      ) {
        throw new ImageProcessingError(
          IMAGE_ERROR_CODES.IMAGE_ENCODE_FAILED,
          "Unsupported JPEG bit depth, color space, or dimensions while building PDF.",
        );
      }
      return {
        width,
        height,
        components,
        bitsPerComponent,
        colorSpace: COLOR_SPACE_BY_COMPONENTS[components],
      };
    }

    if (marker === 0xda) {
      break;
    }

    offset += segmentLength;
  }

  throw new ImageProcessingError(
    IMAGE_ERROR_CODES.IMAGE_ENCODE_FAILED,
    "JPEG SOF dimensions could not be found while building PDF.",
  );
}

export function computeSinglePageSizePt(widthPx, heightPx) {
  if (!Number.isFinite(widthPx) || !Number.isFinite(heightPx) || widthPx <= 0 || heightPx <= 0) {
    throw new ImageProcessingError(
      IMAGE_ERROR_CODES.IMAGE_EMPTY,
      "PDF page dimensions must be positive numbers.",
    );
  }

  let widthPt = widthPx * CSS_PX_TO_PT;
  let heightPt = heightPx * CSS_PX_TO_PT;
  const maxEdge = Math.max(widthPt, heightPt);
  if (maxEdge > PDF_MAX_PAGE_PT) {
    const scale = PDF_MAX_PAGE_PT / maxEdge;
    widthPt *= scale;
    heightPt *= scale;
  }

  const pageWidth = Math.max(0.01, roundPt(widthPt));
  const pageHeight = Math.max(0.01, roundPt(heightPt));

  return {
    pageWidth,
    pageHeight,
    drawWidth: pageWidth,
    drawHeight: pageHeight,
    x: 0,
    y: 0,
  };
}

export function computeA4Placement(imageWidth, imageHeight) {
  if (!Number.isFinite(imageWidth) || !Number.isFinite(imageHeight) || imageWidth <= 0 || imageHeight <= 0) {
    throw new ImageProcessingError(
      IMAGE_ERROR_CODES.IMAGE_EMPTY,
      "PDF page dimensions must be positive numbers.",
    );
  }

  const scale = Math.min(A4_WIDTH_PT / imageWidth, A4_HEIGHT_PT / imageHeight);
  const drawWidth = Math.max(0.01, Math.min(A4_WIDTH_PT, roundPt(imageWidth * scale)));
  const drawHeight = Math.max(0.01, Math.min(A4_HEIGHT_PT, roundPt(imageHeight * scale)));
  const x = Math.max(0, roundPt((A4_WIDTH_PT - drawWidth) / 2));
  const y = Math.max(0, roundPt(A4_HEIGHT_PT - drawHeight));

  return {
    pageWidth: A4_WIDTH_PT,
    pageHeight: A4_HEIGHT_PT,
    drawWidth,
    drawHeight,
    x,
    y,
  };
}

function buildPdfChunksFromJpegPages(pages) {
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new ImageProcessingError(
      IMAGE_ERROR_CODES.IMAGE_EMPTY,
      "Cannot create a PDF with no pages.",
    );
  }

  let totalImageBytes = 0;
  const resolvedPages = pages.map((page) => {
    const jpegBytes =
      page?.jpegBytes instanceof Uint8Array
        ? page.jpegBytes
        : page?.jpegBytes instanceof ArrayBuffer
          ? new Uint8Array(page.jpegBytes)
          : null;
    if (!jpegBytes?.byteLength) {
      throw new ImageProcessingError(
        IMAGE_ERROR_CODES.IMAGE_ENCODE_FAILED,
        "PDF page is missing JPEG bytes.",
      );
    }

    totalImageBytes += jpegBytes.byteLength;
    if (totalImageBytes > MAX_PDF_IMAGE_BYTES) {
      throw new ImageProcessingError(
        IMAGE_ERROR_CODES.IMAGE_TOO_LARGE,
        "PDF payload exceeds the maximum safe size.",
      );
    }

    const jpegInfo = parseJpegInfo(jpegBytes);
    const width = Number.isSafeInteger(page.width) && page.width > 0 ? page.width : jpegInfo.width;
    const height = Number.isSafeInteger(page.height) && page.height > 0 ? page.height : jpegInfo.height;
    const layout =
      page.pageMode === "a4"
        ? computeA4Placement(width, height)
        : computeSinglePageSizePt(width, height);

    return {
      jpegBytes,
      jpegInfo,
      layout,
    };
  });

  const chunks = [];
  let byteOffset = 0;
  const pushBytes = (bytes) => {
    chunks.push(bytes);
    byteOffset += bytes.byteLength;
  };
  const pushAscii = (text) => {
    pushBytes(ASCII_ENCODER.encode(text));
  };

  pushBytes(PDF_HEADER);

  const pageCount = resolvedPages.length;
  const totalObjects = 2 + pageCount * 3;
  const objectOffsets = new Array(totalObjects + 1).fill(0);

  const pageRefs = [];
  for (let i = 0; i < pageCount; i += 1) {
    pageRefs.push(`${3 + i * 3} 0 R`);
  }

  // Object 1: Catalog
  objectOffsets[1] = byteOffset;
  pushAscii("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  // Object 2: Pages tree
  objectOffsets[2] = byteOffset;
  pushAscii(`2 0 obj\n<< /Type /Pages /Kids [${pageRefs.join(" ")}] /Count ${pageCount} >>\nendobj\n`);

  for (let i = 0; i < pageCount; i += 1) {
    const { jpegBytes, jpegInfo, layout } = resolvedPages[i];
    const pageObjId = 3 + i * 3;
    const contentObjId = 4 + i * 3;
    const imageObjId = 5 + i * 3;

    const pageWidth = formatPt(layout.pageWidth);
    const pageHeight = formatPt(layout.pageHeight);
    const drawWidth = formatPt(layout.drawWidth);
    const drawHeight = formatPt(layout.drawHeight);
    const drawX = formatPt(layout.x);
    const drawY = formatPt(layout.y);

    // Page object
    objectOffsets[pageObjId] = byteOffset;
    pushAscii(
      `${pageObjId} 0 obj\n` +
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] ` +
      `/Resources << /XObject << /Im1 ${imageObjId} 0 R >> >> ` +
      `/Contents ${contentObjId} 0 R >>\n` +
      `endobj\n`,
    );

    // Content stream object
    const contentStream = `q ${drawWidth} 0 0 ${drawHeight} ${drawX} ${drawY} cm /Im1 Do Q\n`;
    const contentBytes = ASCII_ENCODER.encode(contentStream);
    objectOffsets[contentObjId] = byteOffset;
    pushAscii(`${contentObjId} 0 obj\n<< /Length ${contentBytes.byteLength} >>\nstream\n`);
    pushBytes(contentBytes);
    pushAscii("endstream\nendobj\n");

    // Image XObject (DCTDecode raw JPEG stream)
    objectOffsets[imageObjId] = byteOffset;
    pushAscii(
      `${imageObjId} 0 obj\n` +
      `<< /Type /XObject /Subtype /Image ` +
      `/Width ${jpegInfo.width} /Height ${jpegInfo.height} ` +
      `/ColorSpace ${jpegInfo.colorSpace} /BitsPerComponent ${jpegInfo.bitsPerComponent} ` +
      `/Filter /DCTDecode /Length ${jpegBytes.byteLength} >>\n` +
      `stream\n`,
    );
    pushBytes(jpegBytes);
    pushAscii("\nendstream\nendobj\n");
  }

  // Cross-reference table
  const xrefOffset = byteOffset;
  pushAscii(`xref\n0 ${totalObjects + 1}\n0000000000 65535 f \n`);
  for (let id = 1; id <= totalObjects; id += 1) {
    pushAscii(`${String(objectOffsets[id]).padStart(10, "0")} 00000 n \n`);
  }

  pushAscii(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\n` +
    `startxref\n${xrefOffset}\n%%EOF\n`,
  );

  return { chunks, totalBytes: byteOffset };
}

export function buildPdfFromJpegPages(pages) {
  const { chunks, totalBytes } = buildPdfChunksFromJpegPages(pages);
  const output = new Uint8Array(totalBytes);
  let cursor = 0;
  for (const chunk of chunks) {
    output.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return output;
}

export function buildPdfBlobFromJpegPages(pages) {
  const { chunks } = buildPdfChunksFromJpegPages(pages);
  return new Blob(chunks, { type: PDF_MIME_TYPE });
}

export async function convertJpegBlobToPdfBlob(jpegBlob, options = {}) {
  const jpegBytes = new Uint8Array(await jpegBlob.arrayBuffer());
  return buildPdfBlobFromJpegPages([
    {
      jpegBytes,
      width: options.width,
      height: options.height,
      pageMode: options.pageMode || "image-size",
    },
  ]);
}

function roundPt(value) {
  return Math.round(value * 100) / 100;
}

function formatPt(value) {
  const rounded = roundPt(value);
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/\.?0+$/, "");
}

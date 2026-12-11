/**
 * #1789: structurally complete image bytes for tests — the read tool and
 * `@image` mentions refuse truncated or non-image files (`inspectImage`),
 * so fixtures must be real images. `pad` grows the file without breaking
 * its structure (a PNG ancillary chunk, a JPEG scan, GIF/WebP filler).
 */
import { deflateSync } from "node:zlib";

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(Bun.hash.crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

/** A grayscale 8-bit PNG of `width`×`height`. */
export function pngBytes(width = 1, height = 1, pad = 0): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth; colour type 0, defaults for the rest
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    pngChunk("IHDR", ihdr),
    ...(pad > 0 ? [pngChunk("zpAd", Buffer.alloc(pad, 0x41))] : []),
    pngChunk("IDAT", deflateSync(Buffer.alloc(height * (width + 1)))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A JPEG skeleton: SOI, SOF0 (`width`×`height`), SOS, scan data, EOI. */
export function jpegBytes(width = 1, height = 1, pad = 0): Buffer {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0, 0, 0, 0, 0x01, 0x01, 0x11, 0x00]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, sos, Buffer.alloc(1 + pad, 0x00), Buffer.from([0xff, 0xd9])]);
}

/** The canonical 1×1 GIF89a; `pad` appends zero padding after the trailer. */
export function gifBytes(pad = 0): Buffer {
  return Buffer.concat([Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"), Buffer.alloc(pad)]);
}

/** A 1×1 lossless WebP; `pad` extends the RIFF payload. */
export function webpBytes(pad = 0): Buffer {
  const webp = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
  if (pad === 0) return webp;
  const grown = Buffer.concat([webp, Buffer.alloc(pad, 0x00)]);
  grown.writeUInt32LE(grown.length - 8, 4);
  return grown;
}

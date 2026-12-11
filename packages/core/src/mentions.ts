import { readdir, readFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";

// #488 (vision note 3): file mentions. A user-typed `@path` token stays in
// the message text; the core attaches a snapshot of the file's content (or
// a directory's path listing) as a structured attachment riding the turn.
// `@` is UX sugar, never a bypass: read-permission rules gate every file
// snapshot, and a denied file produces a visible warning — never a silent
// drop and never a turn error.

/** ~200KB cap for text file snapshots; larger files attach truncated. */
export const MENTION_TEXT_CAP = 200 * 1024;
/** Safety cap for directory listings (entries). */
const MENTION_DIR_ENTRY_CAP = 5000;
/** ~5MB cap for image attachments (vision note 4): above it the mention
 * is refused with a visible warning, never a turn error. */
export const IMAGE_MENTION_CAP = 5 * 1024 * 1024;
/** Image formats promoted to image content blocks (vision note 4). */
export const IMAGE_MENTION_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
/** Combined audio/video byte budget per send; base64 is persisted for replay. */
export const MEDIA_MENTION_CAP = 20 * 1024 * 1024;
const MEDIA_MIMES = new Set(["audio/wav", "audio/mpeg", "video/mp4"]);

/** One structured attachment on a `user_message` event (#488). */
export type MentionAttachment =
  | ({ kind: "audio" } | { kind: "video" }) & {
      path: string;
      mime: string;
      /** Immutable native file snapshot, base64-encoded. */
      content: string;
    }
  | {
      kind: "file";
      /** Path as written by the user (cwd-relative when under cwd). */
      path: string;
      /** Detected MIME type (best-effort extension map; binaries included). */
      mime: string;
      /** Content snapshot at send time (text; binaries keep raw bytes as base64). */
      content: string;
      /** True when the content was cut at MENTION_TEXT_CAP. */
      truncated: boolean;
    }
  | {
      kind: "image";
      path: string;
      /** One of IMAGE_MENTION_MIMES (jpg/png/webp/gif). */
      mime: string;
      /** Raw image bytes, base64-encoded. */
      content: string;
      /** Cheaply available pixel dimensions; absent when unknown. */
      width?: number;
      height?: number;
    }
  | {
      kind: "directory";
      path: string;
      /** Recursive listing of relative paths only — no contents. */
      listing: string[];
      /** True when the listing was cut at MENTION_DIR_ENTRY_CAP. */
      truncated: boolean;
    };

/** A visible warning for a mention the core could not attach (#488).
 * Vision note 4 reuses it for over-cap image refusals and unsupported-
 * format notes — visible, never a turn error. */
export interface MentionWarning {
  /** Path as written by the user. */
  path: string;
  /** Human-readable reason, e.g. "denied by rule" / "requires approval". */
  reason: string;
}

export interface ParsedMention {
  /** The raw token as it appears in the text, e.g. `@src/x.ts` or `@"a b.txt"`. */
  token: string;
  /** The path the token refers to (may be relative; resolve against cwd). */
  rawPath: string;
}

export interface ExpandedMention extends ParsedMention {
  /** Absolute path resolved against cwd. */
  absPath: string;
  /** Path relative to cwd when under it, else the absolute path. */
  displayPath: string;
  exists: boolean;
  isDirectory: boolean;
}

export interface ExpandMentionsResult {
  /** The message unchanged — mentions stay in the text (#488 decision). */
  text: string;
  mentions: ExpandedMention[];
}

const UNQUOTED_PATH = /[^\s,;:!)\]]+/;
const LEADING_PUNCT = /[.,;:]+$/;

/**
 * Parses `@path` mention tokens from message text. A token starts at `@`
 * when it begins the text or follows whitespace; paths with spaces use the
 * quoted form `@"my file.txt"`. Mentions stay in the text — the caller
 * decides what to attach (#488).
 */
export function parseMentions(text: string): ParsedMention[] {
  const mentions: ParsedMention[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "@") continue;
    if (i > 0 && !/\s/.test(text[i - 1]!)) continue;
    if (text[i + 1] === '"') {
      const end = text.indexOf('"', i + 2);
      if (end === -1) continue;
      const rawPath = text.slice(i + 2, end);
      if (rawPath) mentions.push({ token: text.slice(i, end + 1), rawPath });
      i = end;
      continue;
    }
    const rest = text.slice(i + 1);
    const m = UNQUOTED_PATH.exec(rest);
    if (!m) continue;
    const rawPath = m[0].replace(LEADING_PUNCT, "");
    if (rawPath) mentions.push({ token: `@${m[0]}`, rawPath });
    i += m[0].length;
  }
  return mentions;
}

/** Resolves parsed mentions against cwd, annotating existence/kind. Duplicates (same resolved path) collapse to the first occurrence. */
export function expandMentions(text: string, cwd: string): ExpandMentionsResult {
  const mentions: ExpandedMention[] = [];
  const seen = new Set<string>();
  for (const { token, rawPath } of parseMentions(text)) {
    const absPath = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
    if (seen.has(absPath)) continue;
    seen.add(absPath);
    let st = null;
    try {
      st = statSync(absPath);
    } catch {
      /* missing: kept, surfaced as a warning by assembly */
    }
    const rel = relative(cwd, absPath);
    mentions.push({
      token,
      rawPath,
      absPath,
      displayPath: rel && !rel.startsWith("..") ? rel : absPath,
      exists: st !== null,
      isDirectory: st?.isDirectory() ?? false,
    });
  }
  return { text, mentions };
}

/** Read-permission seam: "allow" attaches; anything else warns (#488 — @ is sugar, never a bypass). */
export type MentionCanRead = (absPath: string) => boolean;

export interface AssembleMentionsOptions {
  cwd: string;
  canRead?: MentionCanRead;
  /** Snapshot cap override (tests). */
  textCap?: number;
  /** Directory listing cap override (tests). */
  dirCap?: number;
  /** Image byte cap override (tests); default IMAGE_MENTION_CAP. */
  imageCap?: number;
}

export interface AssembleMentionsResult {
  /** The message with mentions left in place (#488 decision). */
  text: string;
  attachments: MentionAttachment[];
  warnings: MentionWarning[];
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
  ".opus": "audio/opus",
  ".weba": "audio/webm",
  ".wma": "audio/x-ms-wma",
  ".m4v": "video/x-m4v",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpeg",
  ".ogv": "video/ogg",
  ".wmv": "video/x-ms-wmv",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".json": "application/json",
  ".csv": "text/csv",
  ".md": "text/markdown",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".js": "text/plain",
  ".jsx": "text/plain",
  ".txt": "text/plain",
};

/** Best-effort MIME from extension; unknown binaries default to application/octet-stream. */
export function mimeForPath(path: string): string {
  return MIME_BY_EXT[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function looksBinary(buf: Buffer): boolean {
  // Null-byte sniff: the cheap and reliable heuristic.
  return buf.subarray(0, 8000).includes(0);
}

/**
 * Assembles structured attachments for the mentions in `text` (#488).
 * Files snapshot their content at send time (text cap ~200KB, binaries
 * attach base64 with a detected mime); directories attach a recursive
 * path listing only. Every file is gated by `canRead` (read-permission
 * rules) — denied paths produce a visible warning, not an attachment.
 * Missing paths warn too. Mentions stay in the message text.
 */
export async function assembleMentions(text: string, options: AssembleMentionsOptions): Promise<AssembleMentionsResult> {
  const { textCap = MENTION_TEXT_CAP, dirCap = MENTION_DIR_ENTRY_CAP } = options;
  const { mentions } = expandMentions(text, options.cwd);
  const attachments: MentionAttachment[] = [];
  const warnings: MentionWarning[] = [];
  let mediaBytes = 0;
  for (const mention of mentions) {
    if (!mention.exists) {
      warnings.push({ path: mention.displayPath, reason: "not found" });
      continue;
    }
    // #488 decision: an in-root directory listing is public metadata (like
    // `ls`) — read rules do NOT gate it. #696: out-of-root directories are
    // the exception — the read tool rejects them outright, so attaching a
    // recursive listing would leak metadata the gate never allows; they
    // warn instead, and fail closed when no `canRead` is supplied at all.
    if (mention.isDirectory) {
      if (mention.displayPath === mention.absPath) {
        warnings.push({ path: mention.displayPath, reason: "directory is outside the project root — listing not attached" });
        continue;
      }
      const { listing, truncated } = await listDirectory(mention.absPath, dirCap);
      attachments.push({ kind: "directory", path: mention.displayPath, listing, truncated });
      continue;
    }
    if (options.canRead && !options.canRead(mention.absPath)) {
      warnings.push({ path: mention.displayPath, reason: "denied by permission rule" });
      continue;
    }
    const mime = mimeForPath(mention.absPath);
    const media = mime.startsWith("audio/") ? "audio" : mime.startsWith("video/") ? "video" : undefined;
    if (media && !MEDIA_MIMES.has(mime)) {
      warnings.push({ path: mention.displayPath, reason: "unsupported media format — attach WAV/MP3 audio or MP4 video; no conversion is performed" });
      continue;
    }
    let buf: Buffer;
    try {
      if (media) {
        const stat = statSync(mention.absPath);
        if (!stat.isFile() || stat.size > MEDIA_MENTION_CAP - mediaBytes) {
          warnings.push({ path: mention.displayPath, reason: "audio/video exceeds the 20MB combined attachment cap or is not a regular file — not attached" });
          continue;
        }
      }
      buf = await readFile(mention.absPath);
    } catch (err) {
      warnings.push({ path: mention.displayPath, reason: `unreadable: ${err instanceof Error ? err.message : String(err)}` });
      continue;
    }
    if (media) {
      if (buf.length > MEDIA_MENTION_CAP - mediaBytes) {
        warnings.push({ path: mention.displayPath, reason: "audio/video exceeds the 20MB combined attachment cap — not attached" });
        continue;
      }
      mediaBytes += buf.length;
      attachments.push({ kind: media, path: mention.displayPath, mime, content: buf.toString("base64") });
      continue;
    }
    if (IMAGE_MENTION_MIMES.has(mime)) {
      if (buf.length > (options.imageCap ?? IMAGE_MENTION_CAP)) {
        warnings.push({
          path: mention.displayPath,
          reason: `image exceeds the ${Math.round((options.imageCap ?? IMAGE_MENTION_CAP) / (1024 * 1024))}MB attachment cap and was not attached`,
        });
        continue;
      }
      const inspected = inspectImage(buf);
      if ("defect" in inspected) {
        warnings.push({ path: mention.displayPath, reason: `${inspected.defect} — not attached` });
        continue;
      }
      attachments.push({
        kind: "image",
        path: mention.displayPath,
        mime: inspected.mime,
        content: buf.toString("base64"),
        ...imageDimensions(buf, inspected.mime),
      });
      continue;
    }
    if (looksBinary(buf)) {
      attachments.push({ kind: "file", path: mention.displayPath, mime, content: buf.toString("base64"), truncated: false });
      continue;
    }
    if (buf.length > textCap) {
      attachments.push({
        kind: "file",
        path: mention.displayPath,
        mime,
        content: `${buf.subarray(0, textCap).toString("utf8")}\n\n[truncated: file exceeds the ${textCap}-byte attachment cap]`,
        truncated: true,
      });
      continue;
    }
    attachments.push({ kind: "file", path: mention.displayPath, mime, content: buf.toString("utf8"), truncated: false });
  }
  return { text, attachments, warnings };
}

/**
 * #1789: the real format of image bytes and whether they are structurally
 * complete — checked before an image becomes a typed part, because a
 * provider that rejects one image rejects every later request that
 * replays it. The format comes from the magic number, not the extension
 * (a misnamed file is sent with its real media type). Completeness is
 * structural and cheap: the PNG chunk walk reaches IEND, the JPEG segments
 * reach a scan followed by EOI, the GIF ends with its trailer, the WebP
 * RIFF size fits the bytes. Pixel data itself is not decoded.
 */
export function inspectImage(buf: Buffer): { mime: string } | { defect: string } {
  const truncated = (format: string) => ({ defect: `image data is incomplete or corrupt (${format})` });
  if (buf.subarray(0, 8).toString("latin1") === "\x89PNG\r\n\x1a\n") {
    let off = 8;
    while (off + 8 <= buf.length) {
      const end = off + 12 + buf.readUInt32BE(off);
      if (end > buf.length) break;
      if (buf.subarray(off + 4, off + 8).toString("latin1") === "IEND") return { mime: "image/png" };
      off = end;
    }
    return truncated("PNG");
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 4 <= buf.length) {
      if (buf[off] !== 0xff) break;
      const marker = buf[off + 1]!;
      if (marker === 0xff) { off++; continue; } // fill byte
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue; } // standalone
      const end = off + 2 + buf.readUInt16BE(off + 2);
      if (end > buf.length) break;
      // The entropy-coded data after the first scan header runs to EOI;
      // an EXIF thumbnail's EOI sits before the scan, so it never counts.
      if (marker === 0xda) return buf.lastIndexOf(Buffer.from([0xff, 0xd9])) >= end ? { mime: "image/jpeg" } : truncated("JPEG");
      off = end;
    }
    return truncated("JPEG");
  }
  const head = buf.subarray(0, 6).toString("latin1");
  if (head === "GIF87a" || head === "GIF89a") {
    let last = buf.length - 1;
    while (last > 6 && buf[last] === 0x00) last--; // zero padding after the trailer
    return buf[last] === 0x3b ? { mime: "image/gif" } : truncated("GIF");
  }
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") {
    return buf.readUInt32LE(4) + 8 <= buf.length ? { mime: "image/webp" } : truncated("WebP");
  }
  return { defect: "file is not a valid PNG, JPEG, WebP or GIF image" };
}

/** Cheap pixel dimensions from the format headers (best-effort; null when
 * unrecognized — never a guess). Covers png, gif, webp (VP8/VP8L/VP8X) and
 * jpeg (SOF scan). Used for previews and fallback chips (vision note 4). */
export function imageDimensions(
  buf: Buffer,
  mime: string,
): { width?: number; height?: number } {
  try {
    if (mime === "image/png" && buf.subarray(0, 8).toString("latin1") === "\x89PNG\r\n\x1a\n") {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (mime === "image/gif" && buf.subarray(0, 6).toString("latin1").startsWith("GIF")) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (mime === "image/webp" && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") {
      const chunk = buf.subarray(12, 16).toString("latin1");
      if (chunk === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === "VP8L") {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
      }
      if (chunk === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    }
    if (mime === "image/jpeg") {
      let off = 2;
      while (off + 9 < buf.length) {
        if (buf[off] !== 0xff) { off++; continue; }
        const marker = buf[off + 1]!;
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
        }
        off += 2 + buf.readUInt16BE(off + 2);
      }
    }
  } catch {
    /* best-effort only */
  }
  return {};
}

async function listDirectory(dir: string, cap: number): Promise<{ listing: string[]; truncated: boolean }> {  const listing: string[] = [];
  const walk = async (current: string, prefix: string): Promise<void> => {
    if (listing.length >= cap) return;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return; // unreadable subtree: skipped, like `ls` would skip it
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (listing.length >= cap) return;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        listing.push(`${rel}/`);
        await walk(join(current, entry.name), rel);
      } else {
        listing.push(rel);
      }
    }
  };
  await walk(dir, "");
  return { listing, truncated: listing.length >= cap };
}

/** Renders one attachment as a provider-facing text block. Image attachments
 * (vision note 4) never render as text: the provider path is a typed image
 * content block (mapped in ai-sdk.ts); this fallback exists only for
 * providers the gate dropped the part for — the universal reference chip
 * (same format as the TUI's imageChip). */
export function renderMentionAttachment(attachment: MentionAttachment): string {
  if (attachment.kind === "audio" || attachment.kind === "video") return `[${attachment.kind}: ${attachment.path}]`;
  if (attachment.kind === "image") {
    const dims = attachment.width && attachment.height ? ` ${attachment.width}x${attachment.height}` : "";
    return `[image: ${attachment.path}${dims}]`;
  }
  if (attachment.kind === "directory") {
    const suffix = attachment.truncated ? `\n[truncated at ${MENTION_DIR_ENTRY_CAP} entries]` : "";
    return `<attachment kind="directory" path="${attachment.path}">\n${attachment.listing.join("\n")}${suffix}\n</attachment>`;
  }
  const binary = attachment.mime !== "application/octet-stream" && !attachment.mime.startsWith("text/");
  const body = binary ? `[base64-encoded ${attachment.mime}] ${attachment.content}` : attachment.content;
  const suffix = attachment.truncated ? "\n[truncated at the attachment cap]" : "";
  return `<attachment kind="file" path="${attachment.path}" mime="${attachment.mime}">\n${body}${suffix}\n</attachment>`;
}

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleMentions,
  expandMentions,
  mimeForPath,
  parseMentions,
  renderMentionAttachment,
  MENTION_TEXT_CAP,
  imageDimensions,
  inspectImage,
} from "../src/mentions";
import { gifBytes, jpegBytes, pngBytes, webpBytes } from "./helpers.images";

function tmpProject(): string {
  return mkdtempSync(join(tmpdir(), "moh-mentions-"));
}

describe("parseMentions", () => {
  test("parses @path at token start, not mid-text", () => {
    const m = parseMentions("look at @src/x.ts please");
    expect(m).toEqual([{ token: "@src/x.ts", rawPath: "src/x.ts" }]);
    expect(parseMentions("email me at bob@example.com")).toEqual([]);
    expect(parseMentions("compact@thing")).toEqual([]);
  });

  test("parses multiple mentions and quoted paths with spaces", () => {
    expect(parseMentions("@a.ts and @b/c.md")).toEqual([
      { token: "@a.ts", rawPath: "a.ts" },
      { token: "@b/c.md", rawPath: "b/c.md" },
    ]);
    expect(parseMentions('see @"my file.txt" now')).toEqual([
      { token: '@"my file.txt"', rawPath: "my file.txt" },
    ]);
  });

  test("trailing punctuation does not join the path", () => {
    expect(parseMentions("check @src/x.ts.")[0]!.rawPath).toBe("src/x.ts");
  });
});

describe("expandMentions", () => {
  test("resolves against cwd, annotates existence and kind, collapses duplicates", () => {
    const dir = tmpProject();
    try {
      writeFileSync(join(dir, "a.ts"), "hello");
      mkdirSync(join(dir, "sub"));
      const { text, mentions } = expandMentions("read @a.ts and @sub and @a.ts", dir);
      expect(text).toBe("read @a.ts and @sub and @a.ts"); // mentions stay in the text
      expect(mentions).toHaveLength(2); // duplicate collapsed
      expect(mentions[0]).toMatchObject({ displayPath: "a.ts", exists: true, isDirectory: false });
      expect(mentions[1]).toMatchObject({ displayPath: "sub", exists: true, isDirectory: true });
      const missing = expandMentions("@nope.ts", dir).mentions[0]!;
      expect(missing.exists).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("assembleMentions", () => {
  test("file: content snapshot at send time; text stays untouched", async () => {
    const dir = tmpProject();
    try {
      writeFileSync(join(dir, "a.ts"), "const x = 1;\n");
      const r = await assembleMentions("explain @a.ts", { cwd: dir });
      expect(r.text).toBe("explain @a.ts");
      expect(r.warnings).toEqual([]);
      expect(r.attachments).toEqual([{ kind: "file", path: "a.ts", mime: "text/plain", content: "const x = 1;\n", truncated: false }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("oversized text file is truncated with a declared marker", async () => {
    const dir = tmpProject();
    try {
      writeFileSync(join(dir, "big.txt"), "x".repeat(MENTION_TEXT_CAP + 10));
      const r = await assembleMentions("@big.txt", { cwd: dir });
      expect(r.attachments[0]!.kind === "file" && r.attachments[0]!.truncated).toBe(true);
      expect(r.attachments[0]!.kind === "file" && r.attachments[0]!.content.endsWith("[truncated: file exceeds the 204800-byte attachment cap]")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("binary file attaches base64 with detected mime", async () => {
    const dir = tmpProject();
    try {
      writeFileSync(join(dir, "img.png"), pngBytes());
      const r = await assembleMentions("@img.png", { cwd: dir });
      // Vision note 4: a png now attaches as a typed image attachment.
      const a = r.attachments[0]!;
      expect(a.kind === "image" && Buffer.from(a.content, "base64").equals(pngBytes())).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("directory: recursive listing of paths only, no contents", async () => {
    const dir = tmpProject();
    try {
      mkdirSync(join(dir, "pkg", "inner"), { recursive: true });
      writeFileSync(join(dir, "pkg", "b.ts"), "secret");
      writeFileSync(join(dir, "pkg", "inner", "c.md"), "secret");
      const r = await assembleMentions("@pkg", { cwd: dir });
      expect(r.attachments[0]).toEqual({
        kind: "directory",
        path: "pkg",
        listing: ["b.ts", "inner/", "inner/c.md"],
        truncated: false,
      });
      const rendered = renderMentionAttachment(r.attachments[0]!);
      expect(rendered).toContain('kind="directory"');
      expect(rendered).not.toContain("secret");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("out-of-root directory mention: warning, no attachment (#696)", async () => {
    const dir = tmpProject();
    const outside = tmpProject();
    try {
      mkdirSync(join(outside, "leak"));
      writeFileSync(join(outside, "leak", "s.ts"), "secret");
      const canRead = (p: string) => !p.startsWith(outside);
      const r = await assembleMentions(`@${join(outside, "leak")}`, { cwd: dir, canRead });
      expect(r.attachments).toEqual([]);
      expect(r.warnings).toHaveLength(1);
      expect(r.warnings[0]!.reason).toContain("outside the project root");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("out-of-root directory mention without canRead fails closed: warning, no attachment (#696)", async () => {
    const dir = tmpProject();
    const outside = tmpProject();
    try {
      mkdirSync(join(outside, "leak"));
      const r = await assembleMentions(`@${join(outside, "leak")}`, { cwd: dir });
      expect(r.attachments).toEqual([]);
      expect(r.warnings).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("directory listing is public metadata: attached even when the dir itself is denied", async () => {
    const dir = tmpProject();
    try {
      mkdirSync(join(dir, "pkg"));
      writeFileSync(join(dir, "pkg", "b.ts"), "secret");
      const r = await assembleMentions("@pkg", {
        cwd: dir,
        canRead: (p) => !p.endsWith("pkg"),
      });
      expect(r.warnings).toEqual([]);
      expect(r.attachments[0]).toMatchObject({ kind: "directory", path: "pkg" });
      // the listing itself stays content-free
      expect(JSON.stringify(r.attachments)).not.toContain("secret");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("denied file: warning, no attachment; missing file warns too", async () => {
    const dir = tmpProject();
    try {
      writeFileSync(join(dir, "open.ts"), "ok");
      writeFileSync(join(dir, "secret.env"), "nope");
      const r = await assembleMentions("@open.ts @secret.env @missing.ts", {
        cwd: dir,
        canRead: (p) => !p.endsWith("secret.env"),
      });
      expect(r.attachments).toHaveLength(1);
      expect(r.warnings).toEqual([
        { path: "secret.env", reason: "denied by permission rule" },
        { path: "missing.ts", reason: "not found" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("mimeForPath maps known extensions and defaults to octet-stream", () => {
    expect(mimeForPath("a.pdf")).toBe("application/pdf");
    expect(mimeForPath("a.PNG")).toBe("image/png");
    expect(mimeForPath("a.weird")).toBe("application/octet-stream");
  });
});

describe("image mentions (vision note 4 / #490)", () => {
  test("png attaches as a typed image with cheap dimensions", async () => {
    const dir = tmpProject();
    try {
      const png = pngBytes(1, 2);
      writeFileSync(join(dir, "pic.png"), png);
      const r = await assembleMentions("look @pic.png", { cwd: dir });
      expect(r.warnings).toEqual([]);
      expect(r.attachments).toHaveLength(1);
      const a = r.attachments[0]!;
      expect(a.kind).toBe("image");
      if (a.kind !== "image") return;
      expect(a.mime).toBe("image/png");
      expect(a.width).toBe(1);
      expect(a.height).toBe(2);
      expect(Buffer.from(a.content, "base64").equals(png)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("over-cap image is refused with a visible warning, not attached", async () => {
    const dir = tmpProject();
    try {
      writeFileSync(join(dir, "big.png"), Buffer.alloc(100, 1));
      const r = await assembleMentions("@big.png", { cwd: dir, imageCap: 10 });
      expect(r.attachments).toEqual([]);
      expect(r.warnings).toEqual([{ path: "big.png", reason: "image exceeds the 0MB attachment cap and was not attached" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("renderMentionAttachment of an image is a reference chip, never base64", async () => {
    const chip = renderMentionAttachment({ kind: "image", path: "pic.png", mime: "image/png", content: "QUJD", width: 3, height: 4 });
    expect(chip).toBe("[image: pic.png 3x4]");
    expect(chip).not.toContain("QUJD");
  });

  test("imageDimensions reads gif and rejects junk", () => {
    const gif = Buffer.alloc(12);
    Buffer.from("GIF89a", "latin1").copy(gif, 0);
    gif.writeUInt16LE(640, 6);
    gif.writeUInt16LE(480, 8);
    expect(imageDimensions(gif, "image/gif")).toEqual({ width: 640, height: 480 });
    expect(imageDimensions(Buffer.alloc(10, 7), "image/png")).toEqual({});
  });
});

describe("inspectImage (#1789)", () => {
  test("complete images report the format from their bytes", () => {
    expect(inspectImage(pngBytes(3, 4))).toEqual({ mime: "image/png" });
    expect(inspectImage(jpegBytes(3, 4))).toEqual({ mime: "image/jpeg" });
    expect(inspectImage(gifBytes())).toEqual({ mime: "image/gif" });
    expect(inspectImage(gifBytes(16))).toEqual({ mime: "image/gif" }); // zero padding after the trailer
    expect(inspectImage(webpBytes())).toEqual({ mime: "image/webp" });
  });

  test("every truncation of each format is refused", () => {
    for (const [format, bytes] of [["PNG", pngBytes(4, 4)], ["JPEG", jpegBytes(4, 4, 8)], ["GIF", gifBytes()], ["WebP", webpBytes()]] as const) {
      // Cut anywhere past the signature: the structure no longer closes.
      for (let cut = 12; cut < bytes.length; cut++) {
        expect(inspectImage(bytes.subarray(0, cut))).toEqual({ defect: `image data is incomplete or corrupt (${format})` });
      }
    }
  });

  test("a JPEG whose only EOI belongs to an EXIF thumbnail is truncated", () => {
    const thumb = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 0x06]), Buffer.from([0xff, 0xd9, 0x00, 0x00])]);
    const full = jpegBytes(2, 2, 4);
    const withThumb = Buffer.concat([full.subarray(0, 2), thumb, full.subarray(2)]);
    expect(inspectImage(withThumb)).toEqual({ mime: "image/jpeg" });
    expect(inspectImage(withThumb.subarray(0, -2))).toEqual({ defect: "image data is incomplete or corrupt (JPEG)" });
  });

  test("bytes that are no supported image are refused", () => {
    expect(inspectImage(Buffer.from("not an image"))).toEqual({ defect: "file is not a valid PNG, JPEG, WebP or GIF image" });
    expect(inspectImage(Buffer.alloc(0))).toEqual({ defect: "file is not a valid PNG, JPEG, WebP or GIF image" });
  });

  test("a truncated @image mention warns and attaches nothing; a misnamed one rides its real type", async () => {
    const dir = tmpProject();
    try {
      writeFileSync(join(dir, "cut.png"), pngBytes(4, 4).subarray(0, 30));
      writeFileSync(join(dir, "photo.png"), jpegBytes(5, 6));
      const r = await assembleMentions("look @cut.png and @photo.png", { cwd: dir });
      expect(r.warnings).toEqual([{ path: "cut.png", reason: "image data is incomplete or corrupt (PNG) — not attached" }]);
      expect(r.attachments).toHaveLength(1);
      expect(r.attachments[0]).toMatchObject({ kind: "image", path: "photo.png", mime: "image/jpeg", width: 5, height: 6 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * File type from the leading bytes, for `get-attachment` file mode. Gmail's
 * mime label is not trusted (it is often `application/octet-stream`).
 *
 * The allowed types equal the tool gateway's binary spill SIGNATURES
 * (`server/src/services/tool-gateway-binary-spill.ts`): a type the gateway does
 * not spill would be withheld, not saved. Plugins cannot import server code, so
 * the table is copied; a server test (`mailbox-file-mode-spill.test.ts`) fails
 * when the two drift. `ftyp` is narrower here: only MP4 video brands.
 */

const latin1 = (bytes: Uint8Array, start: number, end: number) => Buffer.from(bytes.subarray(start, end)).toString("latin1");
const riff = (bytes: Uint8Array, form: string) => latin1(bytes, 0, 4) === "RIFF" && latin1(bytes, 8, 12) === form;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Major brands of MP4 video. HEIC, M4A, MOV (`qt  `) and the rest share the `ftyp` box and are refused. */
export const MP4_VIDEO_BRANDS = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "dash"]);

export interface SniffedType {
  mimeType: string;
  /** Extensions that fit this type, the first one is appended to a name that has none of them. */
  extensions: string[];
}

const TYPES: Array<SniffedType & { matches: (bytes: Uint8Array) => boolean }> = [
  { mimeType: "image/jpeg", extensions: ["jpg", "jpeg"], matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mimeType: "image/png", extensions: ["png"], matches: (b) => PNG.every((byte, i) => b[i] === byte) },
  { mimeType: "image/gif", extensions: ["gif"], matches: (b) => latin1(b, 0, 6) === "GIF87a" || latin1(b, 0, 6) === "GIF89a" },
  { mimeType: "image/webp", extensions: ["webp"], matches: (b) => riff(b, "WEBP") },
  { mimeType: "application/pdf", extensions: ["pdf"], matches: (b) => latin1(b, 0, 5) === "%PDF-" },
  { mimeType: "video/mp4", extensions: ["mp4", "m4v"], matches: (b) => latin1(b, 4, 8) === "ftyp" && MP4_VIDEO_BRANDS.has(latin1(b, 8, 12)) },
  { mimeType: "audio/mpeg", extensions: ["mp3"], matches: (b) => latin1(b, 0, 3) === "ID3" || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0) },
  { mimeType: "audio/ogg", extensions: ["ogg", "oga"], matches: (b) => latin1(b, 0, 4) === "OggS" },
  { mimeType: "audio/wav", extensions: ["wav"], matches: (b) => riff(b, "WAVE") },
];

/** Every mime type file mode accepts. */
export const SNIFF_MIME_TYPES: string[] = TYPES.map((t) => t.mimeType);

export function sniffFileType(bytes: Uint8Array): SniffedType | null {
  const found = TYPES.find((t) => t.matches(bytes));
  return found ? { mimeType: found.mimeType, extensions: found.extensions } : null;
}

/**
 * A name safe to upload: no `/`, `\`, control characters or leading dots, and
 * an extension that fits the sniffed type (appended when missing or wrong).
 */
export function uploadFilename(name: string, type: SniffedType): string {
  const cleaned = name
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f/\\]/g, "")
    .trim()
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 200);
  if (!cleaned) return `attachment.${type.extensions[0]}`;
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(cleaned)?.[1]?.toLowerCase();
  return ext && type.extensions.includes(ext) ? cleaned : `${cleaned}.${type.extensions[0]}`;
}

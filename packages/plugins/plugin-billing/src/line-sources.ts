/**
 * Source files of percentage lines on a sent document: which travel as email attachments and which go as links.
 * The Mailbox's provider refuses a message over 15 MB, so the PDF plus attached sources stay within 14 MB.
 */
export const MAIL_ATTACHMENT_BUDGET_BYTES = 14 * 1024 * 1024;

export interface SourceFile {
  key: string;
  name: string;
  mime: string;
  bytes: number;
}

/** Each distinct file once, in line order. */
export function distinctSourceFiles(lines: Array<{ source_file_key?: string | null; source_file_name?: string | null; source_file_mime?: string | null; source_file_bytes?: number | null }>): SourceFile[] {
  const seen = new Set<string>();
  const out: SourceFile[] = [];
  for (const line of lines) {
    const key = line.source_file_key;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, name: line.source_file_name || "source", mime: line.source_file_mime || "application/octet-stream", bytes: Number(line.source_file_bytes ?? 0) });
  }
  return out;
}

/** After the PDF, files in order while the running total stays within the budget; a file that does not fit is linked instead (later, smaller ones may still attach). */
export function planSourceFiles(files: SourceFile[], pdfBytes: number, budget = MAIL_ATTACHMENT_BUDGET_BYTES): { attach: SourceFile[]; link: SourceFile[] } {
  const attach: SourceFile[] = [];
  const link: SourceFile[] = [];
  let total = pdfBytes;
  for (const file of files) {
    if (total + file.bytes <= budget) {
      attach.push(file);
      total += file.bytes;
    } else link.push(file);
  }
  return { attach, link };
}

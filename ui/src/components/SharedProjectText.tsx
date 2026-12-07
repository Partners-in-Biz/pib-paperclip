// Markdown image or HTML <img>: a partner page never loads host-authored image URLs.
const IMAGE = /!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>/gi;

/** Text of a shared task or comment with embedded images swapped for a placeholder. */
export function SharedProjectText({ text }: { text: string }) {
  const parts: Array<{ kind: "text" | "image"; value: string }> = [];
  let last = 0;
  for (const match of text.matchAll(IMAGE)) {
    const at = match.index ?? 0;
    if (at > last) parts.push({ kind: "text", value: text.slice(last, at) });
    parts.push({ kind: "image", value: match[0] });
    last = at + match[0].length;
  }
  if (last < text.length) parts.push({ kind: "text", value: text.slice(last) });
  return (
    <p className="whitespace-pre-wrap break-words text-sm">
      {parts.map((part, index) =>
        part.kind === "text" ? (
          <span key={index}>{part.value}</span>
        ) : (
          <span
            key={index}
            data-testid="shared-image-placeholder"
            className="mx-1 inline-block rounded border border-border bg-muted px-2 py-0.5 text-xs text-muted-foreground"
          >
            Image not shown
          </span>
        ),
      )}
    </p>
  );
}

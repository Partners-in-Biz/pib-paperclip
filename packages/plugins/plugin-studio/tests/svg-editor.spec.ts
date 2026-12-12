import { describe, expect, it } from "vitest";
import { sanitizeSvg, sniffMime } from "../src/storage.js";
import { cleanClientSvg } from "../src/ui/SvgEditorModal.js";

describe("Studio SVG Layer Editor sanitization", () => {
  it("preserves Nano Banana 3 layered groups, editable text, filters, shadows, reflections and data-URI images", () => {
    const layered = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">',
      '  <defs><filter id="shadow"><feDropShadow dx="4" dy="8" stdDeviation="6" flood-opacity="0.4"/></filter></defs>',
      '  <g id="background"><image href="data:image/png;base64,iVBORw0KGgo=" width="1024" height="1024"/></g>',
      '  <g id="title" filter="url(#shadow)"><text x="120" y="240" fill="#E8491D" font-size="84">PARIS JAZZ 2026</text></g>',
      "</svg>",
    ].join("\n");
    const bytes = Buffer.from(layered, "utf8");
    expect(sniffMime(bytes)).toBe("image/svg+xml");
    const serverClean = Buffer.from(sanitizeSvg(bytes)).toString("utf8");
    expect(serverClean).toContain('id="shadow"');
    expect(serverClean).toContain("feDropShadow");
    expect(serverClean).toContain("data:image/png;base64");
    expect(serverClean).toContain("PARIS JAZZ 2026");
    expect(cleanClientSvg(layered)).toBe(layered);
  });

  it("strips script, foreignObject, inline event handlers and javascript URIs on both server and client", () => {
    const hostile =
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>fetch("x")</script><foreignObject><iframe></iframe></foreignObject><g onclick="x()"><text fill="#111111">Safe</text><a href="javascript:alert(2)">bad</a></g></svg>';
    const serverClean = Buffer.from(sanitizeSvg(Buffer.from(hostile, "utf8"))).toString("utf8");
    const clientClean = cleanClientSvg(hostile);
    for (const out of [serverClean, clientClean]) {
      expect(out).not.toMatch(/<script|foreignObject|onload|onclick|javascript:/i);
      expect(out).toContain("Safe");
    }
  });
});

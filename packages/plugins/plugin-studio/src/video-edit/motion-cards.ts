/**
 * Parametric 1080p SVG Motion Graphics Library (12 agency-grade animated templates, pure & browser-safe).
 * Renders deterministic SVG frames at normalized progress `p` in `[0, 1]` for both 16:9 (1920x1080),
 * 9:16 (1080x1920), 1:1 (1080x1080) and 4:5 (1080x1350), automatically adapting the card bounds when a
 * `facecamSlot` (`right` or `bottom`) is active.
 */
import type { LayoutFont } from "../layout.js";
import { facecamSlotPlacement, resolvePalette, type MotionPalette, type MotionStyle } from "./motion-style.js";
import { SIZES, type SizePreset } from "./timeline.js";

export const MOTION_TEMPLATE_IDS = [
  "hook-stat",
  "comparison-split",
  "process-steps",
  "delegation-tree",
  "funnel-filter",
  "bar-chart",
  "timeline-shift",
  "emphasis-quote",
  "metric-grid",
  "ui-callout",
  "checklist-reveal",
  "hook-banner",
] as const;
export type MotionTemplateId = (typeof MOTION_TEMPLATE_IDS)[number];

export interface MotionTemplateMeta {
  id: MotionTemplateId;
  label: string;
  category: "hook" | "data" | "process" | "compare" | "ui" | "emphasis";
  summary: string;
  defaultDuration: number;
  sampleData: Record<string, unknown>;
}

export const MOTION_TEMPLATES: readonly MotionTemplateMeta[] = [
  {
    id: "hook-stat",
    label: "Animated KPI Counter",
    category: "data",
    summary: "Big animated counter rolling from start to target with eyebrow, title & sub-label.",
    defaultDuration: 4,
    sampleData: { eyebrow: "LAST 30 DAYS", title: "AI-edited content", from: 0, to: 35, suffix: "M", sublabel: "views generated automatically" },
  },
  {
    id: "comparison-split",
    label: "Old vs New Comparison",
    category: "compare",
    summary: "Two-column contrast card comparing manual workflow vs automated system.",
    defaultDuration: 5,
    sampleData: {
      title: "Traditional vs AI editing",
      subtitle: "Turnaround per video",
      leftTitle: "Manual NLE",
      leftItems: ["6-12 hours per edit", "Manual silence trimming", "Custom keyframes by hand"],
      rightTitle: "Agent Studio",
      rightItems: ["Under 2 minutes end-to-end", "Auto bad-take + silence cuts", "50+ brand-matched motion cards"],
    },
  },
  {
    id: "process-steps",
    label: "Step-by-Step Pipeline",
    category: "process",
    summary: "3-5 numbered workflow steps lighting up sequentially with connectors.",
    defaultDuration: 5,
    sampleData: {
      title: "The 4-step AI video loop",
      subtitle: "From raw take to approved post",
      steps: ["Record raw A-roll", "Cut silences & retakes", "Layer brand motion cards", "Run Decisions QA gate"],
    },
  },
  {
    id: "delegation-tree",
    label: "Delegation / Org Tree",
    category: "process",
    summary: "Orchestrator node branching down to 2-5 parallel sub-agents or workstreams.",
    defaultDuration: 4.5,
    sampleData: {
      title: "Delegation structure",
      subtitle: "One orchestrator, parallel sub-agents",
      rootTitle: "Creative Director",
      rootSub: "Style kit + QA",
      children: [
        { title: "Script", sub: "Hook + beats" },
        { title: "Smart Cut", sub: "VAD + retakes" },
        { title: "Motion GFX", sub: "SVG cards" },
        { title: "Audio", sub: "TTS + ducking" },
      ],
    },
  },
  {
    id: "funnel-filter",
    label: "Filtering Funnel",
    category: "data",
    summary: "Animated trapezoid funnel showing dramatic filtering drop-off and kept ratio.",
    defaultDuration: 4.5,
    sampleData: {
      title: "Raw ideas, filtered",
      subtitle: "Automated quality gate",
      topLabel: "Clips scanned",
      topValue: "1,240",
      bottomLabel: "Publish-ready winners",
      bottomValue: "18",
      highlight: "1.4%",
      highlightLabel: "kept",
    },
  },
  {
    id: "bar-chart",
    label: "Animated Bar Chart",
    category: "data",
    summary: "2-5 horizontal bars animating to full width with right-aligned values.",
    defaultDuration: 4.5,
    sampleData: {
      title: "Hours saved per week",
      subtitle: "Per client channel",
      bars: [
        { label: "Rough cutting", value: 8.5, unit: "h" },
        { label: "Motion graphics", value: 11.2, unit: "h" },
        { label: "Captions & audio", value: 4.4, unit: "h" },
        { label: "QA & revisions", value: 3.1, unit: "h" },
      ],
    },
  },
  {
    id: "timeline-shift",
    label: "Timeline Shift",
    category: "process",
    summary: "Horizontal evolution rail with staggered milestone callouts.",
    defaultDuration: 4.5,
    sampleData: {
      title: "Editing changed overnight",
      subtitle: "Cost & speed collapse",
      milestones: [
        { label: "2022", detail: "Manual NLE" },
        { label: "2024", detail: "Auto captions" },
        { label: "2025", detail: "AI B-roll" },
        { label: "Today", detail: "Full agent pipeline" },
      ],
    },
  },
  {
    id: "emphasis-quote",
    label: "Emphasis Statement",
    category: "emphasis",
    summary: "High-impact contrarian statement with accented key phrase.",
    defaultDuration: 3.5,
    sampleData: {
      eyebrow: "CORE PRINCIPLE",
      headline: "Stop hiring more editors.",
      accentLine: "Start building better systems.",
      footer: "Ideation is expensive — selection is cheap.",
    },
  },
  {
    id: "metric-grid",
    label: "2x2 Metric Grid",
    category: "data",
    summary: "4 KPI tiles popping in sequentially with delta badges.",
    defaultDuration: 4.5,
    sampleData: {
      title: "Channel performance",
      subtitle: "Last 30 days",
      metrics: [
        { label: "Total views", value: "35.4M", delta: "+240%" },
        { label: "Avg retention", value: "68%", delta: "+19%" },
        { label: "Render time", value: "52s", delta: "-94%" },
        { label: "Cost / short", value: "$0.35", delta: "-99%" },
      ],
    },
  },
  {
    id: "ui-callout",
    label: "Stylized UI / Prompt Card",
    category: "ui",
    summary: "Minimalist 2D terminal/app card with animated lines and floating badge.",
    defaultDuration: 4.5,
    sampleData: {
      title: "Reusable editing skill",
      subtitle: "Run once, automate forever",
      windowTitle: "pib-video-editor.md",
      badge: "0 CREDITS",
      lines: [
        "1. video-edit-cut-silences (dryRun -> apply)",
        "2. video-edit-transcript -> remove bad takes",
        "3. video-edit-motion-card -> paper + grain",
        "4. studio-qa-asset -> pass (client_ready)",
      ],
    },
  },
  {
    id: "checklist-reveal",
    label: "Animated Checklist",
    category: "process",
    summary: "Staggered checklist rows with animated checkmarks.",
    defaultDuration: 4.5,
    sampleData: {
      title: "Pre-publish quality bar",
      subtitle: "Verified on every render",
      items: [
        "3-second visual pattern interrupt",
        "Bad takes & long pauses removed",
        "Brand kit + -14 LUFS loudness",
        "Gemini Decisions QA passed",
      ],
    },
  },
  {
    id: "hook-banner",
    label: "3-Second Hook Banner",
    category: "hook",
    summary: "Bold kinetic hook card (optional chromaBg for live A-roll overlay).",
    defaultDuration: 3,
    sampleData: {
      pill: "FREE GUIDE",
      headline: "Every agency is charging $5,000 for this",
      subhead: "Our agents render it in 60 seconds",
      chromaBg: false,
    },
  },
] as const;

export const FONT_FAMILY_MAP: Record<LayoutFont, string> = {
  sans: "Inter, system-ui, sans-serif",
  serif: "Lora, Georgia, serif",
  rounded: "Nunito, ui-rounded, sans-serif",
  display: "'Chakra Petch', Inter, sans-serif",
  grotesk: "'Space Grotesk', Inter, sans-serif",
  mono: "'JetBrains Mono', ui-monospace, monospace",
};

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const easeOutCubic = (x: number) => 1 - Math.pow(1 - clamp01(x), 3);
const seg = (p: number, start: number, dur: number) => easeOutCubic((p - start) / Math.max(0.001, dur));
const esc = (s: unknown) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
const str = (v: unknown, fallback: string) => (typeof v === "string" && v.trim() ? v.trim() : fallback);
const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

/** Wraps text into lines of at most `maxChars` without splitting words unless needed. */
function wrapText(text: string, maxChars: number, maxLines = 3): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (cur && next.length > maxChars) {
      lines.push(cur);
      cur = w;
      if (lines.length >= maxLines - 1) break;
    } else {
      cur = next;
    }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines.length ? lines : [""];
}

interface Box { x: number; y: number; w: number; h: number }

function cardBox(size: SizePreset, style: MotionStyle): Box {
  const { width: W, height: H } = SIZES[size];
  const padX = Math.round(W * 0.048);
  const padY = Math.round(H * 0.065);
  const cam = facecamSlotPlacement(size, style.facecamSlot);
  if (!cam) return { x: padX, y: padY, w: W - padX * 2, h: H - padY * 2 };
  if (style.facecamSlot === "right") {
    return { x: padX, y: padY, w: cam.rect.x - padX - Math.round(W * 0.025), h: H - padY * 2 };
  }
  return { x: padX, y: padY, w: W - padX * 2, h: cam.rect.y - padY - Math.round(H * 0.03) };
}

function backgroundSvg(W: number, H: number, pal: MotionPalette, style: MotionStyle, chromaBg: boolean): string {
  if (chromaBg) return `<rect width="${W}" height="${H}" fill="#00FF00"/>`;
  const layers: string[] = [`<rect width="${W}" height="${H}" fill="${pal.bg}"/>`];
  if (style.background === "center-glow") {
    layers.push(`<rect width="${W}" height="${H}" fill="url(#mgCenterGlow)"/>`);
  } else if (style.background === "floor-wash") {
    layers.push(`<rect width="${W}" height="${H}" fill="url(#mgFloorWash)"/>`);
  } else if (style.background === "grain") {
    layers.push(`<rect width="${W}" height="${H}" filter="url(#mgGrain)" opacity="${pal.isDark ? "0.14" : "0.11"}"/>`);
  }
  return layers.join("\n");
}

function cardContainerSvg(box: Box, pal: MotionPalette, style: MotionStyle, p: number): string {
  if (style.card === "no-card") return "";
  const op = seg(p, 0, 0.16);
  const dy = Math.round((1 - op) * 18);
  const r = 28;
  const parts: string[] = [`<g opacity="${op.toFixed(3)}" transform="translate(0,${dy})">`];
  if (style.card === "lifted") {
    parts.push(`<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="${r}" fill="${pal.surface}" stroke="${pal.border}" stroke-width="1.5" filter="url(#mgShadow)"/>`);
  } else if (style.card === "flat") {
    parts.push(`<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="${r}" fill="${pal.surface}" stroke="${pal.border}" stroke-width="1.5"/>`);
  } else if (style.card === "accent-line") {
    parts.push(`<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="${r}" fill="${pal.surface}" stroke="${pal.border}" stroke-width="1.5"/>`);
    parts.push(`<rect x="${box.x}" y="${box.y}" width="${box.w}" height="8" rx="4" fill="${pal.accent}"/>`);
  } else if (style.card === "lit-edge") {
    parts.push(`<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="${r}" fill="${pal.surface}" stroke="url(#mgLitEdge)" stroke-width="3" filter="url(#mgShadow)"/>`);
  }
  parts.push("</g>");
  return parts.join("\n");
}

export interface RenderMotionSvgOptions {
  template: MotionTemplateId;
  style: MotionStyle;
  data?: Record<string, unknown>;
  size?: SizePreset;
  /** Normalized timeline progress 0..1. */
  progress: number;
  /** Optional `@font-face` CSS rules (used by server headless Chromium to load exact bundled TTFs). */
  fontCss?: string;
  /** Show a subtle dashed placeholder box where the PiP facecam sits (useful in Style Lab preview). */
  showFacecamGuide?: boolean;
}

/** Pure deterministic SVG frame generator for any of the 12 templates. */
export function renderMotionSvg(opts: RenderMotionSvgOptions): string {
  const size = opts.size ?? "16:9";
  const { width: W, height: H } = SIZES[size];
  const p = clamp01(opts.progress);
  const style = opts.style;
  const pal = resolvePalette(style);
  const data = opts.data ?? {};
  const isPortrait = H > W;
  const chromaBg = opts.template === "hook-banner" && data.chromaBg === true;
  const hFont = FONT_FAMILY_MAP[style.headingFont] ?? FONT_FAMILY_MAP.display;
  const bFont = FONT_FAMILY_MAP[style.bodyFont] ?? FONT_FAMILY_MAP.sans;
  const box = cardBox(size, style);
  const pad = Math.round(Math.min(box.w, box.h) * 0.08);
  const ix = box.x + pad;
  const iy = box.y + pad;
  const iw = box.w - pad * 2;
  const ih = box.h - pad * 2;
  const titleSize = Math.round(Math.min(iw * 0.056, isPortrait ? 64 : 68));
  const subSize = Math.round(titleSize * 0.44);

  const headerSvg = (title: string, subtitle?: string) => {
    const op = seg(p, 0.04, 0.18);
    const dy = Math.round((1 - op) * 16);
    const lines = wrapText(title, isPortrait ? 24 : 34, 2);
    const tEls = lines.map((l, i) => `<text x="${ix}" y="${iy + titleSize + i * Math.round(titleSize * 1.15)}" font-family="${hFont}" font-size="${titleSize}" font-weight="700" fill="${pal.ink}" letter-spacing="-0.02em">${esc(l)}</text>`).join("\n");
    const subY = iy + titleSize + lines.length * Math.round(titleSize * 1.15) + 8;
    const subEl = subtitle ? `<text x="${ix}" y="${subY}" font-family="${bFont}" font-size="${subSize}" font-weight="500" fill="${pal.muted}">${esc(subtitle)}</text>` : "";
    const bottomY = subY + (subtitle ? subSize + 24 : 12);
    return { svg: `<g opacity="${op.toFixed(3)}" transform="translate(0,${dy})">${tEls}${subEl}</g>`, bottomY };
  };

  let body = "";
  switch (opts.template) {
    case "hook-stat": {
      const eyebrow = str(data.eyebrow, "LAST 30 DAYS");
      const title = str(data.title, "AI-edited content");
      const from = num(data.from, 0);
      const to = num(data.to, 35);
      const suffix = str(data.suffix, "M");
      const sublabel = str(data.sublabel, "views in the last month");
      const hdr = headerSvg(title, eyebrow);
      const countP = seg(p, 0.15, 0.52);
      const val = from + (to - from) * countP;
      const formatted = Number.isInteger(to) && Number.isInteger(from) ? String(Math.round(val)) : val.toFixed(1);
      const bigSize = Math.round(Math.min(iw * 0.22, ih * 0.34, 220));
      const cy = Math.round(hdr.bottomY + (box.y + box.h - pad - hdr.bottomY) * 0.56);
      const barW = Math.round(iw * 0.42 * seg(p, 0.28, 0.32));
      body = `${hdr.svg}
        <text x="${ix}" y="${cy}" font-family="${hFont}" font-size="${bigSize}" font-weight="700" fill="${pal.accent}" letter-spacing="-0.03em">${esc(formatted + suffix)}</text>
        <rect x="${ix}" y="${cy + 24}" width="${barW}" height="10" rx="5" fill="${pal.accent}"/>
        <text x="${ix}" y="${cy + 24 + subSize + 24}" font-family="${bFont}" font-size="${Math.round(subSize * 1.15)}" font-weight="500" fill="${pal.muted}" opacity="${seg(p, 0.3, 0.2).toFixed(3)}">${esc(sublabel)}</text>`;
      break;
    }
    case "comparison-split": {
      const hdr = headerSvg(str(data.title, "Old way vs New way"), str(data.subtitle, ""));
      const leftTitle = str(data.leftTitle, "Manual");
      const rightTitle = str(data.rightTitle, "Automated");
      const leftItems = Array.isArray(data.leftItems) ? data.leftItems.slice(0, 5).map(String) : ["Slow turnaround", "Repetitive cuts", "Inconsistent branding"];
      const rightItems = Array.isArray(data.rightItems) ? data.rightItems.slice(0, 5).map(String) : ["Minutes end-to-end", "Auto cuts & captions", "Locked brand style"];
      const topY = hdr.bottomY + 12;
      const availH = box.y + box.h - pad - topY;
      const gap = 28;
      const cols = isPortrait
        ? [{ x: ix, y: topY, w: iw, h: (availH - gap) / 2 }, { x: ix, y: topY + (availH + gap) / 2, w: iw, h: (availH - gap) / 2 }]
        : [{ x: ix, y: topY, w: (iw - gap) / 2, h: availH }, { x: ix + (iw + gap) / 2, y: topY, w: (iw - gap) / 2, h: availH }];
      const colSvg = (col: Box, label: string, items: string[], isRight: boolean, delay: number) => {
        const op = seg(p, delay, 0.2);
        const itemSize = Math.round(Math.min(subSize * 1.02, col.h / (items.length + 2.4) * 0.45));
        const rowH = Math.round((col.h - 105) / Math.max(1, items.length));
        const rows = items.map((it, idx) => {
          const rop = seg(p, delay + 0.1 + idx * 0.08, 0.16);
          const ry = Math.round(col.y + 92 + idx * rowH);
          const badge = isRight ? "✓" : "✕";
          const bCol = isRight ? pal.accent : pal.muted;
          return `<g opacity="${rop.toFixed(3)}" transform="translate(${Math.round((1 - rop) * 14)},0)">
            <circle cx="${col.x + 40}" cy="${ry - Math.round(itemSize * 0.3)}" r="14" fill="${isRight ? pal.accentSoft : pal.border}"/>
            <text x="${col.x + 40}" y="${ry - Math.round(itemSize * 0.3) + 6}" text-anchor="middle" font-family="${bFont}" font-size="18" font-weight="700" fill="${bCol}">${badge}</text>
            <text x="${col.x + 68}" y="${ry}" font-family="${bFont}" font-size="${itemSize}" font-weight="500" fill="${pal.ink}">${esc(it.slice(0, 44))}</text>
          </g>`;
        }).join("\n");
        return `<g opacity="${op.toFixed(3)}">
          <rect x="${col.x}" y="${col.y}" width="${col.w}" height="${col.h}" rx="20" fill="${isRight ? pal.accentSoft : pal.surfaceAlt}" stroke="${isRight ? pal.accent : pal.border}" stroke-width="${isRight ? 2.5 : 1.5}"/>
          <text x="${col.x + 28}" y="${col.y + 48}" font-family="${hFont}" font-size="${Math.round(subSize * 1.15)}" font-weight="700" fill="${isRight ? pal.accent : pal.muted}">${esc(label)}</text>
          ${rows}
        </g>`;
      };
      body = `${hdr.svg}${colSvg(cols[0]!, leftTitle, leftItems, false, 0.1)}${colSvg(cols[1]!, rightTitle, rightItems, true, 0.22)}`;
      break;
    }
    case "process-steps": {
      const hdr = headerSvg(str(data.title, "How it works"), str(data.subtitle, ""));
      const steps = Array.isArray(data.steps) && data.steps.length ? data.steps.slice(0, 5).map(String) : ["Step one", "Step two", "Step three", "Step four"];
      const topY = hdr.bottomY + 24;
      const availH = box.y + box.h - pad - topY;
      const items = steps.map((step, i) => {
        const sp = seg(p, 0.12 + i * 0.14, 0.18);
        if (isPortrait) {
          const rh = Math.round((availH - (steps.length - 1) * 20) / steps.length);
          const ry = topY + i * (rh + 20);
          return `<g opacity="${sp.toFixed(3)}" transform="translate(0,${Math.round((1 - sp) * 16)})">
            <rect x="${ix}" y="${ry}" width="${iw}" height="${rh}" rx="20" fill="${pal.surfaceAlt}" stroke="${i === steps.length - 1 ? pal.accent : pal.border}" stroke-width="2"/>
            <circle cx="${ix + 46}" cy="${ry + rh / 2}" r="24" fill="${pal.accent}"/>
            <text x="${ix + 46}" y="${ry + rh / 2 + 8}" text-anchor="middle" font-family="${hFont}" font-size="24" font-weight="700" fill="#FFFFFF">${i + 1}</text>
            <text x="${ix + 90}" y="${ry + rh / 2 + 10}" font-family="${hFont}" font-size="${Math.round(subSize * 1.1)}" font-weight="700" fill="${pal.ink}">${esc(step.slice(0, 36))}</text>
          </g>`;
        }
        const gap = 24;
        const cw = Math.round((iw - gap * (steps.length - 1)) / steps.length);
        const cx = ix + i * (cw + gap);
        const ch = Math.min(availH, 320);
        const cy = topY + Math.round((availH - ch) / 2);
        const lines = wrapText(step, 16, 3);
        const arrow = i < steps.length - 1 ? `<line x1="${cx + cw + 4}" y1="${cy + ch / 2}" x2="${cx + cw + gap - 4}" y2="${cy + ch / 2}" stroke="${pal.accent}" stroke-width="3" stroke-linecap="round" opacity="${seg(p, 0.2 + i * 0.14, 0.12).toFixed(3)}"/>` : "";
        return `<g opacity="${sp.toFixed(3)}" transform="translate(0,${Math.round((1 - sp) * 22)})">
          <rect x="${cx}" y="${cy}" width="${cw}" height="${ch}" rx="22" fill="${pal.surfaceAlt}" stroke="${i === steps.length - 1 ? pal.accent : pal.border}" stroke-width="2"/>
          <circle cx="${cx + 42}" cy="${cy + 46}" r="22" fill="${pal.accent}"/>
          <text x="${cx + 42}" y="${cy + 54}" text-anchor="middle" font-family="${hFont}" font-size="22" font-weight="700" fill="#FFFFFF">${i + 1}</text>
          ${lines.map((l, li) => `<text x="${cx + 24}" y="${cy + 116 + li * 36}" font-family="${hFont}" font-size="28" font-weight="700" fill="${pal.ink}">${esc(l)}</text>`).join("")}
        </g>${arrow}`;
      }).join("\n");
      body = `${hdr.svg}${items}`;
      break;
    }
    case "delegation-tree": {
      const hdr = headerSvg(str(data.title, "Delegation structure"), str(data.subtitle, "One orchestrator, parallel sub-agents"));
      const rootTitle = str(data.rootTitle, "Orchestrator");
      const rootSub = str(data.rootSub, "Main agent");
      const rawChildren = Array.isArray(data.children) ? (data.children as Array<Record<string, unknown>>).slice(0, 5) : [
        { title: "Sub-agent 1", sub: "Batch 1" }, { title: "Sub-agent 2", sub: "Batch 2" }, { title: "Sub-agent 3", sub: "Batch 3" }, { title: "Sub-agent 4", sub: "Batch 4" },
      ];
      const topY = hdr.bottomY + 26;
      const availH = box.y + box.h - pad - topY;
      const rw = Math.min(340, Math.round(iw * 0.36));
      const rh = 112;
      const rx = ix + Math.round((iw - rw) / 2);
      const ry = topY + 12;
      const midY = ry + rh + Math.round(availH * 0.16);
      const childY = midY + Math.round(availH * 0.14);
      const childH = Math.min(148, box.y + box.h - pad - childY);
      const gap = 18;
      const cw = Math.round((iw - gap * (rawChildren.length - 1)) / rawChildren.length);
      const rootOp = seg(p, 0.1, 0.18);
      const lineP = seg(p, 0.24, 0.2);
      const firstCx = ix + cw / 2;
      const lastCx = ix + (rawChildren.length - 1) * (cw + gap) + cw / 2;
      const nodes = rawChildren.map((ch, i) => {
        const cx = ix + i * (cw + gap);
        const center = cx + cw / 2;
        const nop = seg(p, 0.34 + i * 0.08, 0.18);
        return `<line x1="${center}" y1="${midY}" x2="${center}" y2="${midY + (childY - midY) * nop}" stroke="${pal.border}" stroke-width="3"/>
          <g opacity="${nop.toFixed(3)}" transform="translate(0,${Math.round((1 - nop) * 18)})">
            <rect x="${cx}" y="${childY}" width="${cw}" height="${childH}" rx="18" fill="${pal.surfaceAlt}" stroke="${pal.border}" stroke-width="2"/>
            <text x="${center}" y="${childY + Math.round(childH * 0.46)}" text-anchor="middle" font-family="${hFont}" font-size="${Math.min(26, Math.round(cw * 0.14))}" font-weight="700" fill="${pal.ink}">${esc(str(ch.title, `Agent ${i + 1}`).slice(0, 18))}</text>
            <text x="${center}" y="${childY + Math.round(childH * 0.72)}" text-anchor="middle" font-family="${bFont}" font-size="${Math.min(20, Math.round(cw * 0.11))}" fill="${pal.muted}">${esc(str(ch.sub, "").slice(0, 22))}</text>
          </g>`;
      }).join("\n");
      body = `${hdr.svg}
        <g opacity="${rootOp.toFixed(3)}">
          <rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" rx="20" fill="${pal.accent}"/>
          <text x="${rx + rw / 2}" y="${ry + 48}" text-anchor="middle" font-family="${hFont}" font-size="30" font-weight="700" fill="#FFFFFF">${esc(rootTitle.slice(0, 22))}</text>
          <text x="${rx + rw / 2}" y="${ry + 82}" text-anchor="middle" font-family="${bFont}" font-size="22" fill="#FFFFFF" opacity="0.88">${esc(rootSub.slice(0, 28))}</text>
        </g>
        <line x1="${rx + rw / 2}" y1="${ry + rh}" x2="${rx + rw / 2}" y2="${ry + rh + (midY - (ry + rh)) * lineP}" stroke="${pal.border}" stroke-width="3"/>
        <line x1="${firstCx}" y1="${midY}" x2="${firstCx + (lastCx - firstCx) * lineP}" y2="${midY}" stroke="${pal.border}" stroke-width="3"/>
        ${nodes}`;
      break;
    }
    case "funnel-filter": {
      const hdr = headerSvg(str(data.title, "Filtered pipeline"), str(data.subtitle, ""));
      const topY = hdr.bottomY + 24;
      const availH = box.y + box.h - pad - topY;
      const cx = ix + Math.round(iw * (isPortrait ? 0.5 : 0.56));
      const fw = Math.round(iw * (isPortrait ? 0.68 : 0.36));
      const fh = Math.round(Math.min(availH * 0.72, 340));
      const fy = topY + Math.round((availH - fh) * 0.35);
      const topW = fw;
      const midW = Math.round(fw * 0.44);
      const botW = Math.round(fw * 0.24);
      const fOp = seg(p, 0.14, 0.25);
      const kOp = seg(p, 0.42, 0.22);
      body = `${hdr.svg}
        <g opacity="${seg(p, 0.12, 0.2).toFixed(3)}">
          <text x="${ix}" y="${fy + 38}" font-family="${bFont}" font-size="${subSize}" fill="${pal.muted}">${esc(str(data.topLabel, "Total inputs"))}</text>
          <text x="${ix}" y="${fy + 38 + Math.round(titleSize * 1.05)}" font-family="${hFont}" font-size="${Math.round(titleSize * 1.1)}" font-weight="700" fill="${pal.ink}">${esc(str(data.topValue, "1,000"))}</text>
          <text x="${ix}" y="${fy + fh - 60}" font-family="${bFont}" font-size="${subSize}" fill="${pal.muted}">${esc(str(data.bottomLabel, "Winners kept"))}</text>
          <text x="${ix}" y="${fy + fh}" font-family="${hFont}" font-size="${Math.round(titleSize * 1.1)}" font-weight="700" fill="${pal.ink}">${esc(str(data.bottomValue, "12"))}</text>
        </g>
        <g opacity="${fOp.toFixed(3)}">
          <polygon points="${cx - topW / 2},${fy} ${cx + topW / 2},${fy} ${cx + midW / 2},${fy + fh * 0.52} ${cx - midW / 2},${fy + fh * 0.52}" fill="${pal.accent}" opacity="0.28"/>
          <polygon points="${cx - midW / 2},${fy + fh * 0.56} ${cx + midW / 2},${fy + fh * 0.56} ${cx + botW / 2},${fy + fh} ${cx - botW / 2},${fy + fh}" fill="${pal.accent}" opacity="0.72"/>
        </g>
        <g opacity="${kOp.toFixed(3)}">
          <line x1="${cx + midW / 2 + 12}" y1="${fy + fh * 0.54}" x2="${cx + topW / 2 + 34}" y2="${fy + fh * 0.54}" stroke="${pal.accent}" stroke-width="3" stroke-dasharray="6 6"/>
          <text x="${cx + topW / 2 + 46}" y="${fy + fh * 0.54 + 14}" font-family="${hFont}" font-size="${Math.round(titleSize * 1.05)}" font-weight="700" fill="${pal.accent}">${esc(str(data.highlight, "1.2%"))}</text>
          <text x="${cx + topW / 2 + 46}" y="${fy + fh * 0.54 + 48}" font-family="${bFont}" font-size="${subSize}" fill="${pal.muted}">${esc(str(data.highlightLabel, "kept"))}</text>
        </g>`;
      break;
    }
    case "bar-chart": {
      const hdr = headerSvg(str(data.title, "Performance breakdown"), str(data.subtitle, ""));
      const rawBars = Array.isArray(data.bars) && data.bars.length
        ? (data.bars as Array<Record<string, unknown>>).slice(0, 6)
        : [{ label: "Alpha", value: 80, unit: "%" }, { label: "Beta", value: 55, unit: "%" }, { label: "Gamma", value: 35, unit: "%" }];
      const maxVal = Math.max(1, ...rawBars.map((b) => num(b.value, 1)));
      const topY = hdr.bottomY + 24;
      const availH = box.y + box.h - pad - topY;
      const rowH = Math.round(availH / rawBars.length);
      const labelW = Math.round(iw * 0.32);
      const barMaxW = iw - labelW - 120;
      const barsSvg = rawBars.map((b, i) => {
        const bp = seg(p, 0.14 + i * 0.11, 0.28);
        const val = num(b.value, 0);
        const bw = Math.max(8, Math.round((val / maxVal) * barMaxW * bp));
        const ry = topY + i * rowH;
        const barH = Math.min(44, Math.round(rowH * 0.45));
        const by = ry + Math.round((rowH - barH) / 2);
        const isTop = val === maxVal;
        return `<g opacity="${seg(p, 0.1 + i * 0.08, 0.16).toFixed(3)}">
          <text x="${ix}" y="${by + barH * 0.72}" font-family="${bFont}" font-size="${Math.round(subSize * 0.95)}" font-weight="600" fill="${pal.ink}">${esc(str(b.label, `Item ${i + 1}`).slice(0, 22))}</text>
          <rect x="${ix + labelW}" y="${by}" width="${barMaxW}" height="${barH}" rx="${Math.round(barH / 2)}" fill="${pal.surfaceAlt}"/>
          <rect x="${ix + labelW}" y="${by}" width="${bw}" height="${barH}" rx="${Math.round(barH / 2)}" fill="${isTop ? pal.accent : pal.ink}" opacity="${isTop ? "1" : "0.75"}"/>
          <text x="${ix + labelW + bw + 16}" y="${by + barH * 0.72}" font-family="${hFont}" font-size="${Math.round(subSize * 0.98)}" font-weight="700" fill="${isTop ? pal.accent : pal.ink}">${esc(`${(val * bp).toFixed(Number.isInteger(val) ? 0 : 1)}${str(b.unit, "")}`)}</text>
        </g>`;
      }).join("\n");
      body = `${hdr.svg}${barsSvg}`;
      break;
    }
    case "timeline-shift": {
      const hdr = headerSvg(str(data.title, "Timeline shift"), str(data.subtitle, ""));
      const msItems = Array.isArray(data.milestones) && data.milestones.length
        ? (data.milestones as Array<Record<string, unknown>>).slice(0, 5)
        : [{ label: "Before", detail: "Manual" }, { label: "Now", detail: "Automated" }];
      const lineY = Math.round(hdr.bottomY + (box.y + box.h - pad - hdr.bottomY) * 0.55);
      const lineP = seg(p, 0.14, 0.45);
      const stepX = msItems.length > 1 ? iw / (msItems.length - 1) : 0;
      const pins = msItems.map((m, i) => {
        const px = Math.round(ix + i * stepX);
        const mp = seg(p, 0.18 + i * 0.14, 0.18);
        const isLast = i === msItems.length - 1;
        return `<g opacity="${mp.toFixed(3)}" transform="translate(0,${Math.round((1 - mp) * 16)})">
          <circle cx="${px}" cy="${lineY}" r="${isLast ? 18 : 12}" fill="${isLast ? pal.accent : pal.surface}" stroke="${isLast ? pal.accent : pal.ink}" stroke-width="4"/>
          <text x="${px}" y="${lineY - 36}" text-anchor="${i === 0 ? "start" : isLast ? "end" : "middle"}" font-family="${hFont}" font-size="${Math.round(subSize * 1.15)}" font-weight="700" fill="${isLast ? pal.accent : pal.ink}">${esc(str(m.label, ""))}</text>
          <text x="${px}" y="${lineY + 48}" text-anchor="${i === 0 ? "start" : isLast ? "end" : "middle"}" font-family="${bFont}" font-size="${Math.round(subSize * 0.92)}" fill="${pal.muted}">${esc(str(m.detail, "").slice(0, 24))}</text>
        </g>`;
      }).join("\n");
      body = `${hdr.svg}
        <line x1="${ix}" y1="${lineY}" x2="${ix + iw}" y2="${lineY}" stroke="${pal.border}" stroke-width="6" stroke-linecap="round"/>
        <line x1="${ix}" y1="${lineY}" x2="${ix + Math.round(iw * lineP)}" y2="${lineY}" stroke="${pal.accent}" stroke-width="6" stroke-linecap="round"/>
        ${pins}`;
      break;
    }
    case "emphasis-quote": {
      const eyebrow = str(data.eyebrow, "KEY INSIGHT");
      const line1 = str(data.headline, "Stop hiring more people.");
      const line2 = str(data.accentLine, "Start building better systems.");
      const footer = str(data.footer, "");
      const qSize = Math.round(Math.min(iw * 0.068, isPortrait ? 64 : 78));
      const cy = box.y + Math.round(box.h * 0.44);
      const l1 = wrapText(line1, isPortrait ? 20 : 28, 2);
      const l2 = wrapText(line2, isPortrait ? 20 : 28, 2);
      body = `
        <text x="${ix}" y="${iy + 36}" font-family="${bFont}" font-size="${Math.round(subSize * 0.85)}" font-weight="700" fill="${pal.accent}" letter-spacing="0.12em" opacity="${seg(p, 0.04, 0.16).toFixed(3)}">${esc(eyebrow.toUpperCase())}</text>
        <g opacity="${seg(p, 0.1, 0.22).toFixed(3)}" transform="translate(0,${Math.round((1 - seg(p, 0.1, 0.22)) * 20)})">
          ${l1.map((l, i) => `<text x="${ix}" y="${cy - 40 + i * Math.round(qSize * 1.15)}" font-family="${hFont}" font-size="${qSize}" font-weight="700" fill="${pal.ink}" letter-spacing="-0.02em">${esc(l)}</text>`).join("")}
        </g>
        <g opacity="${seg(p, 0.3, 0.24).toFixed(3)}" transform="translate(0,${Math.round((1 - seg(p, 0.3, 0.24)) * 20)})">
          ${l2.map((l, i) => `<text x="${ix}" y="${cy + l1.length * Math.round(qSize * 1.15) - 10 + i * Math.round(qSize * 1.15)}" font-family="${hFont}" font-size="${qSize}" font-weight="700" fill="${pal.accent}" letter-spacing="-0.02em">${esc(l)}</text>`).join("")}
        </g>
        ${footer ? `<text x="${ix}" y="${box.y + box.h - pad}" font-family="${bFont}" font-size="${subSize}" fill="${pal.muted}" opacity="${seg(p, 0.5, 0.2).toFixed(3)}">${esc(footer)}</text>` : ""}`;
      break;
    }
    case "metric-grid": {
      const hdr = headerSvg(str(data.title, "Key results"), str(data.subtitle, ""));
      const metrics = Array.isArray(data.metrics) && data.metrics.length
        ? (data.metrics as Array<Record<string, unknown>>).slice(0, 4)
        : [{ label: "Views", value: "35M", delta: "+240%" }, { label: "Speed", value: "52s", delta: "-94%" }];
      const topY = hdr.bottomY + 18;
      const availH = box.y + box.h - pad - topY;
      const cols = 2;
      const rows = Math.ceil(metrics.length / cols);
      const gap = 22;
      const tw = Math.round((iw - gap) / cols);
      const th = Math.round((availH - gap * (rows - 1)) / rows);
      const tiles = metrics.map((m, i) => {
        const c = i % cols;
        const r = Math.floor(i / cols);
        const tx = ix + c * (tw + gap);
        const ty = topY + r * (th + gap);
        const tp = seg(p, 0.12 + i * 0.11, 0.2);
        return `<g opacity="${tp.toFixed(3)}" transform="translate(0,${Math.round((1 - tp) * 18)})">
          <rect x="${tx}" y="${ty}" width="${tw}" height="${th}" rx="20" fill="${pal.surfaceAlt}" stroke="${pal.border}" stroke-width="1.5"/>
          <text x="${tx + 28}" y="${ty + 44}" font-family="${bFont}" font-size="${Math.round(subSize * 0.88)}" font-weight="600" fill="${pal.muted}">${esc(str(m.label, "Metric"))}</text>
          <text x="${tx + 28}" y="${ty + Math.round(th * 0.72)}" font-family="${hFont}" font-size="${Math.round(Math.min(th * 0.36, 74))}" font-weight="700" fill="${pal.ink}">${esc(str(m.value, "0"))}</text>
          ${m.delta ? `<rect x="${tx + tw - 118}" y="${ty + 20}" width="92" height="34" rx="17" fill="${pal.accentSoft}"/><text x="${tx + tw - 72}" y="${ty + 43}" text-anchor="middle" font-family="${hFont}" font-size="18" font-weight="700" fill="${pal.accent}">${esc(str(m.delta, ""))}</text>` : ""}
        </g>`;
      }).join("\n");
      body = `${hdr.svg}${tiles}`;
      break;
    }
    case "ui-callout": {
      const hdr = headerSvg(str(data.title, "Automated workflow"), str(data.subtitle, ""));
      const winTitle = str(data.windowTitle, "workflow.ts");
      const badge = str(data.badge, "LIVE");
      const lines = Array.isArray(data.lines) && data.lines.length ? data.lines.slice(0, 6).map(String) : ["run pipeline()", "verify quality()", "ship asset()"];
      const wy = hdr.bottomY + 18;
      const wh = box.y + box.h - pad - wy;
      const wop = seg(p, 0.12, 0.2);
      const lineStep = Math.min(54, Math.round((wh - 86) / Math.max(1, lines.length)));
      const lineSvg = lines.map((l, i) => {
        const lp = seg(p, 0.24 + i * 0.11, 0.16);
        return `<text x="${ix + 32}" y="${wy + 102 + i * lineStep}" font-family="${FONT_FAMILY_MAP.mono}" font-size="${Math.min(26, Math.round(lineStep * 0.52))}" fill="${pal.ink}" opacity="${lp.toFixed(3)}">${esc(l.slice(0, 56))}</text>`;
      }).join("\n");
      body = `${hdr.svg}
        <g opacity="${wop.toFixed(3)}" transform="translate(0,${Math.round((1 - wop) * 18)})">
          <rect x="${ix}" y="${wy}" width="${iw}" height="${wh}" rx="20" fill="${pal.surfaceAlt}" stroke="${pal.border}" stroke-width="2"/>
          <rect x="${ix}" y="${wy}" width="${iw}" height="52" rx="20" fill="${pal.border}" opacity="0.45"/>
          <circle cx="${ix + 28}" cy="${wy + 26}" r="7" fill="${pal.accent}"/>
          <circle cx="${ix + 50}" cy="${wy + 26}" r="7" fill="${pal.muted}" opacity="0.5"/>
          <circle cx="${ix + 72}" cy="${wy + 26}" r="7" fill="${pal.muted}" opacity="0.35"/>
          <text x="${ix + 96}" y="${wy + 32}" font-family="${FONT_FAMILY_MAP.mono}" font-size="18" fill="${pal.muted}">${esc(winTitle)}</text>
          <rect x="${ix + iw - 142}" y="${wy + 11}" width="122" height="30" rx="15" fill="${pal.accent}"/>
          <text x="${ix + iw - 81}" y="${wy + 32}" text-anchor="middle" font-family="${hFont}" font-size="16" font-weight="700" fill="#FFFFFF">${esc(badge)}</text>
          ${lineSvg}
        </g>`;
      break;
    }
    case "checklist-reveal": {
      const hdr = headerSvg(str(data.title, "Checklist"), str(data.subtitle, ""));
      const items = Array.isArray(data.items) && data.items.length ? data.items.slice(0, 6).map(String) : ["Item one", "Item two", "Item three"];
      const topY = hdr.bottomY + 22;
      const availH = box.y + box.h - pad - topY;
      const rowH = Math.round(availH / items.length);
      const rows = items.map((it, i) => {
        const rp = seg(p, 0.14 + i * 0.13, 0.18);
        const ry = topY + i * rowH;
        const boxH = Math.min(72, rowH - 14);
        return `<g opacity="${rp.toFixed(3)}" transform="translate(${Math.round((1 - rp) * 20)},0)">
          <rect x="${ix}" y="${ry}" width="${iw}" height="${boxH}" rx="16" fill="${pal.surfaceAlt}" stroke="${pal.border}" stroke-width="1.5"/>
          <rect x="${ix + 18}" y="${ry + Math.round((boxH - 36) / 2)}" width="36" height="36" rx="10" fill="${pal.accent}"/>
          <text x="${ix + 36}" y="${ry + Math.round(boxH / 2) + 8}" text-anchor="middle" font-family="${bFont}" font-size="22" font-weight="700" fill="#FFFFFF">✓</text>
          <text x="${ix + 72}" y="${ry + Math.round(boxH / 2) + 10}" font-family="${hFont}" font-size="${Math.min(30, Math.round(boxH * 0.44))}" font-weight="600" fill="${pal.ink}">${esc(it.slice(0, 48))}</text>
        </g>`;
      }).join("\n");
      body = `${hdr.svg}${rows}`;
      break;
    }
    case "hook-banner": {
      const pill = str(data.pill, "WATCH THIS");
      const headline = str(data.headline, "This changed everything");
      const subhead = str(data.subhead, "");
      const hSize = Math.round(Math.min(iw * 0.08, isPortrait ? 72 : 84));
      const lines = wrapText(headline, isPortrait ? 18 : 26, 3);
      const bp = seg(p, 0.05, 0.2);
      const cy = box.y + Math.round(box.h * 0.46);
      const pillW = Math.max(160, pill.length * 16 + 48);
      body = `<g opacity="${bp.toFixed(3)}" transform="translate(0,${Math.round((1 - bp) * 24)})">
        <rect x="${ix}" y="${cy - hSize - 76}" width="${pillW}" height="46" rx="23" fill="${pal.accent}"/>
        <text x="${ix + pillW / 2}" y="${cy - hSize - 46}" text-anchor="middle" font-family="${hFont}" font-size="22" font-weight="700" fill="#FFFFFF" letter-spacing="0.08em">${esc(pill.toUpperCase())}</text>
        ${lines.map((l, i) => `<text x="${ix}" y="${cy + i * Math.round(hSize * 1.15)}" font-family="${hFont}" font-size="${hSize}" font-weight="700" fill="${pal.ink}" letter-spacing="-0.025em">${esc(l)}</text>`).join("")}
        ${subhead ? `<text x="${ix}" y="${cy + lines.length * Math.round(hSize * 1.15) + 18}" font-family="${bFont}" font-size="${Math.round(subSize * 1.15)}" fill="${pal.muted}" opacity="${seg(p, 0.25, 0.2).toFixed(3)}">${esc(subhead)}</text>` : ""}
      </g>`;
      break;
    }
  }

  const cam = opts.showFacecamGuide ? facecamSlotPlacement(size, style.facecamSlot) : null;
  const camGuide = cam
    ? `<g opacity="0.85">
        <rect x="${cam.rect.x}" y="${cam.rect.y}" width="${cam.rect.width}" height="${cam.rect.height}" rx="22" fill="${pal.surfaceAlt}" stroke="${pal.accent}" stroke-width="3" stroke-dasharray="10 8"/>
        <text x="${cam.rect.x + cam.rect.width / 2}" y="${cam.rect.y + cam.rect.height / 2 + 8}" text-anchor="middle" font-family="${hFont}" font-size="26" font-weight="700" fill="${pal.muted}">FACECAM SLOT</text>
      </g>`
    : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
  <defs>
    ${opts.fontCss ? `<style>${opts.fontCss}</style>` : ""}
    <filter id="mgShadow" x="-10%" y="-10%" width="120%" height="125%">
      <feDropShadow dx="0" dy="18" stdDeviation="24" flood-color="#000000" flood-opacity="${pal.isDark ? "0.45" : "0.10"}"/>
    </filter>
    <filter id="mgGrain">
      <feTurbulence type="fractalNoise" baseFrequency="0.8" numOctaves="3" stitchTiles="stitch"/>
      <feColorMatrix type="saturate" values="0"/>
    </filter>
    <radialGradient id="mgCenterGlow" cx="50%" cy="45%" r="65%">
      <stop offset="0%" stop-color="${pal.accent}" stop-opacity="${pal.isDark ? "0.26" : "0.14"}"/>
      <stop offset="100%" stop-color="${pal.bg}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="mgFloorWash" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${pal.bg}" stop-opacity="0"/>
      <stop offset="100%" stop-color="${pal.accent}" stop-opacity="${pal.isDark ? "0.28" : "0.16"}"/>
    </linearGradient>
    <linearGradient id="mgLitEdge" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${pal.accent}"/>
      <stop offset="50%" stop-color="${pal.border}"/>
      <stop offset="100%" stop-color="${pal.accent}"/>
    </linearGradient>
  </defs>
  ${backgroundSvg(W, H, pal, style, chromaBg)}
  ${chromaBg ? "" : cardContainerSvg(box, pal, style, p)}
  ${body}
  ${camGuide}
</svg>`;
}

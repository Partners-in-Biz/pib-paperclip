/**
 * 14-Day Multi-Channel Book Launch Playbook Generator:
 * - `plugin-social` ready BookTok / Reels / YouTube Shorts / Pinterest posts
 * - `plugin-campaigns` ready Reader Magnet & ARC Launch email sequence
 * - `plugin-voice` ready 45-second dramatic book-trailer voiceover script
 */
import type { BookPageRecord, BookRecord, ChapterRecord } from "./domain.js";
import { buildAPlusContentKit, type APlusModuleSpec } from "./epub-compiler.js";

export interface LaunchSocialPost {
  dayOffset: number;
  channel: "tiktok_reels" | "instagram_carousel" | "youtube_shorts" | "pinterest" | "linkedin";
  hook: string;
  caption: string;
  visualDirection: string;
  hashtags: string[];
}

export interface LaunchEmailStep {
  dayOffset: number;
  segment: "arc_team" | "reader_magnet_list" | "series_buyers";
  subject: string;
  previewText: string;
  body: string;
}

export interface BookLaunchPlaybook {
  bookId: string;
  bookTitle: string;
  socialPosts: LaunchSocialPost[];
  emailSequence: LaunchEmailStep[];
  voiceTrailerScript: string;
  aplusModules: APlusModuleSpec[];
}

export function buildBookLaunchPlaybook(input: {
  book: BookRecord;
  chapters?: readonly ChapterRecord[];
  pages?: readonly BookPageRecord[];
  seriesBooks?: readonly Pick<BookRecord, "title" | "seriesOrder" | "format">[];
  characterNames?: readonly string[];
}): BookLaunchPlaybook {
  const b = input.book;
  const isVisual = b.format === "comic" || b.format === "illustrated";
  const hookLine = b.subtitle || `Step inside ${b.title}`;
  const firstScene = input.pages?.[0]?.panels?.[0]?.visual || input.chapters?.[0]?.title || b.title;
  const tagBase = b.format === "comic" ? ["#graphicnovel", "#comicbook", "#indiecomics"] : ["#booktok", "#kindleunlimited", "#newrelease"];

  const socialPosts: LaunchSocialPost[] = [
    {
      dayOffset: -7,
      channel: "instagram_carousel",
      hook: `Cover Reveal: ${b.title}`,
      caption: `First look at "${b.title}" — ${hookLine}. Dropping on Amazon Kindle & Paperback next week. Comment "SAMPLE" for the free preview chapter!`,
      visualDirection: `Slide 1: Front cover (${b.coverAssetId ?? "Studio cover"}). Slide 2: Close-up detail crop. Slide 3: Back-cover hook + release date.`,
      hashtags: [...tagBase, "#coverreveal", "#amazonkdp"],
    },
    {
      dayOffset: -4,
      channel: "tiktok_reels",
      hook: `POV: You open page 1 of ${b.title}…`,
      caption: `We built "${b.title}" because readers kept asking for something far more vivid and clear than what's out there. ${b.targetPages} pages of pure craft.`,
      visualDirection: `15-sec vertical pan across ${isVisual ? `Page 1 panels (${firstScene})` : `Chapter 1 opening spread`} with crisp caption overlay.`,
      hashtags: [...tagBase, "#booktokrecommended", "#indieauthor"],
    },
    {
      dayOffset: -2,
      channel: "pinterest",
      hook: `Sneak Peek Inside "${b.title}"`,
      caption: `${b.title}: ${hookLine}. Available in Kindle${b.kdpSelectEnrolled ? " Unlimited" : ""} and ${b.trimSize} print edition.`,
      visualDirection: `Tall 2:3 pin combining 3D book mockup + 2 interior highlights from Studio Library.`,
      hashtags: [...tagBase, "#bookshelf", "#readinglist"],
    },
    {
      dayOffset: 0,
      channel: "youtube_shorts",
      hook: `"${b.title}" is LIVE on Amazon today!`,
      caption: `Launch day! Grab "${b.title}" in Kindle ($${(b.ebookPriceCents / 100).toFixed(2)}) or Paperback ($${(b.listPriceCents / 100).toFixed(2)})${b.kdpUrl ? ` → ${b.kdpUrl}` : ""}.`,
      visualDirection: `45-sec animated book trailer using Studio video editor + voiceover track below.`,
      hashtags: [...tagBase, "#booklaunch", "#shorts"],
    },
    {
      dayOffset: 3,
      channel: "linkedin",
      hook: `How we planned, illustrated & published "${b.title}"`,
      caption: `Behind the scenes of shipping "${b.title}" (${b.format}, ${b.targetPages} pages) — from character bible and storyboard to KDP preflight and launch.`,
      visualDirection: `Side-by-side carousel: Character turnaround sheet → Final printed spread → Amazon listing.`,
      hashtags: ["#publishing", "#creativeops", "#indiepublishing"],
    },
    {
      dayOffset: 7,
      channel: "tiktok_reels",
      hook: `Readers are already loving this moment in "${b.title}"`,
      caption: `Thank you to everyone who picked up "${b.title}" during launch week! Which ${isVisual ? "panel" : "chapter"} hit hardest for you?`,
      visualDirection: `Quick flip-through video + reader pull-quote graphic card.`,
      hashtags: [...tagBase, "#bookreview", "#readersoftiktok"],
    },
  ];

  const emailSequence: LaunchEmailStep[] = [
    {
      dayOffset: -7,
      segment: "arc_team",
      subject: `Your early copy of "${b.title}" is ready`,
      previewText: "Read it before launch day and share an honest Amazon review.",
      body: `Hi {{first_name}},\n\nYour Advance Reader Copy of "${b.title}" (${hookLine}) is ready!\n\nDownload your preview EPUB and let us know what stood out most. On launch day we'll send the direct Amazon link so you can drop an honest 2-sentence review.\n\n— ${b.authorName || "The Team"}`,
    },
    {
      dayOffset: -1,
      segment: "reader_magnet_list",
      subject: `Tomorrow: "${b.title}" goes live on Amazon`,
      previewText: `Launch-week pricing starts at $${(b.ebookPriceCents / 100).toFixed(2)}.`,
      body: `Hi {{first_name}},\n\nTomorrow is launch day for "${b.title}".\n\nHere's a quick teaser from opening scene: ${firstScene}.\n\nWatch your inbox tomorrow morning for the live link!\n\n— ${b.authorName || "The Team"}`,
    },
    {
      dayOffset: 0,
      segment: "reader_magnet_list",
      subject: `IT'S LIVE: "${b.title}" is out now!`,
      previewText: `Kindle $${(b.ebookPriceCents / 100).toFixed(2)} · Paperback $${(b.listPriceCents / 100).toFixed(2)}`,
      body: `Hi {{first_name}},\n\n"${b.title}" is officially live on Amazon!\n\n${b.kdpUrl ? `Get your copy here: ${b.kdpUrl}\n\n` : ""}Thank you for being part of our reader community.\n\n— ${b.authorName || "The Team"}`,
    },
    {
      dayOffset: 5,
      segment: "arc_team",
      subject: `Quick favor? Your honest review of "${b.title}"`,
      previewText: "Even two honest lines make a huge difference for indie books.",
      body: `Hi {{first_name}},\n\nHave you had a chance to finish "${b.title}"? If you enjoyed it, posting a quick honest review on Amazon helps Amazon's algorithm recommend it to readers like you.\n\nThank you so much!\n— ${b.authorName || "The Team"}`,
    },
  ];

  const voiceTrailerScript = `[45-SECOND BOOK TRAILER VOICEOVER — ${b.title.toUpperCase()}]
[0:00–0:08 | Calm, intriguing, subtle ambient underscore]
${firstScene}.

[0:08–0:22 | Rising pace, crisp sound design]
Welcome to "${b.title}" — ${hookLine}. Across ${b.targetPages} carefully crafted pages, ${b.descriptionHtml.replace(/<[^>]+>/g, "").slice(0, 220) || "every beat pulls you deeper into the story."}

[0:22–0:36 | Warm, authoritative peak]
Whether you read on Kindle${b.kdpSelectEnrolled ? " Unlimited" : ""} or collect the ${b.trimSize} print edition, this is the edition built to be remembered and shared.

[0:36–0:45 | Crisp CTA over 3D book reveal]
"${b.title}" by ${b.authorName || "our imprint"} — available now on Amazon.`;

  return {
    bookId: b.id,
    bookTitle: b.title,
    socialPosts,
    emailSequence,
    voiceTrailerScript,
    aplusModules: buildAPlusContentKit({
      book: b,
      seriesBooks: input.seriesBooks,
      characterNames: input.characterNames,
    }),
  };
}

import { z } from "zod";
import { GetMessageSchema } from "@/mail/identity.js";
import { INVISIBLE_MARKS } from "./invisible.js";

/**
 * Links in bodies converted from HTML. The conversion leaves a mark after each
 * anchor's text naming its entry in the anchor list. Links are numbered once
 * per distinct target in document order; model-facing text shows a marker [n]
 * after link text and `[image: alt] [n]` for a described picture link, and
 * nothing for a link a reader cannot see. get_message_links lists them all.
 * Private-use characters keep marks apart from the sender's text, which the
 * conversion strips of them.
 */
const OPEN = "\uE000";
const CLOSE = "\uE001";
export const LINK_MARK_CHARS = "\\uE000\\uE001";
export const ANCHOR_MARK_PATTERN = /\uE000(\d+)\uE001/g;

export function linkMark(index: number) {
	return `${OPEN}${index}${CLOSE}`;
}

export const HtmlAnchorSchema = z.object({
	/** The href as written, scheme included; fragment links are not recorded. */
	url: z.string(),
	/** Anchor words joined by spaces; empty for an image-only link. */
	text: z.string(),
	/** Alt text when the anchor wraps an image and no text. */
	imageAlt: z.string().optional(),
});
export type HtmlAnchor = z.infer<typeof HtmlAnchorSchema>;

/** A picture without alt text, or an empty anchor: nothing to show in the text. */
export function isSilentAnchor(anchor: HtmlAnchor) {
	return !anchor.text && !anchor.imageAlt;
}

const LINK_LIMITS = {
	/** Entries returned in one page. */
	entries: 100,
	/** Serialized size of those entries. */
	bytes: 32 * 1024,
	textChars: 200,
	/** Longer targets are left out rather than shortened. */
	urlChars: 2_048,
	/** Picture descriptions shown in the body. */
	altChars: 80,
	contextChars: 100,
};

export const LinkEntrySchema = z.object({
	n: z.number().int().positive(),
	text: z.string(),
	url: z.string(),
	context: z
		.string()
		.optional()
		.describe(
			"When text is generic (here, click here, read more, a number…): the body line holding this link's marker exactly as the body shows it, with the other links' markers beside their own text, cut to about 100 characters around [n] without splitting a marker. Absent for links with no marker in the body.",
		),
});
export type LinkEntry = z.infer<typeof LinkEntrySchema>;

export const LinkCountSchema = z
	.number()
	.int()
	.positive()
	.optional()
	.describe(
		"Distinct links in this body converted from HTML. A marker such as [3] follows the text of a link, and [image: alt] [3] stands for a picture link with alt text. Numbers are assigned across the whole message, so they are the same on every page and call; resolve them with get_message_links. Picture links without alt text and empty links have no marker in the body and are found only in that list. Bracketed numbers the sender wrote appear as \\[n] and are not markers. Absent for plain-text bodies and bodies without links.",
	);

// "[12]" written by the sender: footnotes, citations, button labels.
const SENDER_MARKER = /\[(\d+)\]/g;
const MARK_IN_PLACE = new RegExp(
	`([\\s${INVISIBLE_MARKS}]*)${ANCHOR_MARK_PATTERN.source}[${INVISIBLE_MARKS}]*`,
	"g",
);
const INVISIBLE = new RegExp(`[${INVISIBLE_MARKS}]`, "g");

function clip(text: string, maxChars: number) {
	if (text.length <= maxChars) return text;
	let end = maxChars - 1;
	const code = text.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end--;
	return `${text.slice(0, end)}…`;
}

/** Alt text as one bracket-free line, so `[image: …]` cannot be forged or broken. */
function altLabel(alt: string) {
	return clip(
		alt
			.replace(/[[\]]/g, "")
			.replace(INVISIBLE, "")
			.replace(/\s+/g, " ")
			.trim(),
		LINK_LIMITS.altChars,
	);
}

/**
 * Places each anchor's mark for cleanup. Sender text that would read as a
 * marker is escaped first, so every marker in the result is real. A text
 * link's mark follows its last word after one space, even when the anchor
 * wrapped a block; a described picture link becomes `[image: alt]` and its
 * mark. Invisible marks touching a mark are dropped. A silent link's mark
 * stays until resolveAnchorMarks removes it.
 */
export function placeAnchorMarks(marked: string, anchors: HtmlAnchor[]) {
	return marked
		.replace(SENDER_MARKER, "\\[$1]")
		.replace(
			MARK_IN_PLACE,
			(_match, lead: string, index: string, offset: number, all: string) => {
				const anchor = anchors[Number(index)];
				if (!anchor) return "";
				const mark = linkMark(Number(index));
				if (anchor.text) return ` ${mark}`;
				const space = lead.replace(INVISIBLE, "");
				if (!anchor.imageAlt) return `${space}${mark}`;
				const separated =
					space || offset === 0 || /\s/.test(all[offset - 1] ?? "");
				return `${separated ? space : " "}[image: ${altLabel(anchor.imageAlt)}] ${mark}`;
			},
		);
}

/** A link without visible text: a picture button, or an empty anchor. */
function label(anchor: HtmlAnchor) {
	if (anchor.text) return anchor.text;
	if (anchor.imageAlt !== undefined) return anchor.imageAlt || "image";
	return "link";
}

type NumberedLink = LinkEntry & { labelAnchor: number };

/**
 * Numbers distinct targets in document order. A target reached first through
 * a picture takes the text of a later text link as its label.
 */
function numberAnchors(anchors: HtmlAnchor[]) {
	const byUrl = new Map<string, NumberedLink>();
	const numbers: number[] = [];
	const links: NumberedLink[] = [];
	anchors.forEach((anchor, index) => {
		let link = byUrl.get(anchor.url);
		if (!link) {
			link = {
				n: links.length + 1,
				text: label(anchor),
				url: anchor.url,
				labelAnchor: index,
			};
			byUrl.set(anchor.url, link);
			links.push(link);
		} else if (anchor.text && !anchors[link.labelAnchor]?.text) {
			link.text = anchor.text;
			link.labelAnchor = index;
		}
		numbers[index] = link.n;
	});
	return { numbers, links };
}

const STOCK_LINK_TEXT = new Set([
	"click",
	"click here",
	"continue",
	"details",
	"go",
	"here",
	"image",
	"learn more",
	"link",
	"more",
	"more info",
	"more information",
	"open",
	"read more",
	"see details",
	"see more",
	"tap here",
	"this",
	"this link",
	"view",
	"view more",
	"visit",
]);

/** Link text that does not say where the link goes. */
export function isGenericLinkText(text: string) {
	const words = text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
	return words.length < 3 || /^\d+$/.test(words) || STOCK_LINK_TEXT.has(words);
}

const CONTEXT_BEFORE_CHARS = 60;
// Lines with less other text than this borrow the line before them.
const SHORT_CONTEXT_CHARS = 20;
// Markers as the body shows them; a cut context keeps each one whole.
const SHOWN_MARKER = /\[image: [^\]\n]*\] \[\d+\]|(?<!\\)\[\d+\]/g;

/**
 * The body line holding a link's marker, exactly as the body shows it, so
 * every neighbouring marker stays beside its own text. A line with little
 * other text (a button) takes the line before it. Long lines are cut around
 * this link's marker at word breaks, never inside a marker.
 */
function linkContext(
	text: string,
	at: number,
	link: Pick<LinkEntry, "n" | "text">,
) {
	const marker = `[${link.n}]`;
	// An empty mark never survives conversion, so it cannot clash with body text.
	const here = `${OPEN}${CLOSE}`;
	const squash = (value: string) => value.replace(/\s+/g, " ").trim();
	const lineStart = text.lastIndexOf("\n", at - 1) + 1;
	const next = text.indexOf("\n", at);
	const lineEnd = next < 0 ? text.length : next;
	let context = squash(
		`${text.slice(lineStart, at)}${here}${text.slice(at + marker.length, lineEnd)}`,
	);
	if (context.replace(here, "").length < SHORT_CONTEXT_CHARS)
		for (let end = lineStart - 1; end > 0; ) {
			const start = text.lastIndexOf("\n", end - 1) + 1;
			const before = squash(text.slice(start, end));
			if (before) {
				context = `${before} ${context}`;
				break;
			}
			end = start - 1;
		}
	// Nothing but the link's own text says no more than its label.
	if (!context.replace(here, "").replace(link.text, "").trim())
		return undefined;
	const position = context.indexOf(here);
	context = context.replace(here, marker);
	if (context.length <= LINK_LIMITS.contextChars) return context;
	const spans = [...context.matchAll(SHOWN_MARKER)].map((match) => ({
		start: match.index,
		end: match.index + match[0].length,
	}));
	const own = spans.find(
		(span) => span.start <= position && position < span.end,
	) ?? { start: position, end: position + marker.length };
	const inside = (offset: number) =>
		spans.find((span) => span.start < offset && offset < span.end);
	// A window with more room before the marker, where the link text is.
	const room = LINK_LIMITS.contextChars - 2;
	let from = Math.max(0, own.start - CONTEXT_BEFORE_CHARS);
	let to = Math.min(context.length, from + room);
	from = Math.max(0, Math.min(from, to - room));
	if (from > 0) {
		const space = context.indexOf(" ", from);
		if (space >= 0 && space < own.start) from = space + 1;
		const split = inside(from);
		if (split) from = Math.min(own.start, split.end + 1);
	}
	if (to < context.length) {
		const space = context.lastIndexOf(" ", to);
		if (space > own.end) to = space;
		const split = inside(to);
		if (split) to = Math.max(own.end, split.start - 1);
	}
	const window = context.slice(from, to).trim();
	return `${from > 0 ? "…" : ""}${window}${to < context.length ? "…" : ""}`;
}

const PLACED_MARK = new RegExp(
	`(\\[image: [^\\]\\n]*\\] )?${ANCHOR_MARK_PATTERN.source}`,
	"g",
);

/**
 * Writes the marks that survived cleanup: [n] for shown links, nothing for
 * silent ones, and only its [image: alt] label for a picture whose target a
 * text link also reaches, so the marker sits at the text. Every target is
 * listed, numbered in document order, so a number in the text resolves the
 * same way on every page. A generic label gets the body line around its
 * marker; a link with no marker in the body gets no context, since any
 * snippet would suggest a position the reader cannot see.
 */
export function resolveAnchorMarks(text: string, anchors: HtmlAnchor[]) {
	const { numbers, links } = numberAnchors(anchors);
	const render = (picture: string | undefined, index: number) => {
		const anchor = anchors[index];
		const n = numbers[index];
		if (!anchor || n === undefined || isSilentAnchor(anchor)) return "";
		const labelAnchor = links[n - 1]?.labelAnchor;
		const textElsewhere =
			!anchor.text &&
			labelAnchor !== undefined &&
			Boolean(anchors[labelAnchor]?.text);
		if (textElsewhere) return picture?.trimEnd() ?? "";
		return `${picture ?? ""}[${n}]`;
	};
	// Where each anchor's [n] marker lands in the resolved text.
	const shownAt = new Map<number, number>();
	let resolved = "";
	let last = 0;
	for (const match of text.matchAll(PLACED_MARK)) {
		const index = Number(match[2]);
		const rendered = render(match[1], index);
		resolved += text.slice(last, match.index);
		const marker = `[${numbers[index]}]`;
		if (rendered.endsWith(marker))
			shownAt.set(index, resolved.length + rendered.length - marker.length);
		resolved += rendered;
		last = match.index + match[0].length;
	}
	resolved += text.slice(last);
	const entries: LinkEntry[] = links.map(({ labelAnchor, ...link }) => {
		if (!isGenericLinkText(link.text)) return link;
		const shown = [labelAnchor, ...anchors.keys()].filter(
			(index) => numbers[index] === link.n && shownAt.has(index),
		);
		const context = shown
			.map((index) => linkContext(resolved, shownAt.get(index) ?? 0, link))
			.find((value) => value);
		return context ? { ...link, context } : link;
	});
	return { text: resolved, links: entries };
}

export const MessageLinksRequestSchema = GetMessageSchema.extend({
	numbers: z
		.array(z.number().int().positive())
		.min(1)
		.max(LINK_LIMITS.entries)
		.optional()
		.describe(
			"Marker numbers to resolve, such as [3] for the link marked [3]. Omit for every link in the message, including links that have no marker in the body.",
		),
	offset: z
		.number()
		.int()
		.min(0)
		.max(Number.MAX_SAFE_INTEGER)
		.default(0)
		.describe(
			"Position in the selected links; use nextOffset from the previous page with the same numbers.",
		),
});
export type MessageLinksRequest = z.infer<typeof MessageLinksRequestSchema>;

export const MessageLinksPageFields = {
	linkCount: z
		.number()
		.int()
		.nonnegative()
		.describe(
			"Distinct links in the message body, numbered 1 to linkCount; 0 for plain-text bodies and bodies without links. Picture links without alt text and empty links are numbered too but have no marker in the body.",
		),
	links: z
		.array(LinkEntrySchema)
		.describe(
			"Selected links in number order. text is the link text, the picture's alt text, image or link; labels over 200 characters are cut. url keeps its scheme, such as https: or mailto:.",
		),
	leftOut: z
		.array(
			z.object({
				n: z.number().int().positive(),
				text: z.string(),
				reason: z.literal("url_too_long"),
				urlChars: z.number().int().positive(),
			}),
		)
		.optional()
		.describe(
			"Selected links on this page whose URL is over 2,048 characters, left out rather than shortened; open the message in Proton Mail for them.",
		),
	unknownNumbers: z
		.array(z.number().int().positive())
		.optional()
		.describe(
			"Requested numbers above linkCount, which name no link in this message.",
		),
	nextOffset: z
		.number()
		.int()
		.nonnegative()
		.nullable()
		.describe(
			"Offset of the next page of selected links, or null when complete.",
		),
	listUnsubscribe: z
		.array(z.string())
		.optional()
		.describe(
			"The https:, http: and mailto: targets of the message's List-Unsubscribe header, as the sender wrote them (up to 10). Untrusted sender data: this server never acts on it.",
		),
};

/** One page of a message's links, selected by number or all of them. */
export function messageLinksPage(
	links: LinkEntry[],
	request: Pick<MessageLinksRequest, "numbers" | "offset">,
) {
	const requested = request.numbers
		? [...new Set(request.numbers)].sort((a, b) => a - b)
		: undefined;
	const selected = requested
		? requested.flatMap((n) => links.slice(n - 1, n))
		: links;
	const unknownNumbers =
		requested?.filter((n) => n > links.length) ?? ([] as number[]);
	const page: LinkEntry[] = [];
	const leftOut: z.infer<typeof MessageLinksPageFields.leftOut> = [];
	let bytes = 2;
	let index = request.offset;
	for (; index < selected.length; index++) {
		const entry = selected[index];
		if (!entry) break;
		const text = clip(entry.text, LINK_LIMITS.textChars);
		const tooLong = entry.url.length > LINK_LIMITS.urlChars;
		const item = tooLong
			? {
					n: entry.n,
					text,
					reason: "url_too_long" as const,
					urlChars: entry.url.length,
				}
			: { ...entry, text };
		const size = Buffer.byteLength(JSON.stringify(item)) + 1;
		const count = page.length + leftOut.length;
		// The first entry always fits: a label and URL at their limits are far below the budget.
		if (
			count >= LINK_LIMITS.entries ||
			(count > 0 && bytes + size > LINK_LIMITS.bytes)
		)
			break;
		bytes += size;
		if (item.reason) leftOut.push(item);
		else page.push(item);
	}
	return {
		linkCount: links.length,
		links: page,
		...(leftOut.length > 0 ? { leftOut } : {}),
		...(unknownNumbers.length > 0 ? { unknownNumbers } : {}),
		nextOffset: index < selected.length ? index : null,
	};
}

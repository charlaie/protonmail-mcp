import { z } from "zod";
import { GetMessageSchema } from "@/mail/identity.js";

/**
 * Links in bodies converted from HTML. The conversion leaves a mark after each
 * anchor's text naming its entry in the anchor list. Model-facing text shows
 * each mark as a marker [n], numbered once per distinct URL in reading order;
 * get_message_links resolves the numbers. Private-use characters keep marks
 * apart from the sender's text, which the conversion strips of them.
 */
const OPEN = "\uE000";
const CLOSE = "\uE001";
export const LINK_MARK_CHARS = "\\uE000\\uE001";
export const ANCHOR_MARK_PATTERN = /\uE000(\d+)\uE001/g;

export function linkMark(index: number) {
	return `${OPEN}${index}${CLOSE}`;
}

export const HtmlAnchorSchema = z.object({
	url: z.string(),
	/** Anchor words joined by spaces; empty for an image-only link. */
	text: z.string(),
	/** The anchor text is the URL itself. */
	visible: z.boolean(),
	/** Alt text when the anchor wraps an image and no text. */
	imageAlt: z.string().optional(),
});
export type HtmlAnchor = z.infer<typeof HtmlAnchorSchema>;

export const LinkEntrySchema = z.object({
	n: z.number().int().positive(),
	text: z.string(),
	url: z.string(),
});
export type LinkEntry = z.infer<typeof LinkEntrySchema>;

export const LinkCountSchema = z
	.number()
	.int()
	.positive()
	.optional()
	.describe(
		"Distinct links in this body converted from HTML, marked [1] to [linkCount] after each link's text (a picture-only link shows the bare marker). Markers are numbered across the whole message, so they are the same on every page and call; resolve them with get_message_links. Bracketed numbers the sender wrote appear as \\[n] and are not markers. Absent for plain-text bodies and bodies without links.",
	);

// "[12]" written by the sender: footnotes, citations, button labels.
const SENDER_MARKER = /\[(\d+)\]/g;

/**
 * Places each anchor's mark for cleanup: after a space when the anchor has
 * text, alone for a picture-only link. Sender text that would read as a
 * marker is escaped first, so every marker in the result is real.
 */
export function placeAnchorMarks(marked: string, anchors: HtmlAnchor[]) {
	return marked
		.replace(SENDER_MARKER, "\\[$1]")
		.replace(ANCHOR_MARK_PATTERN, (mark, index: string) => {
			const anchor = anchors[Number(index)];
			if (!anchor) return "";
			return anchor.text ? ` ${mark}` : mark;
		});
}

/** A link without visible text: a picture button, or an empty anchor. */
function label(anchor: HtmlAnchor) {
	if (anchor.text) return anchor.text;
	if (anchor.imageAlt !== undefined) return anchor.imageAlt || "image";
	return "link";
}

/**
 * Writes the marks that survived cleanup as [n], numbering distinct URLs in
 * reading order, so the numbers have no gaps and each one appears in the text.
 */
export function numberAnchorMarks(text: string, anchors: HtmlAnchor[]) {
	const numbers = new Map<string, number>();
	const links: LinkEntry[] = [];
	const labelledByText = new Set<number>();
	const numbered = text.replace(ANCHOR_MARK_PATTERN, (_, index: string) => {
		const anchor = anchors[Number(index)];
		if (!anchor) return "";
		let n = numbers.get(anchor.url);
		if (n === undefined) {
			n = links.length + 1;
			numbers.set(anchor.url, n);
			links.push({ n, text: label(anchor), url: anchor.url });
		} else if (anchor.text && !labelledByText.has(n)) {
			// A later text link names a URL first reached through a picture.
			const entry = links[n - 1];
			if (entry) entry.text = anchor.text;
		}
		if (anchor.text) labelledByText.add(n);
		return `[${n}]`;
	});
	return { text: numbered, links };
}

const LINK_LIMITS = {
	/** Entries returned in one page. */
	entries: 100,
	/** Serialized size of those entries. */
	bytes: 32 * 1024,
	textChars: 200,
	/** Longer targets are left out rather than shortened. */
	urlChars: 2_048,
};

export const MessageLinksRequestSchema = GetMessageSchema.extend({
	numbers: z
		.array(z.number().int().positive())
		.min(1)
		.max(LINK_LIMITS.entries)
		.optional()
		.describe(
			"Marker numbers to resolve, such as [3] for the link marked [3]. Omit for every link in the message.",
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
			"Distinct links in the message body, numbered 1 to linkCount; 0 for plain-text bodies and bodies without links.",
		),
	links: z
		.array(LinkEntrySchema)
		.describe(
			"Selected links in marker order. text is the link text, the picture's alt text, or image; labels over 200 characters are cut.",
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
			"Requested numbers with no marker in this message: above linkCount, or the message has no links.",
		),
	nextOffset: z
		.number()
		.int()
		.nonnegative()
		.nullable()
		.describe(
			"Offset of the next page of selected links, or null when complete.",
		),
};

function clipLabel(text: string) {
	if (text.length <= LINK_LIMITS.textChars) return text;
	let end = LINK_LIMITS.textChars - 1;
	const code = text.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end--;
	return `${text.slice(0, end)}…`;
}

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
		const text = clipLabel(entry.text);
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

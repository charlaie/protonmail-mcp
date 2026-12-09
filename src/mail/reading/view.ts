import { z } from "zod";
import { withoutBridgeInternalIds } from "@/bridge/imap/threads/identity.js";
import { type GetMessageInput, GetMessageSchema } from "@/mail/identity.js";
import {
	type MessageContent,
	type MessageSummary,
	MessageSummarySchema,
	type OmittedEntries,
} from "@/mail/message.js";
import { MailError } from "@/shared/mail-error.js";
import { INVISIBLE_MARKS } from "./invisible.js";
import {
	ANCHOR_MARK_PATTERN,
	LinkCountSchema,
	type LinkEntry,
	placeAnchorMarks,
	resolveAnchorMarks,
} from "./links.js";

/**
 * Model-facing reads repeat metadata on every page and in every batch or
 * thread item, so lists and strings are capped. Internal composition keeps
 * complete MessageContent.
 */
const READ_VIEW_LIMITS = {
	listEntries: 20,
	references: 10,
	subjectChars: 1_000,
	entryChars: 320,
	defaultTextChars: 4_000,
	maxTextChars: 16_000,
	// A default page also takes a remainder this short, so no call returns only a tail.
	defaultTailChars: 500,
};

// A limit of 1 could stop before a surrogate pair and make no progress.
export const TextLimitSchema = z
	.number()
	.int()
	.min(2)
	.max(READ_VIEW_LIMITS.maxTextChars)
	.optional()
	.describe(
		"Maximum body characters per page (UTF-16 units), at most 16000. Omit for the default of 4000, which also includes a final remainder of up to 500 characters instead of leaving it for another page. A page is never longer than the limit, but may end up to 80 characters earlier at a word break or to keep a link marker whole.",
	);

export const TextPageFields = {
	textOffset: z
		.number()
		.int()
		.min(0)
		.max(Number.MAX_SAFE_INTEGER)
		.default(0)
		.describe(
			"UTF-16 offset; use textPage.nextOffset to continue with the same textLimit.",
		),
	textLimit: TextLimitSchema,
};
export const ReadMessageSchema = GetMessageSchema.extend(TextPageFields);
type TextPageRequest = { textOffset: number; textLimit?: number | undefined };

export const TextPageSchema = z.object({
	offset: z.number().int().nonnegative(),
	totalChars: z.number().int().nonnegative(),
	nextOffset: z.number().int().nonnegative().nullable(),
});

export const MessageViewSchema = MessageSummarySchema.extend({
	messageId: z.string().optional(),
	replyTo: z.array(z.string()),
	bcc: z.array(z.string()),
	inReplyTo: z.string().optional(),
	references: z.array(z.string()),
	text: z.string(),
	textPage: TextPageSchema,
	linkCount: LinkCountSchema,
});

const PADDING_RUN = new RegExp(
	`[${INVISIBLE_MARKS}][${INVISIBLE_MARKS} \\t\\u00A0\\u2007]*`,
	"g",
);
const INVISIBLE_MARK = new RegExp(`[${INVISIBLE_MARKS}]`, "g");
const MIN_PADDING_MARKS = 4;
// A lone soft hyphen or zero-width mark on its own line shows as an empty separator.
const LINE_SPACE = " \\t\\u00A0\\u2007";
const INVISIBLE_ONLY_LINE = new RegExp(
	`^[${LINE_SPACE}]*[${INVISIBLE_MARKS}][${INVISIBLE_MARKS}${LINE_SPACE}]*(?:\\r?\\n|$)`,
	"gm",
);
const PREHEADER_LOOKAHEAD_LINES = 3;

/**
 * Marketing mail pads its preview line with hundreds of invisible characters,
 * which would fill a body page with nothing. Shorter runs are kept: emoji
 * sequences and several scripts need them. Only model-facing text is cleaned;
 * composition quotes the message as it was written.
 */
export function withoutInvisiblePadding(text: string) {
	return text
		.replace(PADDING_RUN, (run, offset: number) => {
			if ((run.match(INVISIBLE_MARK)?.length ?? 0) < MIN_PADDING_MARKS)
				return run;
			const before = text[offset - 1];
			const after = text[offset + run.length];
			const atEdge =
				before === undefined ||
				/\s/.test(before) ||
				after === undefined ||
				/[\r\n]/.test(after);
			return atEdge ? "" : " ";
		})
		.replace(INVISIBLE_ONLY_LINE, "");
}

/**
 * Newsletters repeat their hidden preview text as the first visible
 * paragraph. When one of the next few lines repeats the first line, one copy
 * is dropped so the text appears once: the repeat, unless only the repeat
 * holds link marks, which must survive.
 */
function withoutRepeatedPreheader(text: string) {
	const lines = text.split("\n");
	const normalized = (line: string | undefined) =>
		(line ?? "").replace(ANCHOR_MARK_PATTERN, "").replace(/\s+/g, " ").trim();
	const hasMarks = (line: string | undefined) =>
		(line ?? "").search(ANCHOR_MARK_PATTERN) >= 0;
	const first = lines.findIndex((line) => normalized(line) !== "");
	if (first < 0) return text;
	const preview = normalized(lines[first]);
	let compared = 0;
	for (let index = first + 1; index < lines.length; index++) {
		const line = normalized(lines[index]);
		if (line === "") continue;
		if (line === preview) {
			const dropped =
				hasMarks(lines[index]) && !hasMarks(lines[first]) ? first : index;
			lines.splice(dropped, 1);
			// Keep a single blank line where the copy was.
			if (
				normalized(lines[dropped - 1]) === "" &&
				normalized(lines[dropped]) === ""
			)
				lines.splice(dropped, 1);
			return lines.join("\n");
		}
		if (++compared >= PREHEADER_LOOKAHEAD_LINES) break;
	}
	return text;
}

/**
 * Padding and repeated preheaders leave empty blocks, and converted
 * layouts leave trailing spaces and lines of spaces; keep one blank line.
 */
function withoutBlankRuns(text: string) {
	return text.replace(/[^\S\n]+$/gm, "").replace(/\n(?:\n){2,}/g, "\n\n");
}

// A list label left alone on its line: a number, letter or short roman
// numeral followed by "." or ")" or in parentheses ("1.", "a)", "(iv)"), or a bullet.
const LIST_MARKER_LINE =
	/^([^\S\n]*)(\(?(?:\d{1,3}|[a-z]|[ivxlc]{1,6})\)|(?:\d{1,3}|[a-z]|[ivxlc]{1,6})\.|[*•◦▪‣∙·–-])[^\S\n]*$/i;
// Lines from a marker to its item: the item may follow one blank line.
const LIST_MARKER_GAP = 2;

/**
 * Converted lists can put a marker on one line and its item on the next, or
 * after a blank line. Join them when that line is not another marker; a bare
 * number or letter without "." or ")" is never treated as a marker.
 */
function withListMarkersJoined(text: string) {
	const lines = text.split("\n");
	for (let index = 0; index < lines.length; index++) {
		const marker = LIST_MARKER_LINE.exec(lines[index] ?? "");
		if (!marker) continue;
		let next = index + 1;
		while (
			next < lines.length &&
			next - index <= LIST_MARKER_GAP &&
			(lines[next] ?? "").trim() === ""
		)
			next++;
		const item = lines[next];
		if (item === undefined || item.trim() === "" || LIST_MARKER_LINE.test(item))
			continue;
		lines.splice(
			index,
			next - index + 1,
			`${marker[1]}${marker[2]} ${item.trimStart()}`,
		);
	}
	return lines.join("\n");
}

export type ReaderText = {
	text: string;
	/** Numbered links of a converted HTML body, when it has any. */
	links?: LinkEntry[];
};

/**
 * The model-facing body. Bodies converted from HTML carry link markers (see
 * links.ts), drop a repeated preheader, collapse empty lines and rejoin split
 * list markers; real text/plain bodies keep their text and lines. Both lose
 * invisible padding. Composition and forwarding use message.text instead.
 */
export function readerText(
	message: Pick<MessageContent, "text" | "convertedHtml">,
): ReaderText {
	const html = message.convertedHtml;
	if (!html) return { text: withoutInvisiblePadding(message.text) };
	const marked = withoutRepeatedPreheader(
		withoutInvisiblePadding(placeAnchorMarks(html.marked, html.anchors)),
	);
	// Silent links leave their lines once resolved, so blank runs and list
	// labels are settled afterwards.
	const { text, links } = resolveAnchorMarks(marked, html.anchors);
	const cleaned = withListMarkersJoined(withoutBlankRuns(text)).trim();
	return links.length > 0 ? { text: cleaned, links } : { text: cleaned };
}

function splitsSurrogatePair(text: string, offset: number) {
	const previous = text.charCodeAt(offset - 1);
	const current = text.charCodeAt(offset);
	return (
		previous >= 0xd800 &&
		previous <= 0xdbff &&
		current >= 0xdc00 &&
		current <= 0xdfff
	);
}

function clip(value: string, maxChars: number) {
	if (value.length <= maxChars) return value;
	let end = maxChars - 1;
	if (splitsSurrogatePair(value, end)) end--;
	return `${value.slice(0, end)}…`;
}

const LIST_FIELDS = [
	"from",
	"senderEmails",
	"to",
	"cc",
	"bcc",
	"replyTo",
] as const;

type BoundableMessage = MessageSummary & {
	bcc?: string[];
	replyTo?: string[];
	references?: string[];
	messageId?: string;
	inReplyTo?: string;
};

/** Caps metadata and reports how many list entries were left out. */
export function boundedMessage<Message extends BoundableMessage>(
	message: Message,
) {
	const omitted: OmittedEntries = {};
	const changes: Partial<BoundableMessage> = {
		subject: clip(message.subject, READ_VIEW_LIMITS.subjectChars),
	};
	for (const field of ["messageId", "inReplyTo"] as const) {
		const value = message[field];
		if (value !== undefined)
			changes[field] = clip(value, READ_VIEW_LIMITS.entryChars);
	}
	for (const field of LIST_FIELDS) {
		const values = message[field];
		if (!values) continue;
		if (values.length > READ_VIEW_LIMITS.listEntries)
			omitted[field] = values.length - READ_VIEW_LIMITS.listEntries;
		changes[field] = values
			.slice(0, READ_VIEW_LIMITS.listEntries)
			.map((value) => clip(value, READ_VIEW_LIMITS.entryChars));
	}
	if (message.references) {
		// The newest references name the closest ancestors. Bridge's synthetic
		// internal IDs repeat bridgeInternalId and mean nothing outside Bridge.
		const references = withoutBridgeInternalIds(message.references);
		if (references.length > READ_VIEW_LIMITS.references)
			omitted.references = references.length - READ_VIEW_LIMITS.references;
		changes.references = references
			.slice(-READ_VIEW_LIMITS.references)
			.map((value) => clip(value, READ_VIEW_LIMITS.entryChars));
	}
	return {
		...message,
		...changes,
		...(Object.keys(omitted).length > 0 ? { omitted } : {}),
	};
}

const MAX_THREAD_MESSAGE_BYTES = 256 * 1024;

/** Keep the anchor and the newest contiguous set of remaining messages that fit. */
export function threadMessagePage<
	Message extends BoundableMessage & { mailbox: string },
>(messages: Message[], request: GetMessageInput) {
	const anchorIndex = messages.findIndex(
		(message) =>
			message.mailbox === request.mailbox &&
			message.uidValidity === request.uidValidity &&
			message.uid === request.uid,
	);
	const anchor = messages[anchorIndex];
	if (!anchor)
		throw new MailError(
			"OPERATION_FAILED",
			"Thread results did not include the requested message.",
			"safe",
		);
	let bytes = Buffer.byteLength(JSON.stringify(anchor)) + 2;
	if (bytes > MAX_THREAD_MESSAGE_BYTES)
		throw new MailError(
			"UNSUPPORTED_CONTENT",
			"Thread anchor exceeds the response budget. Use get_message to read it separately.",
			"never",
		);
	const newest: number[] = [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (!message || index === anchorIndex) continue;
		bytes += Buffer.byteLength(JSON.stringify(message)) + 1;
		if (bytes > MAX_THREAD_MESSAGE_BYTES) break;
		newest.push(index);
	}
	const selected = new Set([...newest, anchorIndex]);
	return messages.filter((_, index) => selected.has(index));
}

// A page ends at a word break this close before its limit, if there is one.
const WORD_BREAK_LOOKBACK = 80;
// Link markers, with a picture's label, stay whole and beside the word before them.
const MARKER_SPAN = /\[image: [^\]\n]*\] \[\d+\]|\[\d+\]/g;
const MAX_MARKER_CHARS = 128;

/** Where a page that would end at `end` ends instead: after whitespace, outside markers. */
function pageBreak(text: string, offset: number, end: number) {
	const from = Math.max(offset, end - WORD_BREAK_LOOKBACK - MAX_MARKER_CHARS);
	const spans = [
		...text.slice(from, end + MAX_MARKER_CHARS).matchAll(MARKER_SPAN),
	].map((match) => ({
		start: from + match.index,
		end: from + match.index + match[0].length,
	}));
	const splitsMarker = (at: number) =>
		spans.some((span) => span.start < at && at < span.end);
	const floor = Math.max(offset + 1, end - WORD_BREAK_LOOKBACK);
	for (let at = end; at >= floor; at--)
		if (
			/\s/.test(text[at - 1] ?? "") &&
			!/\s/.test(text[at] ?? "") &&
			!splitsMarker(at) &&
			!spans.some((span) => span.start === at)
		)
			return at;
	// No word break nearby: still keep a marker whole when the page can.
	const marker = spans.find((span) => span.start < end && end < span.end);
	return marker && marker.start > offset ? marker.start : end;
}

/**
 * Returns one page of body text. A page ends after whitespace within 80
 * characters before its limit when there is one, never inside a link marker
 * or between a marker and the word before it, and never inside a surrogate
 * pair; it is never longer than the limit. With the default limit, a
 * remainder of up to defaultTailChars joins the page.
 */
export function pageText(text: string, request: TextPageRequest) {
	const { textOffset: offset } = request;
	if (offset > text.length || splitsSurrogatePair(text, offset)) {
		throw new MailError(
			"INVALID_INPUT",
			"Invalid body offset. Use textPage.nextOffset from the previous page.",
			"safe",
		);
	}
	const limit = request.textLimit ?? READ_VIEW_LIMITS.defaultTextChars;
	const tail =
		request.textLimit === undefined ? READ_VIEW_LIMITS.defaultTailChars : 0;
	let end =
		text.length - offset <= limit + tail
			? text.length
			: pageBreak(text, offset, Math.min(text.length, offset + limit));
	if (splitsSurrogatePair(text, end)) end--;
	return {
		text: text.slice(offset, end),
		textPage: {
			offset,
			totalChars: text.length,
			nextOffset: end < text.length ? end : null,
		},
	};
}

/** Bounded external view of one message with a single body page. */
export function messageView(
	message: MessageContent,
	request: TextPageRequest,
): z.infer<typeof MessageViewSchema> {
	const {
		headers,
		addresses,
		text: _text,
		convertedHtml: _convertedHtml,
		...summary
	} = message;
	const body = readerText(message);
	const page = pageText(body.text, request);
	return {
		...boundedMessage({
			...summary,
			replyTo: addresses.replyTo,
			bcc: addresses.bcc,
			inReplyTo: headers.inReplyTo,
			references: headers.references,
		}),
		...page,
		...(body.links ? { linkCount: body.links.length } : {}),
	};
}

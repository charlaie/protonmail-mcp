import { z } from "zod";
import { type GetMessageInput, GetMessageSchema } from "@/mail/identity.js";
import {
	type MessageContent,
	type MessageSummary,
	MessageSummarySchema,
	type OmittedEntries,
} from "@/mail/message.js";
import { MailError } from "@/shared/mail-error.js";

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
};

// A limit of 1 could stop before a surrogate pair and make no progress.
export const TextLimitSchema = z
	.number()
	.int()
	.min(2)
	.max(READ_VIEW_LIMITS.maxTextChars)
	.default(READ_VIEW_LIMITS.defaultTextChars)
	.describe(
		"Maximum body characters per page (UTF-16 units), default 4000, maximum 16000.",
	);

export const TextPageFields = {
	textOffset: z
		.number()
		.int()
		.min(0)
		.max(Number.MAX_SAFE_INTEGER)
		.default(0)
		.describe("UTF-16 offset; use textPage.nextOffset to continue."),
	textLimit: TextLimitSchema,
};
export const ReadMessageSchema = GetMessageSchema.extend(TextPageFields);
type TextPageRequest = { textOffset: number; textLimit: number };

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
});

// Soft hyphens, joiners and zero-width marks: invisible, and legitimate only a few at a time.
const INVISIBLE_MARKS = "\\u00AD\\u034F\\u180E\\u200B-\\u200D\\u2060\\uFEFF";
const PADDING_RUN = new RegExp(
	`[${INVISIBLE_MARKS}][${INVISIBLE_MARKS} \\t\\u00A0\\u2007]*`,
	"g",
);
const INVISIBLE_MARK = new RegExp(`[${INVISIBLE_MARKS}]`, "g");
const MIN_PADDING_MARKS = 4;

/**
 * Marketing mail pads its preview line with hundreds of invisible characters,
 * which would fill a body page with nothing. Shorter runs are kept: emoji
 * sequences and several scripts need them. Only model-facing text is cleaned;
 * composition quotes the message as it was written.
 */
export function withoutInvisiblePadding(text: string) {
	return text.replace(PADDING_RUN, (run, offset: number) => {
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
	});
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
		// The newest references name the closest ancestors.
		const { references } = message;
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

/** Returns one page of body text without splitting a surrogate pair. */
export function pageText(text: string, request: TextPageRequest) {
	const { textOffset: offset, textLimit } = request;
	if (offset > text.length || splitsSurrogatePair(text, offset)) {
		throw new MailError(
			"INVALID_INPUT",
			"Invalid body offset. Use textPage.nextOffset from the previous page.",
			"safe",
		);
	}
	let end = Math.min(text.length, offset + textLimit);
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
	const { headers, addresses, text, ...summary } = message;
	return {
		...boundedMessage({
			...summary,
			replyTo: addresses.replyTo,
			bcc: addresses.bcc,
			inReplyTo: headers.inReplyTo,
			references: headers.references,
		}),
		...pageText(withoutInvisiblePadding(text), request),
	};
}

import { z } from "zod";

import {
	MailboxSchema,
	UidSchema,
	UidValiditySchema,
} from "@/mail/identity.js";

export const MAX_SEARCH_MAILBOXES = 25;
/** mailboxes: "allowed" searches at most this many; each page scans every one. */
export const MAX_ALLOWED_SEARCH_MAILBOXES = 100;
export const ALLOWED_MAILBOXES = "allowed";
/** A cursor holding 100 mailbox states with 20-digit UIDVALIDITY values fits. */
export const MAX_SEARCH_CURSOR_CHARS = 6_144;

const DateStringSchema = z.iso
	.date()
	.describe("Calendar date in YYYY-MM-DD format.");

export const SearchMessagesSchema = z
	.object({
		mailbox: MailboxSchema.optional().describe(
			"Mailbox/folder path to search. Give either mailbox or mailboxes.",
		),
		mailboxes: z
			.union([
				z.array(MailboxSchema).min(1).max(MAX_SEARCH_MAILBOXES),
				z.literal(ALLOWED_MAILBOXES),
			])
			.optional()
			.describe(
				'Search several mailboxes in one call instead of mailbox, merged newest first: up to 25 paths, each allowed by the read policy, or "allowed" for every selectable mailbox the read policy allows (at most 100).',
			),
		query: z
			.string()
			.min(1)
			.optional()
			.describe("Free-text IMAP search across message headers and body."),
		from: z
			.string()
			.min(1)
			.optional()
			.describe("Filter messages by text contained in the From header."),
		to: z
			.string()
			.min(1)
			.optional()
			.describe("Filter messages by text contained in the To header."),
		subject: z
			.string()
			.min(1)
			.optional()
			.describe("Filter messages by text contained in the Subject header."),
		since: DateStringSchema.optional().describe(
			"Only include messages received on or after this date.",
		),
		before: DateStringSchema.optional().describe(
			"Only include messages received before this date.",
		),
		unread: z
			.boolean()
			.optional()
			.describe(
				"True for unread messages, false for read messages. Omit for either.",
			),
		starred: z
			.boolean()
			.optional()
			.describe(
				"True for starred messages, false for unstarred messages. Omit for either.",
			),
		projection: z
			.enum(["summary", "ids"])
			.default("summary")
			.describe(
				"Return summaries (default) or complete physical message identities only.",
			),
		cursor: z
			.string()
			.min(1)
			.max(MAX_SEARCH_CURSOR_CHARS)
			.optional()
			.describe(
				"Opaque nextCursor from a previous page. Repeat the same mailbox or mailboxes, filters, projection and limit. Omit to restart.",
			),
		limit: z
			.number()
			.int()
			.min(1)
			.max(100)
			.default(10)
			.describe("Newest matching messages per page, 1 to 100."),
	})
	.refine(
		(input) => !input.since || !input.before || input.since < input.before,
		{ path: ["before"], message: "before must be later than since." },
	)
	.refine(
		(input) =>
			(input.mailbox === undefined) !== (input.mailboxes === undefined),
		{
			path: ["mailbox"],
			message:
				'Give exactly one of mailbox or mailboxes. mailboxes takes a list of paths or "allowed" for every mailbox the read policy allows.',
		},
	);

export const GetThreadSchema = z.object({
	uidValidity: UidValiditySchema,
	mailbox: MailboxSchema.describe(
		"Mailbox/folder path containing the anchor message.",
	),
	uid: UidSchema.describe(
		"IMAP UID of the anchor message to expand into a thread.",
	),
	mailboxes: z
		.array(MailboxSchema)
		.min(1)
		.max(25)
		.optional()
		.describe(
			"Optional mailbox/folder paths to search for related messages. If omitted, searches every mailbox allowed by the read policy.",
		),
	limit: z
		.number()
		.int()
		.min(1)
		.max(100)
		.default(10)
		.describe("Related messages to return, 1 to 100."),
	includeText: z
		.boolean()
		.default(false)
		.describe(
			"Whether to include parsed plain-text bodies for returned messages.",
		),
});

export type SearchMessagesInput = z.infer<typeof SearchMessagesSchema>;
export type GetThreadInput = z.infer<typeof GetThreadSchema>;

/**
 * The mailboxes one search covers, in request order without repeats. For
 * mailboxes: "allowed", the caller resolves the policy's searchable set.
 */
export function searchMailboxes(
	input: SearchMessagesInput,
	allowedMailboxes?: string[],
) {
	if (input.mailbox !== undefined) return [input.mailbox];
	if (input.mailboxes === ALLOWED_MAILBOXES) {
		if (!allowedMailboxes)
			throw new Error("The allowed mailboxes were not resolved for search.");
		return [...new Set(allowedMailboxes)];
	}
	return [...new Set(input.mailboxes ?? [])];
}

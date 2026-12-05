import { z } from "zod";
import { SearchPageSchema } from "@/bridge/imap/reading/pagination.js";
import { InboxActionNameSchema } from "@/mail/inbox/model.js";
import { MessageSummarySchema } from "@/mail/message.js";
import { BatchReadSchema } from "@/mail/reading/batch.js";
import { NextOffsetSchema } from "@/mail/reading/list-page.js";
import { MessageViewSchema } from "@/mail/reading/view.js";
import { ToolErrorSchema } from "@/shared/mail-error.js";

/** The full reference lets follow-up tools reuse a read without search state. */
export const GetMessageOutputSchema = z.union([
	MessageViewSchema.extend({ mailbox: z.string() }),
	ToolErrorSchema,
]);
export const SearchOutputSchema = z.union([
	SearchPageSchema.and(
		z.object({ status: z.literal("ok"), hint: z.string().optional() }),
	),
	ToolErrorSchema,
]);
export const BatchGetMessagesOutputSchema = z.union([
	BatchReadSchema,
	ToolErrorSchema,
]);
const MailboxSchema = z.object({
	path: z.string(),
	name: z.string(),
	parentPath: z.string().optional(),
	delimiter: z.string(),
	specialUse: z.string().optional(),
	flags: z.array(z.string()),
	status: z
		.object({
			messages: z.number().optional(),
			unseen: z.number().optional(),
			uidNext: z.number().optional(),
			path: z.string().optional(),
		})
		.passthrough()
		.optional(),
	selectable: z.boolean(),
	allowedByReadPolicy: z.boolean(),
	allowedInboxActions: z.array(InboxActionNameSchema),
	policyStatus: z.enum(["ok", "not_configured", "account_mismatch"]),
});
export const MailboxesOutputSchema = z.union([
	z.object({ mailboxes: z.array(MailboxSchema), nextOffset: NextOffsetSchema }),
	ToolErrorSchema,
]);

const ThreadSummarySchema = MessageSummarySchema.extend({
	bridgeInternalId: z.string().optional(),
	bridgeExternalId: z.string().optional(),
	mailbox: z.string(),
	messageId: z.string().optional(),
	references: z.array(z.string()),
	inReplyTo: z.string().optional(),
	threadKey: z.string().optional(),
});
export const ThreadOutputSchema = z.union([
	z.object({
		status: z.literal("ok"),
		reconstruction: z.literal("best_effort_message_headers"),
		threadKey: z.string().optional(),
		limitReached: z.boolean(),
		discoveryComplete: z.boolean(),
		messages: z.array(
			z.union([
				ThreadSummarySchema.extend({ bodyStatus: z.literal("not_requested") }),
				ThreadSummarySchema.extend({
					bodyStatus: z.literal("unavailable"),
					reason: z.string(),
				}),
				ThreadSummarySchema.extend({
					text: z.string(),
					bodyStatus: z.literal("included"),
				}),
			]),
		),
	}),
	ToolErrorSchema,
]);

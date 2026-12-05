import { z } from "zod";
import { GetMessageSchema } from "@/mail/identity.js";
import { MediaMetadataSchema } from "@/mail/outgoing/media/model.js";
import { OperationIdSchema } from "@/operations/identity.js";

const DraftSourceSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("create") }),
	GetMessageSchema.extend({ kind: z.literal("edit"), revision: z.string() }),
]);
const DraftThreadingSchema = z.object({
	inReplyTo: z.array(z.string()),
	references: z.array(z.string()),
});

export const DraftOperationSchema = z.object({
	draftId: z.uuid(),
	operationId: OperationIdSchema,
	requestHash: z.string(),
	messageId: z.string(),
	mailbox: z.string(),
	contentHash: z.string(),
	media: z.array(MediaMetadataSchema),
	/** Bridge drops threading from saved drafts, so the journal is its record. */
	threading: DraftThreadingSchema.optional(),
	source: DraftSourceSchema,
	createdAt: z.iso.datetime(),
	updatedAt: z.iso.datetime(),
	outcome: z.discriminatedUnion("status", [
		z.object({ status: z.literal("appending") }),
		z.object({ status: z.literal("rejected"), reason: z.string() }),
		z.object({
			status: z.literal("saved"),
			identity: GetMessageSchema,
			revision: z.string(),
		}),
		z.object({
			status: z.literal("completed"),
			identity: GetMessageSchema,
			revision: z.string(),
		}),
		z.object({
			status: z.literal("cleanup_failed"),
			identity: GetMessageSchema,
			revision: z.string(),
			reason: z.string(),
		}),
	]),
});
export type DraftOperation = z.infer<typeof DraftOperationSchema>;

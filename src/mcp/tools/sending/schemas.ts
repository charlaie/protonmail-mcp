import { z } from "zod";
import { SendOperationSchema } from "@/mail/sending/model.js";
import { RetrySchema, ToolErrorSchema } from "@/shared/mail-error.js";

const SendRecordOutputSchema = SendOperationSchema.omit({
	requestHash: true,
}).extend({
	retry: RetrySchema,
	note: z
		.string()
		.optional()
		.describe(
			"Plain guidance for a prepared operation that was never approved, naming the tool (send_draft, send_email or forward_email) to call again with the same operationId and arguments.",
		),
});
export const SendOutputSchema = z.union([
	SendRecordOutputSchema,
	ToolErrorSchema,
]);
export const ListSendOperationsOutputSchema = z.union([
	z.object({
		operations: z.array(SendRecordOutputSchema),
		nextOffset: z.number().int().nullable(),
	}),
	ToolErrorSchema,
]);

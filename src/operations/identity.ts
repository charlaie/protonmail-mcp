import { z } from "zod";
import { hashContent } from "@/shared/content-hash.js";
import { MailError } from "@/shared/mail-error.js";

export const OperationIdSchema = z
	.uuid()
	.describe(
		"UUID for this intended write. Reuse the same UUID and arguments when checking or retrying; never replace it to retry an uncertain write.",
	);

export const ListOperationsSchema = z.object({
	limit: z.number().int().min(1).max(100).default(50),
	offset: z.number().int().min(0).default(0),
});
export const GetOperationSchema = z.object({
	operationId: OperationIdSchema,
});

/** Lookups every journaled workflow needs before and after its write. */
export function operationLookup<Operation extends { requestHash: string }>(
	read: (operationId: string) => Promise<Operation | null>,
	messages: { notFound: string; conflict: string },
) {
	async function get(operationId: string) {
		const record = await read(OperationIdSchema.parse(operationId));
		if (!record) throw new MailError("NOT_FOUND", messages.notFound, "never");
		return record;
	}

	/** Returns the recorded operation when `request` replays it; refuses a reused ID. */
	async function existing(operationId: string, request: object) {
		const record = await read(OperationIdSchema.parse(operationId));
		if (record && record.requestHash !== hashContent(request))
			throw new MailError("OPERATION_CONFLICT", messages.conflict, "never");
		return record;
	}

	return { get, existing };
}

import { z } from "zod";
import {
	type DraftTarget,
	DraftTargetFields,
	requireDraftTarget,
	withDraftTarget,
} from "@/mail/drafts/requests.js";
import { GetMessageSchema } from "@/mail/identity.js";
import {
	EmailAddressSchema,
	EmailListSchema,
	SubjectSchema,
	TextSchema,
} from "@/mail/outgoing/content.js";
import {
	MEDIA_LIMIT_MESSAGE,
	MediaInputFields,
	withinMediaLimits,
} from "@/mail/outgoing/media/model.js";
import { OperationIdSchema } from "@/operations/identity.js";

export const SendEmailSchema = z
	.object({
		...MediaInputFields,
		operationId: OperationIdSchema,
		from: EmailAddressSchema.optional(),
		to: EmailListSchema.describe("Primary recipients for the email."),
		cc: EmailListSchema.optional().describe("Optional CC recipients."),
		bcc: EmailListSchema.optional().describe("Optional BCC recipients."),
		subject: SubjectSchema.min(1).describe(
			"Email subject line. Keep it concise and specific.",
		),
		text: TextSchema.min(1).describe(
			"Plain-text email body. Optional attachments and inlineImages are separate fields. Images use generated HTML with a text alternative.",
		),
	})
	.refine(withinMediaLimits, MEDIA_LIMIT_MESSAGE);

export const ForwardEmailSchema = z
	.object({
		...SendEmailSchema.shape,
		source: GetMessageSchema.describe(
			"Original message whose allowed headers and plain text are quoted. Original attachments are not included automatically.",
		),
		text: TextSchema.default("").describe(
			"Optional introduction before the forwarded message.",
		),
		subject: SubjectSchema.optional().describe(
			"Optional subject. Defaults to Fwd: plus the original subject.",
		),
	})
	.refine(withinMediaLimits, MEDIA_LIMIT_MESSAGE);

type SendDraftRequest = { operationId: string } & DraftTarget;

export const SendDraftRequestSchema = z
	.strictObject({ operationId: OperationIdSchema, ...DraftTargetFields })
	.superRefine(requireDraftTarget)
	.transform((request): SendDraftRequest => withDraftTarget(request));

export type SendEmailInput = z.infer<typeof SendEmailSchema>;

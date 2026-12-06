import { z } from "zod";
import {
	type GetMessageInput,
	GetMessageSchema,
	MailboxSchema,
	UidSchema,
	UidValiditySchema,
} from "@/mail/identity.js";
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
import { MailError } from "@/shared/mail-error.js";

const DraftContentSchema = z
	.object({
		...MediaInputFields,
		from: EmailAddressSchema.optional(),
		to: EmailListSchema.optional().describe("Optional primary recipients."),
		cc: EmailListSchema.optional().describe("Optional CC recipients."),
		bcc: EmailListSchema.optional().describe("Optional BCC recipients."),
		subject: SubjectSchema.default("").describe(
			"Draft subject line. May be blank for an unfinished draft.",
		),
		text: TextSchema.default("").describe(
			"Plain-text draft body. Optional attachments and inlineImages are separate fields. Arbitrary HTML authoring is unsupported.",
		),
	})
	.refine(withinMediaLimits, MEDIA_LIMIT_MESSAGE);

export const CreateDraftSchema = DraftContentSchema.safeExtend({
	operationId: OperationIdSchema,
});

const PatchRecipientsSchema = z
	.union([EmailAddressSchema, z.array(EmailAddressSchema)])
	.transform((value) => (Array.isArray(value) ? value : [value]));
const ExpectedRevisionSchema = z
	.string()
	.regex(/^[a-f0-9]{64}$/)
	.describe("Revision returned by get_draft. Rejects stale changes.");
const DraftPatchSchema = z.object({
	...MediaInputFields,
	operationId: OperationIdSchema,
	expectedRevision: ExpectedRevisionSchema,
	to: PatchRecipientsSchema.optional().describe(
		"Omit to preserve; [] clears recipients.",
	),
	cc: PatchRecipientsSchema.optional(),
	bcc: PatchRecipientsSchema.optional(),
	subject: SubjectSchema.optional(),
	text: TextSchema.optional(),
});
export const DraftIdSchema = z
	.uuid()
	.describe(
		"Stable logical draft ID returned by get_draft or a draft operation. Scoped to this account's journal and preserved across server-managed edits.",
	);

type DraftPatch = z.output<typeof DraftPatchSchema>;
export type GetDraftInput = { draftId: string } | GetMessageInput;
/** The draft an edit or send acts on: its logical ID or its UID in Drafts. */
export type DraftTarget =
	| { draftId: string }
	| { uid: number; uidValidity: string; mailbox?: string };
export type EditDraftRequest = DraftPatch & DraftTarget;

/**
 * Some hosts rewrite top-level input unions into free text, so each draft
 * request is one object that accepts exactly one locator form.
 */
function requireOneDraftLocator(
	physicalFields: readonly string[],
	optionalFields: readonly string[] = [],
) {
	const physical = physicalFields.join(", ");
	return (value: Record<string, unknown>, context: z.RefinementCtx) => {
		const given = physicalFields.filter((field) => value[field] !== undefined);
		const optional = optionalFields.some((field) => value[field] !== undefined);
		const valid =
			value.draftId === undefined
				? given.length === physicalFields.length
				: given.length === 0 && !optional;
		if (!valid)
			context.addIssue({
				code: "custom",
				message: `Provide either draftId or all of ${physical}, not both.`,
			});
	};
}

const locatorDescription = (fields: string) =>
	`Use with ${fields} when draftId is omitted.`;

export const DraftTargetFields = {
	draftId: DraftIdSchema.optional(),
	mailbox: MailboxSchema.optional().describe(
		"Optional with uid and uidValidity. Must be the configured Drafts mailbox; accepted so an identity from get_draft or create_draft can be passed unchanged.",
	),
	uidValidity: UidValiditySchema.optional().describe(locatorDescription("uid")),
	uid: UidSchema.optional().describe(locatorDescription("uidValidity")),
};

export const requireDraftTarget = requireOneDraftLocator(
	["uid", "uidValidity"],
	["mailbox"],
);

type DraftTargetInput = z.output<z.ZodObject<typeof DraftTargetFields>>;

/** Keeps the one target form that requireDraftTarget accepted. */
export function withDraftTarget<Request extends DraftTargetInput>({
	draftId,
	uid,
	uidValidity,
	mailbox,
	...request
}: Request): Omit<Request, keyof DraftTargetInput> & DraftTarget {
	return draftId === undefined
		? {
				...request,
				uid: UidSchema.parse(uid),
				uidValidity: UidValiditySchema.parse(uidValidity),
				...(mailbox === undefined ? {} : { mailbox }),
			}
		: { ...request, draftId };
}

/** Names the targeted draft once the Drafts mailbox is known. */
export function draftReference(
	target: DraftTarget,
	mailbox: string,
): GetDraftInput {
	if ("draftId" in target) return { draftId: target.draftId };
	if (target.mailbox !== undefined && target.mailbox !== mailbox)
		throw new MailError(
			"INVALID_INPUT",
			`Drafts are edited, sent and deleted only in the configured Drafts mailbox "${mailbox}"; this UID belongs to "${target.mailbox}".`,
			"never",
		);
	return { mailbox, uid: target.uid, uidValidity: target.uidValidity };
}

export const EditDraftRequestSchema = DraftPatchSchema.extend(DraftTargetFields)
	.strict()
	.refine(withinMediaLimits, MEDIA_LIMIT_MESSAGE)
	.superRefine(requireDraftTarget)
	.transform((request): EditDraftRequest => withDraftTarget(request));

export const DeleteDraftRequestSchema = z
	.strictObject({
		...DraftTargetFields,
		expectedRevision: ExpectedRevisionSchema,
	})
	.superRefine(requireDraftTarget)
	.transform((request) => withDraftTarget(request));
export type DeleteDraftRequest = z.output<typeof DeleteDraftRequestSchema>;

export const DraftLocatorSchema = z
	.strictObject({
		draftId: DraftIdSchema.optional(),
		mailbox: MailboxSchema.optional().describe(
			locatorDescription("uid and uidValidity"),
		),
		uidValidity: UidValiditySchema.optional(),
		uid: UidSchema.optional(),
	})
	.superRefine(requireOneDraftLocator(["mailbox", "uid", "uidValidity"]));

export const GetDraftSchema = DraftLocatorSchema.transform(
	({ draftId, ...identity }): GetDraftInput =>
		draftId === undefined ? GetMessageSchema.parse(identity) : { draftId },
);

export const CreateReplyDraftSchema = GetMessageSchema.extend({
	...MediaInputFields,
	from: EmailAddressSchema.optional(),
	operationId: OperationIdSchema,
	replyAll: z
		.boolean()
		.default(false)
		.describe(
			"Include the original To and Cc recipients, excluding configured own addresses. Original Bcc recipients are never copied.",
		),
	text: TextSchema.default("").describe(
		"Plain-text reply body. May be empty for an unfinished reply draft.",
	),
}).refine(withinMediaLimits, MEDIA_LIMIT_MESSAGE);

export type CreateDraftInput = z.infer<typeof CreateDraftSchema>;
export type EditDraftInput = DraftPatch & { uid: number; uidValidity: string };

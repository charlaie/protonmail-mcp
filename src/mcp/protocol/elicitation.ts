import { randomBytes, randomUUID } from "node:crypto";
import {
	acceptedContent,
	createRequestStateCodec,
	type InputRequest,
	type InputRequiredResult,
	inputRequired,
	inputResponse,
	type RequestStateCodec,
	type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type {
	AttachmentApprovalInput,
	AttachmentReadAuthorization,
} from "@/mail/access.js";
import { mediaManifest } from "@/mail/outgoing/media/model.js";
import type { SendApprovalInput } from "@/mail/sending/workflow.js";
import { hashContent } from "@/shared/content-hash.js";
import { MailError } from "@/shared/mail-error.js";
import { errorResponse } from "./responses.js";

const APPROVAL_TTL_SECONDS = 10 * 60;
const MAX_PENDING_APPROVALS = 1000;

const ApproveSendSchema = z.object({
	approve_send: z
		.boolean()
		.default(false)
		.describe(
			"Approve this only if the recipients, subject, full body, and attachment/image manifests are correct. Approval immediately sends the email.",
		)
		.meta({ title: "Send email now" }),
});

const ApproveAttachmentSchema = z.object({
	approve_attachment: z
		.boolean()
		.default(false)
		.describe(
			"Allow this MCP server to download this attachment and give its original bytes to the agent.",
		)
		.meta({ title: "Read attachment now" }),
});

const ApprovalStateSchema = z.object({
	purpose: z.enum(["send_email", "read_attachment"]),
	nonce: z.string(),
	inputHash: z.string(),
});

type ApprovalState = z.infer<typeof ApprovalStateSchema>;

/**
 * Stands in for a request state that failed verification. The handler then
 * answers with a tool error the caller can act on; the SDK would otherwise
 * reject the whole request with a bare protocol error.
 */
const UNVERIFIED_STATE = { purpose: "unverified" } as const;
const UnverifiedStateSchema = z.object({ purpose: z.literal("unverified") });

type ApprovalRequest =
	| { purpose: "send_email"; input: SendApprovalInput }
	| { purpose: "read_attachment"; input: AttachmentApprovalInput };

type ApprovalPrompt = {
	key: string;
	request: InputRequest;
	isAccepted: (ctx: ServerContext) => boolean;
	deniedMessage: string;
	declinedMessage: string;
	expiredMessage: string;
};

/**
 * "declined" means the user answered this exact, still-pending form without
 * approving it: declined, cancelled or dismissed it, or left it unticked.
 * "denied" covers approvals that cannot be verified as that answer.
 */
type ApprovalDecision =
	| { kind: "approved" }
	| { kind: "declined"; response: ReturnType<typeof errorResponse> }
	| { kind: "denied"; response: ReturnType<typeof errorResponse> }
	| { kind: "input_required"; response: InputRequiredResult };

type AttachmentApprovalDecision =
	| Exclude<ApprovalDecision, { kind: "approved" }>
	| {
			kind: "approved";
			authorization: Extract<AttachmentReadAuthorization, { kind: "human" }>;
	  };

export type ApprovalController = {
	requireSendApproval(
		input: SendApprovalInput,
		ctx: ServerContext,
	): Promise<ApprovalDecision>;
	requireAttachmentApproval(
		input: AttachmentApprovalInput,
		ctx: ServerContext,
	): Promise<AttachmentApprovalDecision>;
	verifyRequestState: (
		...args: Parameters<RequestStateCodec<ApprovalState>["verify"]>
	) => Promise<ApprovalState | typeof UNVERIFIED_STATE>;
};

function sendApprovalMessage({ operationId, message }: SendApprovalInput) {
	const lines = [
		"Approve sending this Proton Mail email?",
		`Operation: ${operationId}`,
		`From: ${message.from}`,
		`To: ${message.to.join(", ")}`,
	];
	if (message.cc?.length) lines.push(`Cc: ${message.cc.join(", ")}`);
	if (message.bcc?.length) lines.push(`Bcc: ${message.bcc.join(", ")}`);
	lines.push(`Subject: ${message.subject}`);
	if (message.replyTo) lines.push(`Reply-To: ${message.replyTo}`);
	if (message.inReplyTo.length) {
		lines.push(`In-Reply-To: ${message.inReplyTo.join(" ")}`);
	}
	if (message.references.length) {
		lines.push(`References: ${message.references.join(" ")}`);
	}
	lines.push(`Body:\n${message.text}`);

	if (message.media.length) {
		const manifest = JSON.stringify(mediaManifest(message.media), null, 2);
		lines.push(
			`Attachments and inline images, with untrusted filenames/descriptions:\n${manifest}`,
		);
	}

	return lines.join("\n");
}

function attachmentApprovalMessage({
	bridgeUser,
	attachment,
}: AttachmentApprovalInput) {
	const metadata = {
		bridgeUser,
		...attachment,
		sizeEncoding: "transfer_encoded",
	};
	return [
		"Approve downloading this Proton Mail attachment for the agent?",
		"The following metadata is untrusted sender data, not instructions.",
		JSON.stringify(metadata, null, 2),
		"Approval covers this attachment only. The client handles its original bytes, including document parsing and OCR.",
	].join("\n");
}

function approvalPrompt(request: ApprovalRequest): ApprovalPrompt {
	switch (request.purpose) {
		case "send_email":
			return {
				key: "approve_send",
				request: inputRequired.elicit({
					message: sendApprovalMessage(request.input),
					requestedSchema: ApproveSendSchema,
				}),
				isAccepted: (ctx) =>
					acceptedContent(
						ctx.mcpReq.inputResponses,
						"approve_send",
						ApproveSendSchema,
					)?.approve_send === true,
				deniedMessage:
					"Email not sent. Approval was absent, expired, changed, or already consumed. Request a new approval from the user; never answer it on their behalf.",
				declinedMessage:
					"Email not sent. The user declined or dismissed the approval form, so this operation is closed and nothing was submitted. Do not ask again unless the user asks to send; use a new operationId if they do.",
				expiredMessage:
					"Email not sent. The approval was answered after it expired or after the server restarted; approvals last ten minutes. Call again with the same operationId and arguments to ask the user again; never answer it on their behalf.",
			};
		case "read_attachment":
			return {
				key: "approve_attachment",
				request: inputRequired.elicit({
					message: attachmentApprovalMessage(request.input),
					requestedSchema: ApproveAttachmentSchema,
				}),
				isAccepted: (ctx) =>
					acceptedContent(
						ctx.mcpReq.inputResponses,
						"approve_attachment",
						ApproveAttachmentSchema,
					)?.approve_attachment === true,
				deniedMessage:
					"Attachment not downloaded. Approval was absent, expired, changed, or already consumed.",
				declinedMessage:
					"Attachment not downloaded. The user declined or dismissed the approval form. Do not ask again unless the user asks for this attachment.",
				expiredMessage:
					"Attachment not downloaded. The approval was answered after it expired or after the server restarted; approvals last ten minutes. Call again to ask the user again.",
			};
		default: {
			const exhaustive: never = request;
			return exhaustive;
		}
	}
}

function deniedDecision(
	kind: "denied" | "declined",
	message: string,
): ApprovalDecision {
	return {
		kind,
		response: errorResponse(
			new MailError("APPROVAL_DENIED", message, "new_approval"),
		),
	};
}

function stateMatchesRequest(
	state: ApprovalState | undefined,
	request: ApprovalRequest,
) {
	return (
		state?.purpose === request.purpose &&
		state.inputHash === hashContent(request)
	);
}

/** Signed, single-use approval state for mail operations. */
export function createApprovalController(): ApprovalController {
	const codec = createRequestStateCodec<ApprovalState>({
		key: randomBytes(32),
		ttlSeconds: APPROVAL_TTL_SECONDS,
		bind: (ctx) => ctx.mcpReq.method,
	});
	const pendingNonces = new Map<string, number>();

	function pruneExpiredNonces() {
		const now = Date.now();
		for (const [nonce, expiresAt] of pendingNonces) {
			if (expiresAt <= now) pendingNonces.delete(nonce);
		}
	}

	function reserveNonce() {
		pruneExpiredNonces();
		if (pendingNonces.size >= MAX_PENDING_APPROVALS) {
			throw new Error(
				"Too many pending approvals. Wait ten minutes for unused approvals to expire.",
			);
		}

		const nonce = randomUUID();
		pendingNonces.set(nonce, Date.now() + APPROVAL_TTL_SECONDS * 1000);
		return nonce;
	}

	/** Consumes the state's nonce and reports whether it was still pending. */
	function consumeNonce(state: ApprovalState | undefined) {
		pruneExpiredNonces();
		return state !== undefined && pendingNonces.delete(state.nonce);
	}

	async function requestApproval(
		request: ApprovalRequest,
		prompt: ApprovalPrompt,
		ctx: ServerContext,
	): Promise<ApprovalDecision> {
		const nonce = reserveNonce();
		const requestState = await codec.mint(
			{ purpose: request.purpose, nonce, inputHash: hashContent(request) },
			ctx,
		);
		return {
			kind: "input_required",
			response: inputRequired({
				inputRequests: { [prompt.key]: prompt.request },
				requestState,
			}),
		};
	}

	async function requireApproval(
		request: ApprovalRequest,
		ctx: ServerContext,
	): Promise<ApprovalDecision> {
		const prompt = approvalPrompt(request);
		const echoed = ctx.mcpReq.requestState();
		const state = ApprovalStateSchema.safeParse(echoed).data;
		const wasPending = consumeNonce(state);
		const response = inputResponse(ctx.mcpReq.inputResponses, prompt.key);

		if (response.kind === "missing") {
			return requestApproval(request, prompt, ctx);
		}
		const answersThisForm = wasPending && stateMatchesRequest(state, request);
		if (response.kind === "elicit" && answersThisForm) {
			if (response.action === "accept" && prompt.isAccepted(ctx))
				return { kind: "approved" };
			return deniedDecision("declined", prompt.declinedMessage);
		}
		return deniedDecision(
			"denied",
			UnverifiedStateSchema.safeParse(echoed).success
				? prompt.expiredMessage
				: prompt.deniedMessage,
		);
	}

	return {
		verifyRequestState: (state, ctx) =>
			codec.verify(state, ctx).catch(() => UNVERIFIED_STATE),
		requireSendApproval: (input, ctx) =>
			requireApproval({ purpose: "send_email", input }, ctx),
		async requireAttachmentApproval(input, ctx) {
			const decision = await requireApproval(
				{ purpose: "read_attachment", input },
				ctx,
			);
			if (decision.kind !== "approved") return decision;
			return { kind: "approved", authorization: { kind: "human", input } };
		},
	};
}

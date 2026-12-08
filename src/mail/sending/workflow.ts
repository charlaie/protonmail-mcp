import type { z } from "zod";
import type { BridgeConfig } from "@/bridge/config.js";
import type { MailAccess } from "@/mail/access.js";
import { draftReference } from "@/mail/drafts/requests.js";
import type { OutgoingMessage } from "@/mail/outgoing/message.js";
import { resolveSender } from "@/mail/outgoing/senders.js";
import type { ToolAccess } from "@/policy/access.js";
import { requireAllowedRecipients } from "@/policy/enforcement.js";
import { MailError } from "@/shared/mail-error.js";
import { forwardFingerprint, forwardMessage } from "./forward.js";
import {
	newEmailMessage,
	type SendOperation,
	type SendSource,
} from "./model.js";
import type {
	ForwardEmailSchema,
	SendDraftRequestSchema,
	SendEmailInput,
} from "./requests.js";
import type { DraftCleanupHandler, SendService } from "./service.js";

export type SendApprovalInput = {
	operationId: string;
	message: OutgoingMessage;
};

/** declined: the user answered this operation's form without approving it. */
export type SendApproval<Response> = (
	input: SendApprovalInput,
) => Promise<
	| { kind: "approved" }
	| { kind: "response"; response: Response; declined?: boolean }
>;

export type SendWorkflowResult<Response> =
	| { kind: "operation"; operation: SendOperation }
	| { kind: "response"; response: Response };

type SendPlan = {
	message: OutgoingMessage;
	authorize: () => Promise<void>;
} & (
	| { source: Extract<SendSource, { kind: "email" }> }
	| {
			source: Exclude<SendSource, { kind: "email" }>;
			recheck: () => Promise<void>;
	  }
);

export function createSendWorkflow(input: {
	config: BridgeConfig;
	sends: SendService;
	access: ToolAccess;
	mailAccess: () => Promise<MailAccess>;
}) {
	const { config, sends, access, mailAccess } = input;

	function deleteSentDraft(
		tool: "send_draft" | "retry_send_cleanup",
	): DraftCleanupHandler {
		return async (source) =>
			(await mailAccess()).deleteDraftSnapshot(
				source,
				source.fingerprint,
				tool,
			);
	}

	/**
	 * A declined operation never reached its submission claim, so closing it
	 * is safe; the store only closes a still-prepared operation. If another
	 * call for the same ID was approved first, its outcome is reported
	 * instead. A failed close leaves the operation prepared, which never sends
	 * by itself.
	 */
	async function closeDeclined<Response>(
		operationId: string,
		response: Response,
	): Promise<SendWorkflowResult<Response>> {
		let current: SendOperation;
		try {
			current = await sends.decline(operationId);
		} catch {
			return { kind: "response", response };
		}
		const status = current.outcome.status;
		if (status === "prepared" || status === "rejected")
			return { kind: "response", response };
		return { kind: "operation", operation: current };
	}

	// Replay precedes source reads: an accepted send must remain inspectable after
	// its draft is deleted. Approval precedes rechecks and the durable send claim.
	async function execute<Response, Request extends { operationId: string }>(
		request: Request,
		compose: () => Promise<SendPlan>,
		approve: SendApproval<Response>,
		checkApprovalSupport: (() => void) | undefined,
	): Promise<SendWorkflowResult<Response>> {
		const existing = await sends.existing(request.operationId, request);
		if (existing && existing.outcome.status !== "prepared")
			return { kind: "operation", operation: existing };

		checkApprovalSupport?.();
		const plan = await compose();
		await plan.authorize();
		const record = await sends.prepare({
			operationId: request.operationId,
			request,
			message: plan.message,
			source: plan.source,
		});
		const decision = await approve({
			operationId: request.operationId,
			message: plan.message,
		});
		if (decision.kind === "response") {
			if (!decision.declined)
				return { kind: "response", response: decision.response };
			return closeDeclined(record.operationId, decision.response);
		}

		if ("recheck" in plan) await plan.recheck();
		await plan.authorize();
		return {
			kind: "operation",
			operation: await sends.send(record, plan.message, {
				authorize: plan.authorize,
				cleanupDraft: deleteSentDraft("send_draft"),
			}),
		};
	}

	async function composeForward(
		request: z.infer<typeof ForwardEmailSchema>,
	): Promise<SendPlan> {
		const mail = await mailAccess();
		const original = await mail.getMessage(request.source);
		const fingerprint = forwardFingerprint(original);
		const message = forwardMessage(
			resolveSender(config, request.from),
			original,
			request,
		);

		async function recheck() {
			const current = await (await mailAccess()).getMessage(request.source);
			if (forwardFingerprint(current) !== fingerprint)
				throw new MailError(
					"DRAFT_CHANGED",
					"Forward source changed during approval. Nothing was sent. Review it and use a new operation ID.",
					"new_approval",
				);
		}

		return {
			message,
			source: { kind: "forward", ...request.source, fingerprint },
			recheck,
			authorize: () =>
				mail.authorizeMailWrite("forward_email", [], (policy) =>
					requireAllowedRecipients(policy, message),
				)(request.source.mailbox, [original]),
		};
	}

	async function composeDraftSend(
		mail: MailAccess,
		request: z.infer<typeof SendDraftRequestSchema>,
		mailbox: string,
	): Promise<SendPlan> {
		const identity = await mail.resolveDraftReference(
			draftReference(request, mailbox),
			mailbox,
		);
		const snapshot = await mail.getDraftSnapshot(identity);

		async function recheck() {
			const current = await (await mailAccess()).getDraftSnapshot(identity);
			if (current.fingerprint !== snapshot.fingerprint)
				throw new MailError(
					"DRAFT_CHANGED",
					"Draft changed during approval. Nothing was sent. Review it and use a new operation ID.",
					"new_approval",
				);
		}

		return {
			message: snapshot.message,
			source: {
				kind: "draft",
				...identity,
				fingerprint: snapshot.fingerprint,
				draftMessageId: snapshot.draftMessageId,
			},
			recheck,
			authorize: () =>
				mail.authorizeMailWrite("send_draft", [], (policy) =>
					requireAllowedRecipients(policy, snapshot.message),
				)(identity.mailbox, [snapshot.summary]),
		};
	}

	function email<Response>(
		request: SendEmailInput,
		approve: SendApproval<Response>,
		checkApprovalSupport?: () => void,
	) {
		return execute(
			{ kind: "email", ...request },
			async () => {
				const message = newEmailMessage(
					resolveSender(config, request.from),
					request,
				);
				return {
					message,
					source: { kind: "email" },
					authorize: () => access.requireSendEmail(message),
				};
			},
			approve,
			checkApprovalSupport,
		);
	}

	function forward<Response>(
		request: z.infer<typeof ForwardEmailSchema>,
		approve: SendApproval<Response>,
		checkApprovalSupport?: () => void,
	) {
		return execute(
			{ kind: "forward", ...request },
			() => composeForward(request),
			approve,
			checkApprovalSupport,
		);
	}

	async function draft<Response>(
		request: z.infer<typeof SendDraftRequestSchema>,
		approve: SendApproval<Response>,
		checkApprovalSupport?: () => void,
	) {
		const mail = await mailAccess();
		const mailbox = await mail.requireDraftsMailbox();
		return execute(
			{ kind: "draft", ...request, mailbox },
			() => composeDraftSend(mail, request, mailbox),
			approve,
			checkApprovalSupport,
		);
	}

	function retryCleanup(operationId: string) {
		return sends.retryCleanup(
			operationId,
			deleteSentDraft("retry_send_cleanup"),
		);
	}

	function reconcile(operationId: string) {
		return sends.reconcile(operationId, async (messageId) =>
			(await mailAccess()).findSentCopies(messageId),
		);
	}

	return { email, forward, draft, retryCleanup, reconcile };
}

export type SendWorkflow = ReturnType<typeof createSendWorkflow>;

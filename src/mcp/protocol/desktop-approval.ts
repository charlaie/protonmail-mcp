import { setTimeout as sleep } from "node:timers/promises";
import type { SendApprovalInput } from "@/mail/sending/workflow.js";
import { hashContent } from "@/shared/content-hash.js";
import { MailError } from "@/shared/mail-error.js";
import type { DesktopDialog, DialogOutcome } from "./desktop-dialog.js";
import { type ApprovalController, sendApprovalMessage } from "./elicitation.js";
import { errorResponse } from "./responses.js";

const DEFAULT_WAIT_MS = 40_000;
const DEFAULT_DIALOG_SECONDS = 5 * 60;
const DEFAULT_RETENTION_MS = 10 * 60 * 1000;
const DEFAULT_GRACE_MS = 30_000;

type Pending = {
	outcome: Promise<DialogOutcome>;
	settled?: DialogOutcome;
	settledAt?: number;
};

type SendDecision = Awaited<
	ReturnType<ApprovalController["requireSendApproval"]>
>;

export type DesktopApprovalOptions = {
	dialog: DesktopDialog;
	/** How long one tool call waits for the user before reporting pending. */
	waitMs?: number;
	/** How long the dialog stays open before it counts as a denial. */
	dialogSeconds?: number;
	/** How long an answered dialog waits for the agent to collect it. */
	retentionMs?: number;
	/** Extra time before the server closes a dialog that ignored its own timeout. */
	graceMs?: number;
	now?: () => number;
};

type PendingReason = "awaiting_user" | "another_dialog_open";

function refused(message: string) {
	return {
		kind: "denied" as const,
		response: errorResponse(
			new MailError("APPROVAL_DENIED", message, "new_approval"),
		),
	};
}

/** Pending results say which dialog the agent is waiting on, so retries need no prose parsing. */
function pendingResponse(reason: PendingReason, message: string) {
	return {
		kind: "denied" as const,
		response: errorResponse(
			new MailError("APPROVAL_PENDING", message, "safe", {
				reason,
				retryAfterSeconds: 15,
			}),
		),
	};
}

function deniedMessage(outcome: DialogOutcome) {
	switch (outcome.kind) {
		case "denied":
			return "Email not sent. The user denied it in the desktop approval dialog. Ask the user what to change before requesting a new approval.";
		case "timed_out":
			return "Email not sent. The desktop approval dialog closed without an answer. Ask the user before requesting a new approval.";
		case "unavailable":
			return `Email not sent. The desktop approval dialog could not be shown: ${outcome.reason} Ask the user to fix the desktop session or change sendApproval in the server configuration.`;
		case "approved":
			throw new Error("An approved dialog is not a denial.");
		default: {
			const exhaustive: never = outcome;
			return exhaustive;
		}
	}
}

async function waitFor<T>(promise: Promise<T>, ms: number) {
	const cancel = new AbortController();
	const timeout = sleep(ms, undefined, { ref: false, signal: cancel.signal });
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		cancel.abort();
		timeout.catch(() => undefined);
	}
}

/**
 * Sends are approved in a native dialog that this server process opens and
 * reads itself, so no MCP client, scripted or otherwise, can answer it. Each
 * dialog binds the exact operation and message hash and approves one send.
 * Only one dialog is open at a time. A tool call waits briefly for the answer
 * and otherwise reports APPROVAL_PENDING so client tool timeouts do not lose
 * the decision; repeating the call with identical arguments collects it.
 */
export function withDesktopSendApproval(
	base: ApprovalController,
	options: DesktopApprovalOptions,
): ApprovalController {
	const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
	const dialogSeconds = options.dialogSeconds ?? DEFAULT_DIALOG_SECONDS;
	const retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
	const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
	const now = options.now ?? Date.now;
	const dialogs = new Map<string, Pending>();

	function prune() {
		for (const [key, pending] of dialogs)
			if (
				pending.settledAt !== undefined &&
				now() - pending.settledAt > retentionMs
			)
				dialogs.delete(key);
	}

	/**
	 * A stalled dialog process must not hold the one-dialog slot forever, so
	 * the server enforces the deadline itself and closes the dialog.
	 */
	function boundedDialog(input: SendApprovalInput): Promise<DialogOutcome> {
		const close = new AbortController();
		const stopTimer = new AbortController();
		const shown = options
			.dialog({
				message: sendApprovalMessage(input),
				timeoutSeconds: dialogSeconds,
				signal: close.signal,
			})
			.catch((error: unknown) => ({
				kind: "unavailable" as const,
				reason:
					error instanceof Error ? error.message : "The dialog failed to run.",
			}))
			.finally(() => stopTimer.abort());
		const expired = sleep(dialogSeconds * 1000 + graceMs, undefined, {
			ref: false,
			signal: stopTimer.signal,
		}).then(
			(): DialogOutcome => {
				close.abort();
				return { kind: "timed_out" };
			},
			() => new Promise<DialogOutcome>(() => undefined),
		);
		return Promise.race([shown, expired]);
	}

	function open(input: SendApprovalInput): Pending {
		const pending: Pending = { outcome: boundedDialog(input) };
		pending.outcome.then((outcome) => {
			pending.settled = outcome;
			pending.settledAt = now();
		});
		return pending;
	}

	/** Removes the dialog before approving so concurrent calls cannot share it. */
	function decide(
		key: string,
		pending: Pending,
		outcome: DialogOutcome,
	): SendDecision {
		if (dialogs.get(key) !== pending)
			return refused(
				"Email not sent. This approval was already used by another call. Inspect the operation before retrying.",
			);
		dialogs.delete(key);
		if (outcome.kind === "approved") return { kind: "approved" };
		return refused(deniedMessage(outcome));
	}

	async function requireSendApproval(input: SendApprovalInput) {
		prune();
		const key = hashContent({ purpose: "send_email", input });
		let pending = dialogs.get(key);
		if (!pending) {
			const dialogOpen = [...dialogs.values()].some((other) => !other.settled);
			if (dialogOpen)
				return pendingResponse(
					"another_dialog_open",
					"Email not sent. Another desktop approval dialog is still open. Ask the user to answer it, then retry.",
				);
			pending = open(input);
			dialogs.set(key, pending);
		}
		const outcome = pending.settled ?? (await waitFor(pending.outcome, waitMs));
		if (outcome) return decide(key, pending, outcome);
		return pendingResponse(
			"awaiting_user",
			"Email not sent yet. An approval dialog is open on the user's desktop. Tell the user to review it, then call this tool again with identical arguments to collect the decision.",
		);
	}

	return {
		...base,
		sendChannel: "desktop",
		requireSendApproval,
	};
}

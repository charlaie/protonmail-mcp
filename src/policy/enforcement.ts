import type { ManageMessageInput } from "@/mail/inbox/model.js";
import type { MessageSummary } from "@/mail/message.js";
import type { OutgoingMessage } from "@/mail/outgoing/message.js";
import { MailError } from "@/shared/mail-error.js";
import type { ReadPolicy } from "./schema.js";

export const READ_POLICY_NOT_CONFIGURED =
	"Read policy is not configured. Ask the user to run `protonmail-mcp setup` in a terminal so they can choose which mailboxes and senders this MCP server may read.";

export function canReadMailbox(policy: ReadPolicy, mailbox: string) {
	return policy.allowedMailboxes.includes(mailbox);
}

export function requireInboxWrite(
	policy: ReadPolicy,
	input: ManageMessageInput,
	destination?: string,
) {
	if (
		policy.inboxWrites.mode !== "enabled" ||
		!policy.inboxWrites.actions.includes(input.change.action)
	)
		throw new MailError(
			"POLICY_DENIED",
			"This inbox action is disabled by the local policy. Run protonmail-mcp setup to grant inbox write permissions.",
			"configure",
		);

	const writableMailboxes = policy.inboxWrites.mailboxes;
	const affectedMailboxes =
		destination === undefined ? [input.mailbox] : [input.mailbox, destination];
	for (const mailbox of affectedMailboxes) {
		if (
			!canReadMailbox(policy, mailbox) ||
			!writableMailboxes.includes(mailbox)
		)
			throw new MailError(
				"POLICY_DENIED",
				`Mailbox ${mailbox} needs both read and inbox write permission.`,
				"configure",
			);
	}
}

export function readPolicyStatus(
	policy: ReadPolicy | null,
	bridgeUser: string,
) {
	if (!policy) return "not_configured";
	return policy.bridgeUser === bridgeUser ? "ok" : "account_mismatch";
}

function senderDomain(email: string) {
	return email.includes("@") ? email.split("@").at(-1) : undefined;
}

function isAllowedSender(policy: ReadPolicy, email: string) {
	if (policy.allowedSenderEmails.includes(email)) return true;
	const domain = senderDomain(email);
	return domain ? policy.allowedSenderDomains.includes(domain) : false;
}

export function canReadMessage(
	policy: ReadPolicy,
	input: { mailbox: string; message: MessageSummary },
) {
	if (!canReadMailbox(policy, input.mailbox)) return false;

	const restrictsSenders =
		policy.allowedSenderEmails.length > 0 ||
		policy.allowedSenderDomains.length > 0;
	if (!restrictsSenders) return true;

	return input.message.senderEmails.some((email) =>
		isAllowedSender(policy, email),
	);
}

export function requireAllowedRecipients(
	policy: ReadPolicy,
	message: Pick<OutgoingMessage, "to" | "cc" | "bcc">,
) {
	const outbound = policy.outbound;
	if (!outbound) return;

	const recipients = [...message.to, ...message.cc, ...message.bcc];
	if (
		outbound.maxRecipients !== undefined &&
		recipients.length > outbound.maxRecipients
	)
		throw new MailError(
			"POLICY_DENIED",
			`The local outbound policy allows at most ${outbound.maxRecipients} recipients across To, Cc, and Bcc. Review the recipient list before requesting another send.`,
			"never",
		);

	const { allowedRecipientEmails, allowedRecipientDomains } = outbound;
	if (!allowedRecipientEmails.length && !allowedRecipientDomains.length) return;
	const allowedEmails = new Set(allowedRecipientEmails);
	const allowedDomains = new Set(allowedRecipientDomains);
	const includesDenied = recipients.some((recipient) => {
		const email = recipient.toLowerCase();
		const domain = email.slice(email.lastIndexOf("@") + 1);
		return !allowedEmails.has(email) && !allowedDomains.has(domain);
	});
	if (includesDenied)
		throw new MailError(
			"POLICY_DENIED",
			"An address in To, Cc, or Bcc is outside the local outbound allowlist. Review the recipient list or change the outbound policy in setup.",
			"never",
		);
}

import type { ParsedMail } from "mailparser";
import type { BridgeConfig } from "@/bridge/config.js";
import {
	checkUidValidity,
	type MessageFilter,
	parseMessageIds,
	SUMMARY_FIELDS,
} from "@/bridge/imap/reading/messages.js";
import {
	messageSummary,
	parsedAddressEmails,
	parsedMessageSummary,
	parseMessageSource,
} from "@/bridge/imap/serializers.js";
import type { ImapClient } from "@/bridge/imap/session.js";
import { withoutBridgeInternalIds } from "@/bridge/imap/threads/identity.js";
import type { GetMessageInput } from "@/mail/identity.js";
import { withinMessageReadLimit } from "@/mail/message.js";
import { draftBodyText, parsedMedia } from "@/mail/outgoing/media/mime.js";
import { mediaManifest } from "@/mail/outgoing/media/model.js";
import { OutgoingMessageSchema } from "@/mail/outgoing/message.js";
import { hashContent } from "@/shared/content-hash.js";
import { MailError } from "@/shared/mail-error.js";

// Bridge serves a draft saved without a subject under this placeholder.
const BRIDGE_EMPTY_SUBJECT = "(No Subject)";

export function draftSubject(original: ParsedMail) {
	const subject = original.subject ?? "";
	return subject === BRIDGE_EMPTY_SUBJECT ? "" : subject;
}

/** Threading as stored in the draft, without the self-reference Bridge substitutes. */
export function draftThreading(original: ParsedMail) {
	return {
		inReplyTo: withoutBridgeInternalIds(parseMessageIds(original.inReplyTo)),
		references: withoutBridgeInternalIds(parseMessageIds(original.references)),
	};
}

function comparableText(text: string) {
	return text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
}

/**
 * Identifies draft content across Bridge's APPEND rewrites, which add a sender
 * display name, replace an empty subject, drop Reply-To, In-Reply-To and the
 * text alternative of image drafts, substitute References, append a final line
 * break, and drop attachment charsets. Exact bytes are still bound by the
 * revision fingerprint and each file's SHA-256.
 */
export function draftContentHash(original: ParsedMail) {
	const media = mediaManifest(parsedMedia(original)).map(
		({ charset: _charset, ...file }) => file,
	);
	return hashContent({
		version: 2,
		media,
		messageId: original.messageId,
		from: parsedAddressEmails(original.from),
		to: parsedAddressEmails(original.to),
		cc: parsedAddressEmails(original.cc),
		bcc: parsedAddressEmails(original.bcc),
		subject: draftSubject(original),
		text: comparableText(draftBodyText(original)),
	});
}

type InspectOptions = {
	/** Cleanup may finish deleting a draft whose earlier EXPUNGE failed. */
	allowPendingDeletion?: boolean;
};

async function fetchDraftSummary(
	client: ImapClient,
	input: GetMessageInput,
	accepts: MessageFilter,
	options: InspectOptions,
) {
	const mailbox = await client.mailboxOpen(input.mailbox);
	checkUidValidity(input.uidValidity, mailbox.uidValidity);
	const summary = await client.fetchOne(input.uid, SUMMARY_FIELDS, {
		uid: true,
	});
	if (!summary)
		throw new MailError(
			"NOT_FOUND",
			"Draft was not found. Search Drafts for its current identity.",
			"refresh_identity",
		);
	if (!accepts(input.mailbox, messageSummary(summary, input.uidValidity)))
		throw new MailError(
			"POLICY_DENIED",
			"Draft sender is not allowed by the read policy.",
			"configure",
		);
	if (!withinMessageReadLimit(summary.size))
		throw new MailError(
			"UNSUPPORTED_CONTENT",
			"Draft size is unknown or exceeds the 10 MiB read limit. Inspect it in Proton Mail.",
			"never",
		);
	if (!summary.flags?.has("\\Draft"))
		throw new MailError(
			"UNSUPPORTED_CONTENT",
			"This message is not flagged as a draft. Read it with get_message.",
			"never",
		);
	if (summary.flags.has("\\Deleted") && !options.allowPendingDeletion)
		throw new MailError(
			"UNSUPPORTED_CONTENT",
			"Draft is marked for deletion, usually by an interrupted cleanup. Run the matching retry cleanup tool for its operation, or inspect it in Proton Mail.",
			"never",
		);
	return summary;
}

async function fetchDraftSource(client: ImapClient, uid: number) {
	const full = await client.fetchOne(
		uid,
		{ uid: true, source: true },
		{
			uid: true,
		},
	);
	if (full === false)
		throw new MailError(
			"NOT_FOUND",
			"Draft no longer exists. Search Drafts again.",
			"refresh_identity",
		);
	if (!full.source)
		throw new MailError(
			"OPERATION_FAILED",
			"Draft exists but its content is unavailable. Restore Bridge access before retrying cleanup.",
			"reconcile",
		);
	if (!withinMessageReadLimit(full.source.length))
		throw new MailError(
			"UNSUPPORTED_CONTENT",
			"Draft exceeds the 10 MiB read limit.",
			"never",
		);
	return full.source;
}

function draftMedia(original: ParsedMail) {
	try {
		return parsedMedia(original);
	} catch (error) {
		if (error instanceof MailError) throw error;
		throw new MailError(
			"UNSUPPORTED_CONTENT",
			"Draft attachments or inline images exceed limits or have unsupported metadata. Read its text with get_message; edit or send it in Proton Mail.",
			"never",
			{ cause: error },
		);
	}
}

/** Reads a draft, authorizing its envelope before the fetch and its parsed sender after. */
export async function inspectDraft(
	client: ImapClient,
	input: GetMessageInput,
	accepts: MessageFilter,
	options: InspectOptions = {},
) {
	const summary = await fetchDraftSummary(client, input, accepts, options);
	const source = await fetchDraftSource(client, input.uid);
	const original = await parseMessageSource(source);
	const media = draftMedia(original);

	const parsedSummary = parsedMessageSummary(
		summary,
		input.uidValidity,
		original,
	);
	if (!accepts(input.mailbox, parsedSummary))
		throw new MailError(
			"POLICY_DENIED",
			"Fetched draft sender is not allowed by the read policy.",
			"configure",
		);
	return {
		original,
		media,
		summary: parsedSummary,
		fingerprint: hashContent(source.toString("base64")),
	};
}

export type InspectedDraft = Awaited<ReturnType<typeof inspectDraft>>;

function requireOwnSender(config: BridgeConfig, original: ParsedMail) {
	const from = parsedAddressEmails(original.from);
	const [sender] = from;
	if (
		from.length !== 1 ||
		!sender ||
		!config.ownAddresses.includes(sender.toLowerCase())
	)
		throw new MailError(
			"UNSUPPORTED_CONTENT",
			"Draft sender must be one of this account's configured own addresses. Configure bridge.ownAddresses in the server configuration for aliases.",
			"configure",
		);
}

export type DraftThreading = ReturnType<typeof draftThreading>;

export async function readDraftSnapshot(
	client: ImapClient,
	config: BridgeConfig,
	input: GetMessageInput,
	accepts: MessageFilter,
	recordedThreading: (
		messageId: string | undefined,
	) => Promise<DraftThreading | undefined> = async () => undefined,
) {
	const { original, fingerprint, media, summary } = await inspectDraft(
		client,
		input,
		accepts,
	);
	requireOwnSender(config, original);
	// Bridge discards a saved draft's threading; this server's journal keeps it.
	const threading =
		(await recordedThreading(original.messageId)) ?? draftThreading(original);

	const message = OutgoingMessageSchema.safeParse({
		from: original.from?.text,
		to: parsedAddressEmails(original.to),
		cc: parsedAddressEmails(original.cc),
		bcc: parsedAddressEmails(original.bcc),
		subject: draftSubject(original),
		text: draftBodyText(original),
		media,
		...threading,
		replyTo: original.replyTo?.text,
	});
	if (!message.success)
		throw new MailError(
			"UNSUPPORTED_CONTENT",
			"Draft has invalid recipients, unsafe headers, or a body exceeding 100,000 characters. Edit it in Proton Mail.",
			"never",
		);
	return {
		fingerprint,
		summary,
		message: message.data,
		draftMessageId: original.messageId,
	};
}

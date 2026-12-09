import type { FetchMessageObject } from "imapflow";
import type { ParsedMail } from "mailparser";
import {
	messageFlags,
	messageSummary,
	parsedAddressEmails,
	parsedAddressText,
	parsedMessageSummary,
	parseMessageSource,
	validDate,
} from "@/bridge/imap/serializers.js";
import type { ImapClient } from "@/bridge/imap/session.js";
import { countAttachments } from "@/mail/attachments/structure.js";
import type { GetMessageInput } from "@/mail/identity.js";
import {
	type MessageContent,
	type MessageSummary,
	withinMessageReadLimit,
} from "@/mail/message.js";
import { MailError } from "@/shared/mail-error.js";
import type { MessageCache } from "./cache.js";
import { composedHtmlText, markedHtmlText } from "./html-text.js";

export type MessageFilter = (
	mailbox: string,
	message: MessageSummary,
) => boolean;

export type ReadResult<T> =
	| { kind: "found"; value: T }
	| { kind: "not_found" }
	| { kind: "denied" }
	| { kind: "unavailable"; reason: string };

export const allowAllMessages: MessageFilter = () => true;

export const SUMMARY_FIELDS = {
	uid: true,
	envelope: true,
	flags: true,
	internalDate: true,
	size: true,
};

const FETCH_BATCH_SIZE = 200;

export function* uidBatches(uids: number[]) {
	for (let offset = 0; offset < uids.length; offset += FETCH_BATCH_SIZE) {
		yield uids.slice(offset, offset + FETCH_BATCH_SIZE);
	}
}

export function checkUidValidity(expected: string | undefined, actual: bigint) {
	if (expected === undefined || expected === actual.toString()) return;
	throw new MailError(
		"STALE_IDENTITY",
		"Mailbox UIDVALIDITY changed. Search again for the current message UID before retrying.",
		"refresh_identity",
	);
}

function messageIdsInHeader(headerValue: string) {
	const bracketed = headerValue.match(/<[^<>]+>/g);
	if (bracketed) return bracketed;
	const trimmed = headerValue.trim();
	return trimmed ? [trimmed] : [];
}

function headerValues(value: string | string[] | undefined) {
	if (Array.isArray(value)) return value;
	return value ? [value] : [];
}

export function parseMessageIds(value: string | string[] | undefined) {
	return [...new Set(headerValues(value).flatMap(messageIdsInHeader))];
}

function unavailable(reason: string): ReadResult<never> {
	return { kind: "unavailable", reason };
}

const LIST_UNSUBSCRIBE_LIMITS = { targets: 10, chars: 2_048 };

/**
 * The http(s) and mailto targets of List-Unsubscribe (RFC 2369: URIs in angle
 * brackets), schemes kept. Untrusted sender data, returned but never used.
 */
function listUnsubscribe(parsed: ParsedMail) {
	const targets = parsed.headerLines
		.filter((header) => header.key === "list-unsubscribe")
		.flatMap((header) =>
			[
				...header.line
					.replace(/^\s*list-unsubscribe\s*:/i, "")
					.replace(/\r?\n[ \t]+/g, " ")
					.matchAll(/<([^<>\s]+)>/g),
			].map((match) => match[1] ?? ""),
		)
		.filter(
			(target) =>
				/^(?:https?|mailto):/i.test(target) &&
				target.length <= LIST_UNSUBSCRIBE_LIMITS.chars,
		);
	const unique = [...new Set(targets)].slice(
		0,
		LIST_UNSUBSCRIBE_LIMITS.targets,
	);
	return unique.length > 0 ? { listUnsubscribe: unique } : {};
}

/** A real text/plain part is used as written; only HTML-only bodies are converted. */
function plainText(
	parsed: ParsedMail,
): Pick<MessageContent, "text" | "convertedHtml"> {
	if (parsed.text?.trim()) return { text: parsed.text };
	if (typeof parsed.html !== "string") return { text: "" };
	const marked = markedHtmlText(parsed.html);
	return {
		text: composedHtmlText(parsed.html),
		convertedHtml: { marked: marked.text, anchors: marked.anchors },
	};
}

/** Attachment counts for listed UIDs in the selected mailbox; structure is fetched only for these. */
export async function attachmentCounts(client: ImapClient, uids: number[]) {
	if (uids.length === 0) return new Map<number, number | undefined>();
	const fetched = await client.fetchAll(
		uids,
		{ uid: true, bodyStructure: true },
		{ uid: true },
	);
	return new Map(
		fetched.map((message) => [
			message.uid,
			countAttachments(message.bodyStructure),
		]),
	);
}

function messageContent(
	summary: MessageSummary,
	parsed: ParsedMail,
	fetched: FetchMessageObject,
): MessageContent {
	const attachmentCount = countAttachments(fetched.bodyStructure);
	return {
		...summary,
		...(attachmentCount === undefined ? {} : { attachmentCount }),
		subject: parsed.subject ?? fetched.envelope?.subject ?? "",
		messageId: parsed.messageId ?? fetched.envelope?.messageId,
		headers: {
			from: parsedAddressText(parsed.from),
			to: parsedAddressText(parsed.to),
			cc: parsedAddressText(parsed.cc),
			bcc: parsedAddressText(parsed.bcc),
			replyTo: parsedAddressText(parsed.replyTo),
			date: validDate(parsed.date)?.toISOString(),
			inReplyTo: parsed.inReplyTo ?? fetched.envelope?.inReplyTo,
			references: parseMessageIds(parsed.references),
			...listUnsubscribe(parsed),
		},
		addresses: {
			from: parsedAddressEmails(parsed.from),
			to: parsedAddressEmails(parsed.to),
			cc: parsedAddressEmails(parsed.cc),
			bcc: parsedAddressEmails(parsed.bcc),
			replyTo: parsedAddressEmails(parsed.replyTo),
		},
		...plainText(parsed),
	};
}

// Authorize the envelope before each fetch and the parsed sender before
// returning content.
export async function readMessage(
	client: ImapClient,
	input: GetMessageInput,
	accepts: MessageFilter,
	cache?: MessageCache,
): Promise<ReadResult<MessageContent>> {
	const mailbox = await client.mailboxOpen(input.mailbox, { readOnly: true });
	checkUidValidity(input.uidValidity, mailbox.uidValidity);
	const uidValidity = mailbox.uidValidity.toString();
	const acceptsEnvelope = (message: FetchMessageObject) =>
		accepts(input.mailbox, messageSummary(message, uidValidity));

	const summary = await client.fetchOne(String(input.uid), SUMMARY_FIELDS, {
		uid: true,
	});
	if (!summary) return { kind: "not_found" };
	if (!acceptsEnvelope(summary)) return { kind: "denied" };
	if (!withinMessageReadLimit(summary.size))
		return unavailable(
			"Message content exceeds the 10 MiB read limit or its size is unavailable. Read it in Proton Mail instead.",
		);

	const cached = cache?.get(input, summary.size);
	if (cached) {
		if (!accepts(input.mailbox, cached)) return { kind: "denied" };
		return {
			kind: "found",
			value: { ...cached, ...messageFlags(summary.flags) },
		};
	}

	const fetched = await client.fetchOne(
		String(input.uid),
		{ ...SUMMARY_FIELDS, source: true, bodyStructure: true },
		{ uid: true },
	);
	if (!fetched) return { kind: "not_found" };
	if (!acceptsEnvelope(fetched)) return { kind: "denied" };
	if (!fetched.source)
		throw new Error(
			`Proton Bridge returned no content for message UID ${input.uid}.`,
		);
	if (!withinMessageReadLimit(fetched.source.length))
		return unavailable(
			"Fetched message content exceeds the 10 MiB read limit. Read it in Proton Mail instead.",
		);

	const parsed = await parseMessageSource(fetched.source);
	const parsedSummary = parsedMessageSummary(fetched, uidValidity, parsed);
	if (!accepts(input.mailbox, parsedSummary)) return { kind: "denied" };

	const value = messageContent(parsedSummary, parsed, fetched);
	cache?.set(input, value);
	return { kind: "found", value };
}

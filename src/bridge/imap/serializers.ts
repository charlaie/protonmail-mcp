import type {
	FetchMessageObject,
	ListResponse,
	MessageAddressObject,
} from "imapflow";
import {
	type AddressObject,
	type EmailAddress,
	type ParsedMail,
	simpleParser,
} from "mailparser";
import type { MessageSummary } from "@/mail/message.js";

type ParsedAddresses = AddressObject | AddressObject[] | undefined;

export function validDate(value: unknown): Date | undefined {
	const date = typeof value === "string" ? new Date(value) : value;
	if (!(date instanceof Date) || Number.isNaN(date.getTime())) return undefined;
	return date;
}

export function messageReceivedTime(message: FetchMessageObject) {
	const received =
		validDate(message.internalDate) ?? validDate(message.envelope?.date);
	return received?.getTime() ?? 0;
}

function formatAddress({ name, address }: MessageAddressObject) {
	if (name && address) return `${name} <${address}>`;
	return address ?? name ?? "";
}

function formatAddresses(addresses?: MessageAddressObject[]): string[] {
	return (addresses ?? []).map(formatAddress).filter(Boolean);
}

function addressGroups(addresses: ParsedAddresses) {
	if (Array.isArray(addresses)) return addresses;
	return addresses ? [addresses] : [];
}

export function parsedAddressText(
	addresses: ParsedAddresses,
): string | undefined {
	if (!Array.isArray(addresses)) return addresses?.text;
	return addresses
		.map((address) => address.text)
		.filter(Boolean)
		.join(", ");
}

export function parsedAddressEmails(addresses: ParsedAddresses): string[] {
	return addressGroups(addresses).flatMap((group) =>
		addressEmails(group.value),
	);
}

function addressEmails(entries: EmailAddress[]): string[] {
	return entries.flatMap((entry) => {
		if (entry.group) return addressEmails(entry.group);
		return entry.address ? [entry.address.trim()] : [];
	});
}

function envelopeSenderEmails(message: FetchMessageObject) {
	return (message.envelope?.from ?? []).flatMap(({ address }) =>
		address ? [address.trim().toLowerCase()] : [],
	);
}

/**
 * Bridge marks nearly every message \Recent, which says nothing useful to a
 * reader, so it is left out; unread spells out the absence of \Seen.
 */
export function messageFlags(flags: Iterable<string> | undefined) {
	const current = [...(flags ?? [])];
	return {
		flags: current.filter((flag) => flag.toLowerCase() !== "\\recent"),
		unread: !current.some((flag) => flag.toLowerCase() === "\\seen"),
	};
}

export function messageSummary(
	message: FetchMessageObject,
	uidValidity: string,
): MessageSummary {
	const date =
		validDate(message.envelope?.date) ?? validDate(message.internalDate);
	return {
		uid: message.uid,
		uidValidity,
		subject: message.envelope?.subject ?? "",
		from: formatAddresses(message.envelope?.from),
		senderEmails: envelopeSenderEmails(message),
		to: formatAddresses(message.envelope?.to),
		cc: formatAddresses(message.envelope?.cc),
		date: date?.toISOString(),
		...messageFlags(message.flags),
		size: message.size,
	};
}

/** Parses fetched or composed MIME without deriving bodies or following links. */
export function parseMessageSource(source: Buffer) {
	return simpleParser(source, {
		skipHtmlToText: true,
		skipTextToHtml: true,
		skipImageLinks: true,
	});
}

/** Summary whose senders come from the parsed From header, not the IMAP envelope. */
export function parsedMessageSummary(
	message: FetchMessageObject,
	uidValidity: string,
	parsed: ParsedMail,
): MessageSummary {
	return {
		...messageSummary(message, uidValidity),
		senderEmails: parsedAddressEmails(parsed.from).map((address) =>
			address.toLowerCase(),
		),
	};
}

export function mailboxSummary(mailbox: ListResponse) {
	return {
		path: mailbox.path,
		name: mailbox.name,
		parentPath: mailbox.parentPath,
		delimiter: mailbox.delimiter,
		specialUse: mailbox.specialUse,
		flags: [...mailbox.flags],
		status: mailbox.status,
	};
}

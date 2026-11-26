import * as prompts from "@clack/prompts";
import { type ReadPolicy, RecipientLimitSchema } from "@/policy/schema.js";
import { parseSenderDomains, parseSenderEmails } from "@/policy/selection.js";
import { confirm, validatedText } from "./prompts.js";

type OutboundPolicy = ReadPolicy["outbound"];

function recipientLimit(value: string) {
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	const limit = RecipientLimitSchema.safeParse(Number(trimmed));
	if (!/^\d+$/.test(trimmed) || !limit.success)
		throw new Error("Enter a positive whole number, or leave blank.");
	return limit.data;
}

export async function chooseOutboundPolicy(
	existing: OutboundPolicy,
): Promise<OutboundPolicy> {
	if (
		!(await confirm(
			"Restrict who the assistant may send to or how many recipients it may use?",
			existing !== undefined,
		))
	)
		return undefined;

	let emails = existing?.allowedRecipientEmails.join(", ") ?? "";
	let domains = existing?.allowedRecipientDomains.join(", ") ?? "";
	let limit = existing?.maxRecipients?.toString() ?? "";
	while (true) {
		emails = await validatedText(
			"Allowed recipient addresses, comma-separated. Leave blank to skip.",
			emails,
			parseSenderEmails,
		);
		domains = await validatedText(
			"Allowed exact recipient domains, comma-separated. Leave blank to skip.",
			domains,
			parseSenderDomains,
		);
		limit = await validatedText(
			"Maximum total To, Cc, and Bcc recipients. Leave blank to skip.",
			limit,
			recipientLimit,
		);
		const allowedRecipientEmails = parseSenderEmails(emails);
		const allowedRecipientDomains = parseSenderDomains(domains);
		const maxRecipients = recipientLimit(limit);
		if (
			allowedRecipientEmails.length ||
			allowedRecipientDomains.length ||
			maxRecipients !== undefined
		)
			return { allowedRecipientEmails, allowedRecipientDomains, maxRecipients };

		prompts.log.error(
			"Enter at least one recipient restriction, or cancel setup.",
		);
	}
}

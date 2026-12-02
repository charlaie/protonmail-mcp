import { z } from "zod";
import { AttachmentPermissionSchema } from "@/mail/attachments/formats.js";
import { DomainSchema } from "./schema.js";

function splitCsv(value: string) {
	return value
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
}

export function parseSenderEmails(answer: string) {
	return z.array(z.email()).parse(splitCsv(answer));
}

export function parseSenderDomains(answer: string) {
	return z.array(DomainSchema).parse(splitCsv(answer));
}

export function parseAttachmentExtensions(answer: string) {
	const extensions = splitCsv(answer).map((extension) =>
		extension.toLowerCase(),
	);
	return [...new Set(z.array(AttachmentPermissionSchema).parse(extensions))];
}

import type { AddressObject } from "mailparser";
import nodemailer from "nodemailer";
import { parseMessageSource } from "@/bridge/imap/serializers.js";

let internalIds = 0;

function addressList(value: AddressObject | AddressObject[] | undefined) {
	const objects = Array.isArray(value) ? value : value ? [value] : [];
	return objects.flatMap((object) =>
		object.value.flatMap((address) =>
			address.address ? [address.address] : [],
		),
	);
}

/**
 * Re-serializes an APPENDed draft the way Proton Mail Bridge 3.27.2 served it
 * back in live testing: a display name on From, "(No Subject)" for an empty
 * subject, no Reply-To or In-Reply-To, References replaced by the draft's own
 * internal alias, a final line break on plain bodies, image drafts reduced to
 * HTML without custom part headers, and attachment charsets replaced by a
 * filename parameter. Message-ID, recipients, HTML and file bytes survive.
 */
export async function bridgeSavedDraft(source: Buffer) {
	const parsed = await parseMessageSource(source);
	const internalId = `bridge-draft-${++internalIds}`;
	const sender = addressList(parsed.from)[0];
	const hasInlineImages = parsed.attachments.some(
		(attachment) =>
			attachment.contentDisposition === "inline" || attachment.cid,
	);
	const text = parsed.text ?? "";
	const transport = nodemailer.createTransport({
		streamTransport: true,
		buffer: true,
		newline: "windows",
	});
	try {
		const info = await transport.sendMail({
			...(sender ? { from: { name: "Bridge User", address: sender } } : {}),
			to: addressList(parsed.to),
			cc: addressList(parsed.cc),
			bcc: addressList(parsed.bcc),
			subject: parsed.subject || "(No Subject)",
			messageId: parsed.messageId,
			references: [`<${internalId}@protonmail.internalid>`],
			headers: {
				"X-Pm-Internal-Id": internalId,
				...(parsed.messageId ? { "X-Pm-External-Id": parsed.messageId } : {}),
			},
			...(hasInlineImages && typeof parsed.html === "string"
				? { html: parsed.html }
				: { text: parsed.attachments.length ? text : `${text}\n` }),
			attachments: parsed.attachments.map((attachment) => ({
				filename: attachment.filename,
				content: attachment.content,
				contentType: `${attachment.contentType}; filename=${attachment.filename}`,
				contentDisposition:
					attachment.contentDisposition === "inline" ? "inline" : "attachment",
				...(attachment.cid ? { cid: attachment.cid } : {}),
			})),
			disableFileAccess: true,
			disableUrlAccess: true,
		});
		if (!Buffer.isBuffer(info.message))
			throw new Error("Fixture draft was not serialized as a buffer.");
		return info.message;
	} finally {
		transport.close();
	}
}

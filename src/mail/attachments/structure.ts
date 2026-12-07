import type { MessageStructureObject } from "imapflow";
import { ATTACHMENT_ID_PATTERN, MAX_ATTACHMENT_ID_LENGTH } from "./requests.js";

const MAX_MIME_NODES = 1000;

export type Attachment = {
	attachmentId: string;
	filename: string | undefined;
	contentType: string;
	size: number | undefined;
	charset: string | undefined;
};

function mimeStructureLimitError() {
	return new Error("Message MIME structure exceeds the inspection limit.");
}

function isValidAttachmentId(attachmentId: string) {
	return (
		attachmentId.length <= MAX_ATTACHMENT_ID_LENGTH &&
		ATTACHMENT_ID_PATTERN.test(attachmentId)
	);
}

function attachmentPartId(node: MessageStructureObject, isRoot: boolean) {
	// A single-part message root has no part number; IMAP addresses its body as part 1.
	const attachmentId = node.part ?? (isRoot ? "1" : undefined);
	if (attachmentId === undefined || !isValidAttachmentId(attachmentId))
		throw new Error(
			"Bridge returned an attachment without a valid part identity.",
		);
	return attachmentId;
}

function attachmentAt(
	node: MessageStructureObject,
	isRoot: boolean,
): Attachment | undefined {
	const filename =
		node.dispositionParameters?.filename ?? node.parameters?.name;
	const isAttachment =
		node.disposition?.toLowerCase() === "attachment" || filename !== undefined;
	if (!isAttachment) return undefined;

	return {
		attachmentId: attachmentPartId(node, isRoot),
		filename,
		contentType: node.type.toLowerCase(),
		size: node.size,
		charset: node.parameters?.charset,
	};
}

function requireUniqueAttachmentIds(attachments: Attachment[]) {
	const attachmentIds = new Set(
		attachments.map((attachment) => attachment.attachmentId),
	);
	if (attachmentIds.size !== attachments.length)
		throw new Error("Bridge returned duplicate attachment identities.");
}

/** Attachments in message order, stopping at each attachment or attached message. */
export function collectAttachments(
	structure: MessageStructureObject,
): Attachment[] {
	const attachments: Attachment[] = [];
	const pending = [structure];
	let visited = 0;

	while (pending.length > 0) {
		const node = pending.pop();
		if (!node) break;

		visited += 1;
		if (visited > MAX_MIME_NODES) throw mimeStructureLimitError();

		const attachment = attachmentAt(node, node === structure);
		if (attachment) {
			// Never inspect attachments nested inside an attached message or container.
			attachments.push(attachment);
			continue;
		}

		if (node.type.toLowerCase().startsWith("multipart/")) {
			const children = node.childNodes ?? [];
			if (visited + pending.length + children.length > MAX_MIME_NODES)
				throw mimeStructureLimitError();
			pending.push(...children.slice().reverse());
		}
	}

	requireUniqueAttachmentIds(attachments);
	return attachments;
}

/**
 * How many attachments list_attachments would report, for summaries. Absent
 * when the structure was not fetched or cannot be inspected.
 */
export function countAttachments(
	structure: MessageStructureObject | undefined,
) {
	if (!structure) return undefined;
	try {
		return collectAttachments(structure).length;
	} catch {
		return undefined;
	}
}

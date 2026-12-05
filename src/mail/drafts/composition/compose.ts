import type { ParsedMail } from "mailparser";
import nodemailer from "nodemailer";
import type { BridgeConfig } from "@/bridge/config.js";
import {
	parsedAddressText,
	parseMessageSource,
} from "@/bridge/imap/serializers.js";
import type {
	CreateDraftInput,
	EditDraftInput,
} from "@/mail/drafts/requests.js";
import {
	type DraftThreading,
	draftContentHash,
	draftSubject,
} from "@/mail/drafts/snapshots.js";
import {
	draftBodyText,
	mediaMailOptions,
	parsedMedia,
	verifyComposedMedia,
} from "@/mail/outgoing/media/mime.js";
import { mediaManifest, outgoingMedia } from "@/mail/outgoing/media/model.js";
import { resolveSender } from "@/mail/outgoing/senders.js";

export type CreateDraftLookupInput = CreateDraftInput & {
	mailbox: string;
	inReplyTo?: string[];
	references?: string[];
};

export type EditDraftLookupInput = EditDraftInput & { mailbox: string };

export type DraftComposition =
	| { kind: "create"; input: CreateDraftLookupInput }
	| {
			kind: "edit";
			input: EditDraftLookupInput;
			original: ParsedMail;
			/** The original's threading; Bridge drops it from saved drafts. */
			threading: DraftThreading;
	  };

function draftSender(config: BridgeConfig, composition: DraftComposition) {
	if (composition.kind === "create")
		return resolveSender(config, composition.input.from);
	return composition.original.from?.text ?? resolveSender(config, undefined);
}

function compositionThreading(composition: DraftComposition): DraftThreading {
	if (composition.kind === "edit") return composition.threading;
	return {
		inReplyTo: composition.input.inReplyTo ?? [],
		references: composition.input.references ?? [],
	};
}

function threadingHeaders({ inReplyTo, references }: DraftThreading) {
	return {
		...(inReplyTo.length ? { inReplyTo: inReplyTo.join(" ") } : {}),
		...(references.length ? { references } : {}),
	};
}

/** Explicit media fields replace the original's parts; omitted fields keep them. */
function draftMedia(composition: DraftComposition) {
	const { input } = composition;
	const originalMedia =
		composition.kind === "edit" ? parsedMedia(composition.original) : [];
	return outgoingMedia({
		attachments:
			input.attachments ??
			originalMedia
				.filter((part) => part.kind === "attachment")
				.map((part) => part.file),
		inlineImages:
			input.inlineImages ??
			originalMedia
				.filter((part) => part.kind === "inline")
				.map((part) => part.file),
	});
}

// Composition is completed before the durable APPEND claim. Recovery never recomposes or appends.
export async function composeDraft(
	config: BridgeConfig,
	composition: DraftComposition,
) {
	const { input } = composition;
	const original =
		composition.kind === "edit" ? composition.original : undefined;
	const messageId = `<draft-${input.operationId}@protonmail-mcp.local>`;
	const media = draftMedia(composition);
	const text = input.text ?? (original ? draftBodyText(original) : "");
	const threading = compositionThreading(composition);

	const transport = nodemailer.createTransport({
		streamTransport: true,
		buffer: true,
		newline: "windows",
	});
	try {
		const info = await transport.sendMail({
			from: draftSender(config, composition),
			to: input.to ?? parsedAddressText(original?.to),
			cc: input.cc ?? parsedAddressText(original?.cc),
			bcc: input.bcc ?? parsedAddressText(original?.bcc),
			subject: input.subject ?? (original ? draftSubject(original) : ""),
			...mediaMailOptions(text, media),
			messageId,
			...threadingHeaders(threading),
			replyTo: original?.replyTo?.text,
		});
		if (!Buffer.isBuffer(info.message))
			throw new Error("Unable to compose draft message as a buffer.");

		const parsed = await parseMessageSource(info.message);
		verifyComposedMedia(parsed, media);
		return {
			content: info.message,
			messageId,
			media: mediaManifest(media),
			threading,
			contentHash: draftContentHash(parsed),
		};
	} finally {
		transport.close();
	}
}

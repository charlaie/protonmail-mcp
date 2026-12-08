import type { FetchMessageObject } from "imapflow";
import { z } from "zod";
import {
	messageReceivedTime,
	messageSummary,
} from "@/bridge/imap/serializers.js";
import type { ImapClient } from "@/bridge/imap/session.js";
import { GetMessageSchema } from "@/mail/identity.js";
import { MessageSummarySchema } from "@/mail/message.js";
import { listPage } from "@/mail/reading/list-page.js";
import { boundedMessage } from "@/mail/reading/view.js";
import { hashContent } from "@/shared/content-hash.js";
import {
	SEARCH_CURSOR_TTL_MS,
	type SearchCursorCodec,
	type SearchMailboxState,
	type SearchPosition,
} from "./cursor.js";
import {
	attachmentCounts,
	checkUidValidity,
	type MessageFilter,
	SUMMARY_FIELDS,
	uidBatches,
} from "./messages.js";
import {
	ALLOWED_MAILBOXES,
	type SearchMessagesInput,
	searchMailboxes,
} from "./requests.js";
import { buildSearchQuery } from "./search.js";

const WithheldSchema = z
	.object({
		senderPolicy: z
			.number()
			.int()
			.positive()
			.optional()
			.describe(
				"Matching messages left out because the read policy does not allow their sender.",
			),
		newArrivals: z
			.number()
			.int()
			.positive()
			.optional()
			.describe(
				"Allowed matching messages that arrived after this search's first page. Omit cursor to restart and include them.",
			),
	})
	.optional()
	.describe(
		"Counts of matching messages this search leaves out, across all of its pages. Absent when nothing is left out.",
	);
const pageFields = {
	nextCursor: z.string().nullable(),
	withheld: WithheldSchema,
};
export const SearchPageSchema = z.discriminatedUnion("projection", [
	z.object({
		...pageFields,
		projection: z.literal("summary"),
		messages: z.array(
			MessageSummarySchema.extend({ mailbox: GetMessageSchema.shape.mailbox }),
		),
	}),
	z.object({
		...pageFields,
		projection: z.literal("ids"),
		messages: z.array(GetMessageSchema),
	}),
]);
type SearchPage = z.infer<typeof SearchPageSchema>;
export type SearchPresentation = "mcp" | "diagnostic";

type Match = {
	mailbox: string;
	uidValidity: string;
	position: SearchPosition;
	message: FetchMessageObject;
};

function position(message: FetchMessageObject, mailbox: number) {
	return { time: messageReceivedTime(message), uid: message.uid, mailbox };
}
/** Newest received first, then descending UID, then request mailbox order. */
function compare(left: SearchPosition, right: SearchPosition) {
	return (
		right.time - left.time ||
		right.uid - left.uid ||
		left.mailbox - right.mailbox
	);
}

/**
 * Re-scan current matches in every requested mailbox, retaining only one
 * page plus lookahead in merged received order. Each mailbox keeps its own
 * UIDVALIDITY and the UID ceiling fixed by the first page.
 */
export async function searchMessagePage(input: {
	client: ImapClient;
	request: SearchMessagesInput;
	accepts: MessageFilter;
	account: string;
	policyFingerprint: string;
	cursors: SearchCursorCodec;
	presentation?: SearchPresentation;
	/** The policy's searchable mailboxes, for mailboxes: "allowed". */
	allowedMailboxes?: string[];
}): Promise<SearchPage> {
	const { client, request, accepts, cursors } = input;
	const presentation = input.presentation ?? "mcp";
	const mailboxes = searchMailboxes(request, input.allowedMailboxes);
	const query = buildSearchQuery(request);
	const binding = hashContent({
		account: input.account,
		policy: input.policyFingerprint,
		// "allowed" is its own search; a changed allowed set ends its cursors.
		mailboxes:
			request.mailboxes === ALLOWED_MAILBOXES
				? { [ALLOWED_MAILBOXES]: mailboxes }
				: mailboxes,
		query,
		projection: request.projection,
		limit: request.limit,
		presentation,
	});
	const cursor =
		request.cursor === undefined
			? undefined
			: cursors.decode({ token: request.cursor, binding });
	const expiresAt = cursor?.expiresAt ?? cursors.now() + SEARCH_CURSOR_TTL_MS;
	const states: SearchMailboxState[] = [];
	let newest: Match[] = [];
	let senderPolicy = 0;
	let newArrivals = 0;

	for (const [index, mailbox] of mailboxes.entries()) {
		const opened = await client.mailboxOpen(mailbox, { readOnly: true });
		const [priorValidity, priorCeiling] = cursor?.mailboxes[index] ?? [];
		checkUidValidity(priorValidity, opened.uidValidity);
		const uidValidity = opened.uidValidity.toString();
		const ceiling = priorCeiling ?? Math.max(0, opened.uidNext - 1);
		states.push([uidValidity, ceiling]);
		const uids = await client.search(query, { uid: true });
		if (!uids)
			throw new Error(
				"Proton Bridge could not complete the message search. Try again.",
			);
		const allowed = (message: FetchMessageObject) =>
			accepts(mailbox, messageSummary(message, uidValidity));
		// Metadata is fetched in bounded batches; only the newest matches are kept.
		for (const batch of uidBatches(uids)) {
			const fetched = await client.fetchAll(batch, SUMMARY_FIELDS, {
				uid: true,
			});
			const matches: Match[] = [];
			for (const message of fetched) {
				if (message.uid > ceiling) {
					if (allowed(message)) newArrivals++;
					continue;
				}
				if (!allowed(message)) {
					senderPolicy++;
					continue;
				}
				const at = position(message, index);
				if (cursor === undefined || compare(at, cursor.after) > 0)
					matches.push({ mailbox, uidValidity, position: at, message });
			}
			newest = [...newest, ...matches]
				.sort((left, right) => compare(left.position, right.position))
				.slice(0, request.limit + 1);
		}
	}

	const withheld = {
		// Reported for text filters too, by the owner's choice: a caller learns
		// that matching mail was hidden, at the cost of revealing that mail from
		// disallowed senders matches the filter.
		...(senderPolicy > 0 ? { senderPolicy } : {}),
		...(newArrivals > 0 ? { newArrivals } : {}),
	};
	const counts = Object.keys(withheld).length > 0 ? { withheld } : {};
	const page = newest.slice(0, request.limit);
	function nextCursor(count: number) {
		const last = page[count - 1];
		return newest.length > count && last
			? cursors.encode({
					version: 3,
					binding,
					mailboxes: states,
					expiresAt,
					after: last.position,
				})
			: null;
	}
	function withinBudget<Item>(messages: Item[]) {
		return presentation === "mcp"
			? listPage(messages, { offset: 0, limit: request.limit }).items
			: messages;
	}
	if (request.projection === "ids") {
		const messages = withinBudget(
			page.map(({ mailbox, uidValidity, message }) => ({
				mailbox,
				uid: message.uid,
				uidValidity,
			})),
		);
		return {
			projection: "ids",
			nextCursor: nextCursor(messages.length),
			...counts,
			messages,
		};
	}
	const structure = await pageAttachmentCounts(client, page, mailboxes.at(-1));
	const summaries = page.map(({ mailbox, uidValidity, message }) => {
		const attachmentCount = structure.get(
			JSON.stringify([mailbox, message.uid]),
		);
		return {
			mailbox,
			...messageSummary(message, uidValidity),
			...(attachmentCount === undefined ? {} : { attachmentCount }),
		};
	});
	const messages = withinBudget(
		presentation === "mcp" ? summaries.map(boundedMessage) : summaries,
	);
	return {
		projection: "summary",
		nextCursor: nextCursor(messages.length),
		...counts,
		messages,
	};
}

/**
 * Attachment counts for one page; structure is too costly to fetch for every
 * match. Mailboxes other than the one still selected are selected again, and
 * a mailbox whose UIDVALIDITY changed meanwhile reports no counts.
 */
async function pageAttachmentCounts(
	client: ImapClient,
	page: Match[],
	selected: string | undefined,
) {
	const counts = new Map<string, number | undefined>();
	let current = selected;
	for (const mailbox of new Set(page.map((match) => match.mailbox))) {
		const matches = page.filter((match) => match.mailbox === mailbox);
		if (mailbox !== current) {
			const opened = await client.mailboxOpen(mailbox, { readOnly: true });
			current = mailbox;
			if (opened.uidValidity.toString() !== matches[0]?.uidValidity) continue;
		}
		const found = await attachmentCounts(
			client,
			matches.map(({ message }) => message.uid),
		);
		for (const [uid, count] of found)
			counts.set(JSON.stringify([mailbox, uid]), count);
	}
	return counts;
}

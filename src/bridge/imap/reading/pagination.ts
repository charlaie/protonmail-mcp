import type { FetchMessageObject } from "imapflow";
import { z } from "zod";
import {
	messageReceivedTime,
	messageSummary,
} from "@/bridge/imap/serializers.js";
import type { ImapClient } from "@/bridge/imap/session.js";
import { countAttachments } from "@/mail/attachments/structure.js";
import { GetMessageSchema } from "@/mail/identity.js";
import { MessageSummarySchema } from "@/mail/message.js";
import { listPage } from "@/mail/reading/list-page.js";
import { boundedMessage } from "@/mail/reading/view.js";
import { hashContent } from "@/shared/content-hash.js";
import {
	SEARCH_CURSOR_TTL_MS,
	type SearchCursorCodec,
	type SearchPosition,
} from "./cursor.js";
import {
	checkUidValidity,
	type MessageFilter,
	SUMMARY_FIELDS,
	uidBatches,
} from "./messages.js";
import type { SearchMessagesInput } from "./requests.js";
import { buildSearchQuery } from "./search.js";

const pageFields = { nextCursor: z.string().nullable() };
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

function position(message: FetchMessageObject): SearchPosition {
	return { time: messageReceivedTime(message), uid: message.uid };
}
function compare(left: SearchPosition, right: SearchPosition) {
	return right.time - left.time || right.uid - left.uid;
}

/** Fetches summaries in bounded batches, retaining only the `count` newest matches. */
async function newestMatches(
	client: ImapClient,
	uids: number[],
	count: number,
	matches: (message: FetchMessageObject) => boolean,
) {
	let newest: FetchMessageObject[] = [];
	for (const batch of uidBatches(uids)) {
		const fetched = await client.fetchAll(batch, SUMMARY_FIELDS, { uid: true });
		newest = [...newest, ...fetched.filter(matches)]
			.sort((left, right) => compare(position(left), position(right)))
			.slice(0, count);
	}
	return newest;
}

/** Attachment counts for one page; structure is too costly to fetch for every match. */
async function attachmentCounts(client: ImapClient, uids: number[]) {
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

/** Re-scan current matches, retaining only one page plus lookahead in received order. */
export async function searchMessagePage(input: {
	client: ImapClient;
	request: SearchMessagesInput;
	accepts: MessageFilter;
	account: string;
	policyFingerprint: string;
	cursors: SearchCursorCodec;
	presentation?: SearchPresentation;
}): Promise<SearchPage> {
	const { client, request, accepts, cursors } = input;
	const presentation = input.presentation ?? "mcp";
	const query = buildSearchQuery(request);
	const binding = hashContent({
		account: input.account,
		policy: input.policyFingerprint,
		mailbox: request.mailbox,
		query,
		projection: request.projection,
		limit: request.limit,
		presentation,
	});
	const cursor =
		request.cursor === undefined
			? undefined
			: cursors.decode({ token: request.cursor, binding });
	const mailbox = await client.mailboxOpen(request.mailbox, { readOnly: true });
	checkUidValidity(cursor?.uidValidity, mailbox.uidValidity);
	const uidValidity = mailbox.uidValidity.toString();
	const ceiling = cursor?.ceiling ?? mailbox.uidNext - 1;
	const expiresAt = cursor?.expiresAt ?? cursors.now() + SEARCH_CURSOR_TTL_MS;
	const uids = await client.search(query, { uid: true });
	if (!uids)
		throw new Error(
			"Proton Bridge could not complete the message search. Try again.",
		);
	const newest = await newestMatches(
		client,
		uids.filter((uid) => uid <= ceiling),
		request.limit + 1,
		(message) =>
			message.uid <= ceiling &&
			(cursor === undefined || compare(position(message), cursor.after) > 0) &&
			accepts(request.mailbox, messageSummary(message, uidValidity)),
	);
	const page = newest.slice(0, request.limit);
	function nextCursor(count: number) {
		const last = page[count - 1];
		return newest.length > count && last
			? cursors.encode({
					version: 1,
					binding,
					uidValidity,
					ceiling,
					expiresAt,
					after: position(last),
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
			page.map(({ uid }) => ({
				mailbox: request.mailbox,
				uid,
				uidValidity,
			})),
		);
		return {
			projection: "ids",
			nextCursor: nextCursor(messages.length),
			messages,
		};
	}
	const counts = await attachmentCounts(
		client,
		page.map(({ uid }) => uid),
	);
	const summaries = page.map((message) => {
		const attachmentCount = counts.get(message.uid);
		return {
			mailbox: request.mailbox,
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
		messages,
	};
}

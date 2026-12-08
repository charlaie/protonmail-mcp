import type { BridgeConfig } from "@/bridge/config.js";
import { createMessageCache } from "@/bridge/imap/reading/cache.js";
import { createSearchCursorCodec } from "@/bridge/imap/reading/cursor.js";
import {
	type MessageFilter,
	readMessage,
} from "@/bridge/imap/reading/messages.js";
import {
	type SearchPresentation,
	searchMessagePage,
} from "@/bridge/imap/reading/pagination.js";
import type { SearchMessagesInput } from "@/bridge/imap/reading/requests.js";
import {
	getThread,
	type ThreadLookupInput,
} from "@/bridge/imap/threads/reconstruct.js";
import type { AttachmentPermission } from "@/mail/attachments/formats.js";
import {
	type AttachmentReadOptions,
	getAttachment,
	getAttachmentMetadata,
	listAttachments,
} from "@/mail/attachments/incoming.js";
import type { GetAttachmentInput } from "@/mail/attachments/requests.js";
import { createDraftService } from "@/mail/drafts/service.js";
import type { GetMessageInput } from "@/mail/identity.js";
import {
	type CreateMailboxInput,
	createMailbox,
} from "@/mail/inbox/creation.js";
import { createInboxService } from "@/mail/inbox/service.js";
import type { DraftStore } from "@/operations/sqlite/drafts.js";
import type { InboxStore } from "@/operations/sqlite/inbox.js";
import { findMessageCopies } from "./message-copies.js";
import { mailboxSummary } from "./serializers.js";
import {
	createImapSession,
	type ImapClient,
	type ImapSession,
} from "./session.js";

/** Paths that hold messages, without per-mailbox STATUS. */
async function listSelectableMailboxes(client: ImapClient) {
	const mailboxes = await client.list();
	return mailboxes
		.filter((mailbox) => !mailbox.flags.has("\\Noselect"))
		.map((mailbox) => mailbox.path);
}

async function listMailboxes(client: ImapClient) {
	const mailboxes = await client.list({
		statusQuery: { messages: true, unseen: true, uidNext: true },
	});
	return mailboxes.map(mailboxSummary);
}

export function createImapService(
	config: BridgeConfig,
	dependencies: {
		run?: ImapSession;
		draftStore?: DraftStore;
		inboxStore?: InboxStore;
	} = {},
) {
	const run = dependencies.run ?? createImapSession(config);
	const cursors = createSearchCursorCodec();
	const cache = createMessageCache();
	return {
		createMailbox: (
			input: CreateMailboxInput,
			authorize: () => Promise<void>,
		) => createMailbox(run, input, authorize),

		inbox: createInboxService(config, run, dependencies.inboxStore),

		listMailboxes: () => run(listMailboxes),

		listSelectableMailboxes: () => run(listSelectableMailboxes),

		searchMessages: (
			request: SearchMessagesInput,
			accepts: MessageFilter,
			policyFingerprint: string,
			options: {
				presentation?: SearchPresentation;
				allowedMailboxes?: string[];
			} = {},
		) =>
			run((client) =>
				searchMessagePage({
					client,
					request,
					accepts,
					account: config.user,
					policyFingerprint,
					cursors,
					...options,
				}),
			),

		getMessage: (
			input: GetMessageInput,
			accepts: MessageFilter,
			options: { reuseContent?: boolean } = {},
		) =>
			run((client) =>
				readMessage(
					client,
					input,
					accepts,
					options.reuseContent ? cache : undefined,
				),
			),

		listAttachments: (
			input: GetMessageInput,
			accepts: MessageFilter,
			allowed: AttachmentPermission[],
		) => run((client) => listAttachments(client, input, accepts, allowed)),

		getAttachment: (
			input: GetAttachmentInput,
			accepts: MessageFilter,
			options: AttachmentReadOptions,
		) => run((client) => getAttachment(client, input, accepts, options)),

		getAttachmentMetadata: (
			input: GetAttachmentInput,
			accepts: MessageFilter,
			allowed: AttachmentPermission[],
		) =>
			run((client) => getAttachmentMetadata(client, input, accepts, allowed)),

		drafts: createDraftService(config, run, dependencies.draftStore),

		findSentCopies: (
			mailbox: string,
			messageId: string,
			accepts: MessageFilter,
		) =>
			run((client) => findMessageCopies(client, mailbox, messageId, accepts)),

		getThread: (input: ThreadLookupInput, accepts: MessageFilter) =>
			run((client) => getThread(client, input, accepts, cache)),
	};
}

export type ImapService = ReturnType<typeof createImapService>;

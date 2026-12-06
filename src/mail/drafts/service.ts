import type { MailboxObject } from "imapflow";
import type { ParsedMail } from "mailparser";
import type { MailWriteAuthorization } from "@/bridge/authorization.js";
import type { BridgeConfig } from "@/bridge/config.js";
import { findMessageCopies } from "@/bridge/imap/message-copies.js";
import {
	allowAllMessages,
	checkUidValidity,
	type MessageFilter,
} from "@/bridge/imap/reading/messages.js";
import { parsedAddressEmails } from "@/bridge/imap/serializers.js";
import type { ImapClient, ImapSession } from "@/bridge/imap/session.js";
import {
	type CreateDraftLookupInput,
	composeDraft,
	type DraftComposition,
	type EditDraftLookupInput,
} from "@/mail/drafts/composition/compose.js";
import type { GetMessageInput } from "@/mail/identity.js";
import { draftBodyText } from "@/mail/outgoing/media/mime.js";
import { mediaManifest } from "@/mail/outgoing/media/model.js";
import { operationLookup } from "@/operations/identity.js";
import {
	createDraftStore,
	type DraftStore,
} from "@/operations/sqlite/drafts.js";
import { hashContent } from "@/shared/content-hash.js";
import { safeErrorMessage } from "@/shared/errors.js";
import { MailError } from "@/shared/mail-error.js";
import type { DraftOperation } from "./model.js";
import {
	type DeleteDraftRequest,
	draftReference,
	type EditDraftRequest,
	type GetDraftInput,
} from "./requests.js";
import {
	type DraftThreading,
	draftContentHash,
	draftSubject,
	draftThreading,
	type InspectedDraft,
	inspectDraft,
	readDraftSnapshot,
} from "./snapshots.js";

type DraftLookupInput = CreateDraftLookupInput | EditDraftLookupInput;
type DraftRecord = Omit<DraftOperation, "draftId">;
type ComposedDraft = Awaited<ReturnType<typeof composeDraft>>;

type EditSource = Extract<DraftOperation["source"], { kind: "edit" }>;

type SavedRevision = { identity: GetMessageInput; revision: string };

type SnapshotDeletion =
	| { status: "deleted" }
	| { status: "retained"; reason: string };

function isEdit(input: DraftLookupInput): input is EditDraftLookupInput {
	return "uid" in input;
}

function matchesRecordedContent(original: ParsedMail, record: DraftRecord) {
	return (
		original.messageId === record.messageId &&
		draftContentHash(original) === record.contentHash
	);
}

/** Cleanup reads a draft that may already be gone or left flagged by a failed EXPUNGE. */
async function inspectDraftForCleanup(
	client: ImapClient,
	identity: GetMessageInput,
	accepts: MessageFilter,
) {
	try {
		return await inspectDraft(client, identity, accepts, {
			allowPendingDeletion: true,
		});
	} catch (error) {
		if (error instanceof MailError && error.code === "NOT_FOUND")
			return undefined;
		throw error;
	}
}

async function inspectEditTarget(
	client: ImapClient,
	input: EditDraftLookupInput,
	accepts: MessageFilter,
): Promise<InspectedDraft> {
	const inspected = await inspectDraft(client, input, accepts);
	if (inspected.fingerprint !== input.expectedRevision)
		throw new MailError(
			"DRAFT_CHANGED",
			"Draft revision changed. Read get_draft again before editing.",
			"refresh_identity",
		);
	if (!client.capabilities.has("UIDPLUS"))
		throw new MailError(
			"OPERATION_FAILED",
			"Draft editing requires UIDPLUS. Edit the draft in Proton Mail.",
			"never",
		);
	return inspected;
}

type RecordedThreading = (
	messageId: string | undefined,
) => Promise<DraftThreading | undefined>;

async function prepareComposition(
	client: ImapClient,
	input: DraftLookupInput,
	accepts: MessageFilter,
	recordedThreading: RecordedThreading,
): Promise<{ composition: DraftComposition; inspected?: InspectedDraft }> {
	if (!isEdit(input)) return { composition: { kind: "create", input } };
	const inspected = await inspectEditTarget(client, input, accepts);
	const { original } = inspected;
	const threading =
		(await recordedThreading(original.messageId)) ?? draftThreading(original);
	return {
		composition: { kind: "edit", input, original, threading },
		inspected,
	};
}

function draftSource(input: DraftLookupInput): DraftOperation["source"] {
	if (!isEdit(input)) return { kind: "create" };
	return {
		kind: "edit",
		mailbox: input.mailbox,
		uid: input.uid,
		uidValidity: input.uidValidity,
		revision: input.expectedRevision,
	};
}

function draftRecord(
	input: DraftLookupInput,
	request: object,
	composed: ComposedDraft,
): DraftRecord {
	const now = new Date().toISOString();
	return {
		operationId: input.operationId,
		requestHash: hashContent(request),
		messageId: composed.messageId,
		contentHash: composed.contentHash,
		media: composed.media,
		threading: composed.threading,
		mailbox: input.mailbox,
		source: draftSource(input),
		createdAt: now,
		updatedAt: now,
		outcome: { status: "appending" },
	};
}

/**
 * Returns the verified replacement, or undefined when APPEND or its
 * verification is unconfirmed. The library can fail after the server accepted
 * the message, so every such failure leaves the claim for reconciliation.
 */
async function appendAndVerify(
	client: ImapClient,
	selected: MailboxObject,
	record: DraftRecord,
	content: Buffer,
	accepts: MessageFilter,
): Promise<SavedRevision | undefined> {
	try {
		const appended = await client.append(
			record.mailbox,
			content,
			["\\Seen", "\\Draft"],
			new Date(),
		);
		if (!appended || appended.uid === undefined) return undefined;

		const identity = {
			mailbox: record.mailbox,
			uid: appended.uid,
			uidValidity: (appended.uidValidity ?? selected.uidValidity).toString(),
		};
		const persisted = await inspectDraft(client, identity, accepts);
		if (!matchesRecordedContent(persisted.original, record)) return undefined;
		return { identity, revision: persisted.fingerprint };
	} catch {
		return undefined;
	}
}

const DELETE_ATTEMPTS = 2;

/**
 * Bridge can fail a UID EXPUNGE after STORE \\Deleted succeeded, or report a
 * failure for an expunge it completed. A false result is checked against the
 * mailbox and retried once; UIDPLUS limits each EXPUNGE to this UID.
 */
async function deleteConfirmed(client: ImapClient, uid: number) {
	for (let attempt = 0; attempt < DELETE_ATTEMPTS; attempt++) {
		if (await client.messageDelete(uid, { uid: true })) return true;
		const remaining = await client.fetchOne(uid, { uid: true }, { uid: true });
		if (!remaining) return true;
	}
	return false;
}

async function deleteReplacedOriginal(
	client: ImapClient,
	source: EditSource,
	replacement: SavedRevision,
	accepts: MessageFilter,
	authorize: MailWriteAuthorization,
) {
	const target = await inspectDraft(client, replacement.identity, accepts);
	if (target.fingerprint !== replacement.revision)
		throw new MailError(
			"DRAFT_CHANGED",
			"Replacement draft changed. Original was retained.",
			"reconcile",
		);

	const selected = await client.mailboxOpen(source.mailbox);
	checkUidValidity(source.uidValidity, selected.uidValidity);
	if (!client.capabilities.has("UIDPLUS"))
		throw new MailError(
			"OPERATION_FAILED",
			"UIDPLUS is required for cleanup. Delete the original in Proton Mail.",
			"reconcile",
		);

	const current = await inspectDraftForCleanup(client, source, accepts);
	if (!current) return;
	if (current.fingerprint !== source.revision)
		throw new MailError(
			"DRAFT_CHANGED",
			"Original draft changed. Cleanup retained it; inspect both drafts in Proton Mail.",
			"reconcile",
		);

	await authorize(source.mailbox, [target.summary, current.summary]);
	if (!(await deleteConfirmed(client, source.uid)))
		throw new MailError(
			"OPERATION_FAILED",
			"Original draft deletion was not confirmed.",
			"reconcile",
		);
}

async function deleteSnapshotIfUnchanged(
	client: ImapClient,
	input: GetMessageInput,
	fingerprint: string,
	accepts: MessageFilter,
	authorize: MailWriteAuthorization,
): Promise<SnapshotDeletion> {
	const current = await inspectDraftForCleanup(client, input, accepts);
	if (!current) return { status: "deleted" };
	if (current.fingerprint !== fingerprint)
		return {
			status: "retained",
			reason:
				"Draft changed after approval. It was retained; email acceptance is already recorded. Do not resend.",
		};
	if (!client.capabilities.has("UIDPLUS"))
		return {
			status: "retained",
			reason:
				"UIDPLUS is unavailable. Delete the sent draft in Proton Mail; do not resend.",
		};

	await authorize(input.mailbox, [current.summary]);
	if (!(await deleteConfirmed(client, input.uid)))
		throw new MailError(
			"OPERATION_FAILED",
			"Draft deletion was not confirmed.",
			"reconcile",
		);
	return { status: "deleted" };
}

export type DraftDeletion = { status: "deleted" | "already_absent" };

/**
 * Deletes a draft only at the revision the agent read. A missing UID is
 * reported as already absent rather than an error so retries stay safe.
 */
async function deleteDraftAtRevision(
	client: ImapClient,
	input: GetMessageInput,
	expectedRevision: string,
	accepts: MessageFilter,
	authorize: MailWriteAuthorization,
	reserve: (messageId: string | undefined) => Promise<{
		confirm: () => Promise<void>;
		release: () => Promise<void>;
	}>,
): Promise<DraftDeletion> {
	const current = await inspectDraftForCleanup(client, input, accepts);
	if (!current) return { status: "already_absent" };
	if (current.fingerprint !== expectedRevision)
		throw new MailError(
			"DRAFT_CHANGED",
			"Draft revision changed. Nothing was deleted. Read get_draft again and confirm with the user before deleting.",
			"refresh_identity",
		);
	if (!client.capabilities.has("UIDPLUS"))
		throw new MailError(
			"OPERATION_FAILED",
			"Draft deletion requires UIDPLUS. Delete the draft in Proton Mail.",
			"never",
		);
	const { confirm, release } = await reserve(current.original.messageId);
	try {
		// Another process may have changed the draft before the reservation.
		const reserved = await inspectDraftForCleanup(client, input, accepts);
		if (!reserved) return { status: "already_absent" };
		if (reserved.fingerprint !== expectedRevision)
			throw new MailError(
				"DRAFT_CHANGED",
				"Draft revision changed. Nothing was deleted. Read get_draft again and confirm with the user before deleting.",
				"refresh_identity",
			);
		await authorize(input.mailbox, [reserved.summary]);
		await confirm();
		if (!(await deleteConfirmed(client, input.uid)))
			throw new MailError(
				"OPERATION_FAILED",
				"Draft deletion was not confirmed. Retry with the same arguments; an absent draft is reported as already_absent.",
				"safe",
			);
	} finally {
		await release();
	}
	return { status: "deleted" };
}

async function findAppendedCopies(
	client: ImapClient,
	record: DraftOperation,
	accepts: MessageFilter,
) {
	const identities = await findMessageCopies(
		client,
		record.mailbox,
		record.messageId,
		accepts,
	);
	const verified: SavedRevision[] = [];
	for (const identity of identities) {
		const draft = await inspectDraft(client, identity, accepts);
		if (!matchesRecordedContent(draft.original, record))
			throw new MailError(
				"OPERATION_CONFLICT",
				"Draft recovery found the operation Message-ID with different content. Inspect Drafts in Proton Mail.",
				"reconcile",
			);
		verified.push({ identity, revision: draft.fingerprint });
	}
	return verified;
}

export function createDraftService(
	config: BridgeConfig,
	run: ImapSession,
	store: DraftStore = createDraftStore(config.user),
) {
	const recordedThreading: RecordedThreading = async (messageId) =>
		messageId === undefined ? undefined : store.threading(messageId);

	const { get, existing } = operationLookup((id) => store.get(id), {
		notFound: "Draft operation was not found for this account.",
		conflict:
			"Draft operation ID belongs to another request. Inspect its saved outcome.",
	});

	async function cleanup(
		record: DraftOperation,
		accepts: MessageFilter,
		authorize: MailWriteAuthorization,
	) {
		// Only an edit whose replacement is saved still has an original to delete.
		if (
			record.source.kind !== "edit" ||
			(record.outcome.status !== "saved" &&
				record.outcome.status !== "cleanup_failed")
		)
			return record;

		await store.checkSchema();
		const source = record.source;
		const replacement = record.outcome;
		try {
			await run((client) =>
				deleteReplacedOriginal(client, source, replacement, accepts, authorize),
			);
		} catch (error) {
			return store.cleanup(record.operationId, {
				status: "cleanup_failed",
				reason: safeErrorMessage(error, config.password),
			});
		}
		return store.cleanup(record.operationId, { status: "completed" });
	}

	async function appendClaimedDraft(
		client: ImapClient,
		input: DraftLookupInput,
		request: object,
		accepts: MessageFilter,
		authorize: MailWriteAuthorization,
	) {
		const selected = await client.mailboxOpen(input.mailbox);
		const { composition, inspected } = await prepareComposition(
			client,
			input,
			accepts,
			recordedThreading,
		);
		const composed = await composeDraft(config, composition);

		const record = draftRecord(input, request, composed);
		if (!(await store.claim(record, inspected?.original.messageId)))
			return get(input.operationId);
		// The journal claim precedes the external write. A crash or lost acknowledgment never authorizes another APPEND.
		try {
			await authorize(input.mailbox, inspected ? [inspected.summary] : []);
		} catch (error) {
			// This owner has not invoked APPEND. Keep the UUID terminal while
			// releasing the original message for a newly reviewed operation.
			return store.reject(
				input.operationId,
				safeErrorMessage(error, config.password),
			);
		}

		const saved = await appendAndVerify(
			client,
			selected,
			record,
			composed.content,
			accepts,
		);
		if (!saved) return get(input.operationId);
		try {
			return await store.saved(
				input.operationId,
				saved.identity,
				saved.revision,
			);
		} catch {
			return get(input.operationId);
		}
	}

	async function write(
		input: DraftLookupInput,
		request: object,
		accepts: MessageFilter,
		authorize: MailWriteAuthorization,
	) {
		const previous = await existing(input.operationId, request);
		if (previous) return previous;

		let record: DraftOperation;
		try {
			record = await run((client) =>
				appendClaimedDraft(client, input, request, accepts, authorize),
			);
		} catch (error) {
			// Another process may complete this same edit while preflight is reading the old UID.
			const replay = await existing(input.operationId, request);
			if (!replay) throw error;
			record = replay;
		}

		if (record.source.kind === "edit" && record.outcome.status === "saved")
			return cleanup(record, accepts, authorize);
		return record;
	}

	async function resolveReference(
		input: GetDraftInput,
		draftsMailbox?: string,
	) {
		const identity =
			"draftId" in input ? await store.resolve(input.draftId) : input;
		if (draftsMailbox !== undefined && identity.mailbox !== draftsMailbox)
			throw new MailError(
				"POLICY_DENIED",
				"Logical draft is outside the configured Drafts mailbox.",
				"configure",
			);
		return identity;
	}

	function read(input: GetMessageInput, accepts: MessageFilter) {
		return run(async (client) => {
			const { original, fingerprint, media } = await inspectDraft(
				client,
				input,
				accepts,
			);
			const draftId = await store.identify(input, {
				messageId: original.messageId,
				contentHash: draftContentHash(original),
			});
			return {
				...input,
				draftId,
				revision: fingerprint,
				from: original.from?.text ?? "",
				to: parsedAddressEmails(original.to),
				cc: parsedAddressEmails(original.cc),
				bcc: parsedAddressEmails(original.bcc),
				subject: draftSubject(original),
				text: draftBodyText(original),
				media: mediaManifest(media),
			};
		});
	}

	async function edit(input: {
		request: EditDraftRequest;
		mailbox: string;
		accepts: MessageFilter;
		authorize: MailWriteAuthorization;
	}) {
		const { request, mailbox, accepts, authorize } = input;
		const reference = draftReference(request, mailbox);
		// Replay the original public request before resolving an ID that may now be pending or replaced.
		const durableRequest = { ...request, mailbox };
		const previous = await existing(request.operationId, durableRequest);
		if (previous) return previous;

		const identity = await resolveReference(reference, mailbox);
		return write(
			{ ...request, ...identity },
			durableRequest,
			accepts,
			authorize,
		);
	}

	async function reconcile(operationId: string, accepts: MessageFilter) {
		const record = await get(operationId);
		if (record.outcome.status !== "appending") return record;

		const copies = await run((client) =>
			findAppendedCopies(client, record, accepts),
		);
		if (copies.length > 1)
			throw new MailError(
				"OPERATION_CONFLICT",
				"Draft recovery found multiple exact copies. No draft was deleted. Inspect Drafts in Proton Mail.",
				"reconcile",
			);
		const [copy] = copies;
		if (!copy) return record;
		return store.saved(operationId, copy.identity, copy.revision);
	}

	return {
		resolveReference,
		read,
		snapshot: (input: GetMessageInput, accepts: MessageFilter) =>
			run((client) =>
				readDraftSnapshot(client, config, input, accepts, recordedThreading),
			),
		deleteSnapshot: (
			input: GetMessageInput,
			fingerprint: string,
			accepts: MessageFilter,
			authorize: MailWriteAuthorization,
		): Promise<SnapshotDeletion> =>
			run((client) =>
				deleteSnapshotIfUnchanged(
					client,
					input,
					fingerprint,
					accepts,
					authorize,
				),
			),
		get,
		existing,
		list: store.list,
		create: (
			input: CreateDraftLookupInput,
			options: { request?: object; authorize: MailWriteAuthorization },
		) =>
			write(
				input,
				options.request ?? input,
				allowAllMessages,
				options.authorize,
			),
		edit,
		delete: async (input: {
			request: DeleteDraftRequest;
			mailbox: string;
			accepts: MessageFilter;
			authorize: MailWriteAuthorization;
		}) => {
			const { request, mailbox, accepts, authorize } = input;
			const identity = await resolveReference(
				draftReference(request, mailbox),
				mailbox,
			);
			const deletion = await run((client) =>
				deleteDraftAtRevision(
					client,
					identity,
					request.expectedRevision,
					accepts,
					authorize,
					async (messageId) => {
						const reservation = await store.reserveDeletion(
							identity,
							messageId,
						);
						return {
							confirm: () => store.confirmDeletion(identity, reservation),
							release: () => store.releaseDeletion(identity, reservation),
						};
					},
				),
			);
			return { ...identity, ...deletion };
		},
		reconcile,
		retryCleanup: async (
			operationId: string,
			accepts: MessageFilter,
			authorize: MailWriteAuthorization,
		) => cleanup(await get(operationId), accepts, authorize),
	};
}

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { DraftOperationSchema } from "@/mail/drafts/model.js";
import type { GetMessageInput } from "@/mail/identity.js";
import { SendOperationSchema } from "@/mail/sending/model.js";
import { hashContent } from "@/shared/content-hash.js";
import { MailError } from "@/shared/mail-error.js";
import { selectId, selectRecord } from "./records.js";

type ClaimTable = "inbox_claims" | "draft_mutations" | "draft_claims";

const OwnerSchema = z.object({ operation_id: z.string() });

export function messageIdentityKey(identity: GetMessageInput) {
	return hashContent({
		mailbox: identity.mailbox,
		uidValidity: identity.uidValidity,
		uid: identity.uid,
	});
}

/** Operation IDs of in-progress delete_draft reservations. */
const DELETION_PREFIX = "delete_draft:";
/** Longer than any delete; a reservation left by a crash lapses after this. */
const DELETION_TTL_MS = 10 * 60 * 1000;

/** A reservation ID that records when it lapses. */
export function deletionReservation(now: number) {
	return `${DELETION_PREFIX}${now + DELETION_TTL_MS}:${randomUUID()}`;
}

/** Deletions must finish with at least this much reservation left. */
const DELETION_MARGIN_MS = 5 * 60 * 1000;

const DELETION_PATTERN =
	/^delete_draft:(\d{1,15}):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** When a well-formed reservation lapses; malformed ones have already lapsed. */
function deletionExpiry(operationId: string) {
	const match = DELETION_PATTERN.exec(operationId);
	return match ? Number(match[1]) : 0;
}

function isLapsedDeletion(operationId: string, now: number) {
	return (
		operationId.startsWith(DELETION_PREFIX) &&
		deletionExpiry(operationId) <= now
	);
}

/**
 * Immediately before IMAP deletion, the reservation must still be held with
 * ample time left, so a stalled delete cannot outlive its reservation.
 */
export function assertDeletionReserved(
	db: DatabaseSync,
	identity: GetMessageInput,
	reservation: string,
	now: number,
) {
	const owner = claimOwner(db, "draft_mutations", messageIdentityKey(identity));
	if (
		owner !== reservation ||
		deletionExpiry(reservation) - now < DELETION_MARGIN_MS
	)
		throw new MailError(
			"OPERATION_CONFLICT",
			"Draft deletion took too long, so its reservation has lapsed or is about to. Nothing was deleted. Read the draft again before retrying.",
			"refresh_identity",
		);
}

function conflict(operationId: string): never {
	if (operationId.startsWith(DELETION_PREFIX))
		throw new MailError(
			"OPERATION_CONFLICT",
			"A delete_draft call is deleting this draft. Read the draft again after it finishes; a reservation left by an interrupted delete lapses after ten minutes.",
			"reconcile",
		);
	throw new MailError(
		"OPERATION_CONFLICT",
		`Message identity is reserved by operation ${operationId}. Inspect that operation; do not change operation IDs to retry an uncertain write.`,
		"reconcile",
	);
}

function claimOwner(db: DatabaseSync, table: ClaimTable, key: string) {
	const row = db
		.prepare(`SELECT operation_id FROM ${table} WHERE identity = ?`)
		.get(key);
	return row ? OwnerSchema.parse(row).operation_id : undefined;
}

// A rejected send that produced no sent copies no longer holds its draft.
function sendHoldsDraft(db: DatabaseSync, operationId: string) {
	const send = selectRecord(
		db,
		SendOperationSchema,
		"SELECT record FROM sends WHERE id = ?",
		operationId,
	);
	if (!send) return true;
	return send.outcome.status !== "rejected" || send.sentCopies.length > 0;
}

function assertIdentityUnclaimed(
	db: DatabaseSync,
	identity: GetMessageInput,
	key: string,
	now: number,
) {
	const inboxOwner = claimOwner(db, "inbox_claims", key);
	if (inboxOwner !== undefined) conflict(inboxOwner);

	const draftEditOwner = claimOwner(db, "draft_mutations", key);
	if (draftEditOwner !== undefined && isLapsedDeletion(draftEditOwner, now))
		db.prepare(
			"DELETE FROM draft_mutations WHERE identity = ? AND operation_id = ?",
		).run(key, draftEditOwner);
	else if (draftEditOwner !== undefined) conflict(draftEditOwner);

	const sendOwner = claimOwner(db, "draft_claims", key);
	if (sendOwner !== undefined && sendHoldsDraft(db, sendOwner))
		conflict(sendOwner);

	const unfinishedDraft = selectRecord(
		db,
		DraftOperationSchema,
		"SELECT record FROM drafts WHERE json_extract(record, '$.outcome.status') != 'completed' AND json_extract(record, '$.outcome.identity.mailbox') = ? AND json_extract(record, '$.outcome.identity.uidValidity') = ? AND json_extract(record, '$.outcome.identity.uid') = ?",
		identity.mailbox,
		identity.uidValidity,
		identity.uid,
	);
	if (unfinishedDraft) conflict(unfinishedDraft.operationId);
}

function assertMessageIdUnclaimed(db: DatabaseSync, messageId: string) {
	const inboxOwner = selectId(
		db,
		"SELECT id FROM inbox_operations WHERE json_extract(record, '$.messageId') = ? AND json_extract(record, '$.outcome.status') IN ('reserved', 'submitting', 'uncertain')",
		messageId,
	);
	if (inboxOwner !== undefined) conflict(inboxOwner);

	const attemptedSend = selectId(
		db,
		"SELECT id FROM sends WHERE json_extract(record, '$.source.kind') = 'draft' AND json_extract(record, '$.source.draftMessageId') = ? AND json_extract(record, '$.outcome.status') != 'prepared' AND (json_extract(record, '$.outcome.status') != 'rejected' OR json_array_length(json_extract(record, '$.sentCopies')) > 0)",
		messageId,
	);
	if (attemptedSend !== undefined) conflict(attemptedSend);

	const draft = selectRecord(
		db,
		DraftOperationSchema,
		"SELECT record FROM drafts WHERE message_id = ?",
		messageId,
	);
	if (
		draft &&
		draft.outcome.status !== "completed" &&
		draft.outcome.status !== "rejected"
	)
		conflict(draft.operationId);
}

// Send, draft edit and inbox claims call this inside BEGIN IMMEDIATE.
export function assertMessageMutable(
	db: DatabaseSync,
	identity: GetMessageInput,
	messageId?: string,
	now = Date.now(),
) {
	const key = messageIdentityKey(identity);
	assertIdentityUnclaimed(db, identity, key, now);
	if (messageId) assertMessageIdUnclaimed(db, messageId);
	return key;
}

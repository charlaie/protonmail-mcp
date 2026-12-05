import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOperationDatabase } from "./database.js";
import { createDraftJournal } from "./drafts.js";
import { assertMessageMutable, messageIdentityKey } from "./message-claims.js";

test("a live deletion reservation blocks every claim, and one left by a crash lapses", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "protonmail-draft-deletion-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const database = createOperationDatabase("bridge@example.com", directory);
	const drafts = createDraftJournal(database);
	const identity = { mailbox: "Drafts", uid: 5, uidValidity: "9" };
	const messageId = "<draft@example.com>";
	const start = Date.now();
	const claimable = (now: number) =>
		database.transaction((db) => {
			assertMessageMutable(db, identity, messageId, now);
		});

	const first = await drafts.reserveDeletion(identity, messageId, start);
	await assert.rejects(claimable(start), {
		code: "OPERATION_CONFLICT",
		message: /delete_draft call is deleting this draft/,
	});
	// A retry must not take over a delete that may still be running.
	await assert.rejects(
		drafts.reserveDeletion(identity, messageId, start + 1000),
		{
			code: "OPERATION_CONFLICT",
		},
	);
	await drafts.releaseDeletion(identity, first);
	await claimable(start);

	// A crash leaves the reservation behind; it lapses after ten minutes.
	await drafts.reserveDeletion(identity, messageId, start);
	await assert.rejects(claimable(start + 9 * 60 * 1000), {
		code: "OPERATION_CONFLICT",
	});
	const later = start + 11 * 60 * 1000;
	const retry = await drafts.reserveDeletion(identity, messageId, later);
	await assert.rejects(claimable(later), { code: "OPERATION_CONFLICT" });
	await drafts.releaseDeletion(identity, retry);
	await claimable(later);
});

test("a deletion must still hold a fresh reservation right before IMAP deletion", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "protonmail-draft-confirm-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const database = createOperationDatabase("bridge@example.com", directory);
	const drafts = createDraftJournal(database);
	const identity = { mailbox: "Drafts", uid: 6, uidValidity: "9" };
	const start = Date.now();
	const reservation = await drafts.reserveDeletion(identity, undefined, start);
	await drafts.confirmDeletion(identity, reservation, () => start + 60_000);
	await assert.rejects(
		drafts.confirmDeletion(identity, reservation, () => start + 6 * 60 * 1000),
		{ message: /has lapsed or is about to\. Nothing was deleted/ },
		"a stalled delete stops before its reservation can lapse",
	);

	// After a lapse another operation may hold the identity; the old delete stops.
	const later = start + 11 * 60 * 1000;
	await database.transaction((db) => {
		assertMessageMutable(db, identity, undefined, later);
	});
	const successor = await drafts.reserveDeletion(identity, undefined, later);
	await assert.rejects(
		drafts.confirmDeletion(identity, reservation, () => later),
		{
			code: "OPERATION_CONFLICT",
		},
	);
	await drafts.releaseDeletion(identity, reservation);
	await drafts.confirmDeletion(identity, successor, () => later);
});

test("malformed deletion reservations count as lapsed", async (t) => {
	const directory = await mkdtemp(
		join(tmpdir(), "protonmail-draft-malformed-"),
	);
	t.after(() => rm(directory, { recursive: true, force: true }));
	const database = createOperationDatabase("bridge@example.com", directory);
	const identity = { mailbox: "Drafts", uid: 7, uidValidity: "9" };
	await database.transaction((db) => {
		db.prepare(
			"INSERT INTO draft_mutations (identity, operation_id) VALUES (?, ?)",
		).run(
			messageIdentityKey(identity),
			`delete_draft:${Date.now() + 3_600_000}`,
		);
	});
	await database.transaction((db) => {
		assertMessageMutable(db, identity);
	});
});

import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOperationDatabase } from "./database.js";
import { createDraftJournal } from "./drafts.js";
import { assertMessageMutable } from "./message-claims.js";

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

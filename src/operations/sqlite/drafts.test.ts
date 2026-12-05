import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOperationDatabase } from "./database.js";
import { createDraftJournal } from "./drafts.js";
import { assertMessageMutable } from "./message-claims.js";

test("a draft deletion reservation blocks other claims until released and replaces a stale one", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "protonmail-draft-deletion-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const database = createOperationDatabase("bridge@example.com", directory);
	const drafts = createDraftJournal(database);
	const identity = { mailbox: "Drafts", uid: 5, uidValidity: "9" };
	const claimable = () =>
		database.transaction((db) => {
			assertMessageMutable(db, identity, "<draft@example.com>");
		});

	const reservation = await drafts.reserveDeletion(
		identity,
		"<draft@example.com>",
	);
	await assert.rejects(claimable(), {
		code: "OPERATION_CONFLICT",
		message: /delete_draft call is deleting this draft/,
	});

	// A crash leaves the reservation behind; the next delete_draft replaces it.
	const retry = await drafts.reserveDeletion(identity, "<draft@example.com>");
	assert.notEqual(retry, reservation);
	await drafts.releaseDeletion(identity, reservation);
	await assert.rejects(claimable(), { code: "OPERATION_CONFLICT" });
	await drafts.releaseDeletion(identity, retry);
	await claimable();
});

import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { DraftOperation } from "@/mail/drafts/model.js";
import type { SendOperation } from "@/mail/sending/model.js";
import { createOperationJournal } from "./journal.js";

const account = "journal@example.com";
const original = { mailbox: "Drafts", uidValidity: "7", uid: 1 };
const replacement = { ...original, uid: 2 };

async function fixture(t: TestContext) {
	const directory = await mkdtemp(
		join(tmpdir(), "protonmail-account-journal-"),
	);
	t.after(() => rm(directory, { recursive: true, force: true }));
	const journal = createOperationJournal(account, directory);
	return { directory, journal };
}

function draftRecord(): Omit<DraftOperation, "draftId"> {
	const operationId = randomUUID();
	const now = new Date().toISOString();
	return {
		operationId,
		messageId: `<${operationId}@example.com>`,
		requestHash: `request-${operationId}`,
		contentHash: `content-${operationId}`,
		media: [],
		mailbox: "Drafts",
		source: { kind: "create" },
		outcome: { status: "appending" },
		createdAt: now,
		updatedAt: now,
	};
}

function sendRecord(): SendOperation {
	const operationId = randomUUID();
	const now = new Date().toISOString();
	return {
		operationId,
		messageId: `<${operationId}@protonmail-mcp.local>`,
		requestHash: "approved request",
		contentHash: "approved content",
		media: [],
		source: { kind: "email" },
		outcome: { status: "prepared" },
		draftCleanup: { status: "not_applicable" },
		sentCopies: [],
		createdAt: now,
		updatedAt: now,
	};
}

test("reopening the account journal preserves draft lineage, replay hashes, and claims", async (t) => {
	const { directory, journal } = await fixture(t);
	const created = draftRecord();
	await journal.drafts.claim(created);
	await journal.drafts.saved(
		created.operationId,
		original,
		"original revision",
	);
	const edit = {
		...draftRecord(),
		source: { kind: "edit", ...original, revision: "original revision" },
	} satisfies Omit<DraftOperation, "draftId">;
	await journal.drafts.claim(edit, created.messageId);
	await journal.drafts.saved(
		edit.operationId,
		replacement,
		"replacement revision",
	);
	const before = await journal.drafts.cleanup(edit.operationId, {
		status: "completed",
	});

	const reopened = createOperationJournal(account, directory);
	const otherInstance = createOperationJournal(account, directory);
	const [resolved, stored, missing] = await Promise.all([
		reopened.drafts.resolve(created.operationId),
		otherInstance.drafts.get(edit.operationId),
		reopened.inbox.get(randomUUID()),
	]);
	assert.deepEqual(resolved, replacement);
	assert.deepEqual(stored, before);
	assert.equal(missing, null);
	await assert.rejects(
		reopened.drafts.claim({
			...draftRecord(),
			source: { kind: "edit", ...original, revision: "original revision" },
		}),
		{ code: "OPERATION_CONFLICT" },
	);
});

test("unsupported journals are refused by every facet without rewriting records", async (t) => {
	for (const version of [0, 2]) {
		await t.test(String(version), async (t) => {
			const { directory, journal } = await fixture(t);
			const draft = draftRecord();
			await journal.drafts.claim(draft);
			const db = new DatabaseSync(journal.drafts.path);
			try {
				db.exec(`PRAGMA user_version=${version}`);
				const before = db.prepare("SELECT * FROM drafts").all();
				const reopened = createOperationJournal(account, directory);
				for (const access of [
					() => reopened.sends.prepare(sendRecord()),
					() => reopened.inbox.get(randomUUID()),
					() => reopened.drafts.get(draft.operationId),
					() => reopened.checkIntegrity(),
				]) {
					await assert.rejects(access(), {
						code: "STORAGE_FAILED",
						message: /Unsupported operation journal/,
					});
				}
				assert.deepEqual(db.prepare("SELECT * FROM drafts").all(), before);
				assert.deepEqual(db.prepare("SELECT * FROM sends").all(), []);
				assert.deepEqual(db.prepare("PRAGMA user_version").get(), {
					__proto__: null,
					user_version: version,
				});
			} finally {
				db.close();
			}
		});
	}
});

test("an empty unversioned journal from an earlier build is adopted, but one with records or unknown tables is not", async (t) => {
	const earlierTables = [
		"CREATE TABLE sends (id TEXT PRIMARY KEY, record TEXT NOT NULL)",
		"CREATE TABLE draft_claims (identity TEXT PRIMARY KEY, operation_id TEXT NOT NULL)",
		"CREATE TABLE drafts (id TEXT PRIMARY KEY, message_id TEXT UNIQUE NOT NULL, record TEXT NOT NULL)",
		"CREATE TABLE draft_mutations (identity TEXT PRIMARY KEY, operation_id TEXT NOT NULL)",
		"CREATE TABLE inbox_operations (id TEXT PRIMARY KEY, record TEXT NOT NULL)",
		"CREATE TABLE inbox_claims (identity TEXT PRIMARY KEY, operation_id TEXT NOT NULL)",
	];
	for (const [name, extra] of [
		["empty", ""],
		["with a record", "INSERT INTO sends VALUES ('earlier', '{}')"],
		["with an unknown table", "CREATE TABLE notes (id TEXT)"],
	] as const) {
		await t.test(name, async (t) => {
			const { directory, journal } = await fixture(t);
			const db = new DatabaseSync(journal.sends.path);
			try {
				db.exec(`${earlierTables.join("; ")}; ${extra}`);
				const before = db
					.prepare("SELECT * FROM sqlite_schema ORDER BY name")
					.all();
				const reopened = createOperationJournal(account, directory);
				if (name === "empty") {
					await reopened.checkIntegrity();
					const send = sendRecord();
					await reopened.sends.prepare(send);
					assert.deepEqual(await reopened.sends.get(send.operationId), send);
					assert.deepEqual(db.prepare("PRAGMA user_version").get(), {
						__proto__: null,
						user_version: 1,
					});
					return;
				}
				await assert.rejects(reopened.sends.prepare(sendRecord()), {
					code: "STORAGE_FAILED",
					message: /Unsupported operation journal/,
				});
				assert.deepEqual(
					db.prepare("SELECT * FROM sqlite_schema ORDER BY name").all(),
					before,
				);
				assert.deepEqual(db.prepare("PRAGMA user_version").get(), {
					__proto__: null,
					user_version: 0,
				});
			} finally {
				db.close();
			}
		});
	}
});

test("unsafe journal schemas block new claims while preserving recovery reads", async (t) => {
	for (const [name, change] of [
		["missing index", "DROP INDEX drafts_by_logical_id"],
		[
			"weakened claim table",
			"DROP TABLE draft_claims; CREATE TABLE draft_claims (identity TEXT, operation_id TEXT NOT NULL)",
		],
	] as const) {
		await t.test(name, async (t) => {
			const { journal } = await fixture(t);
			const send = sendRecord();
			await journal.sends.prepare(send);
			const db = new DatabaseSync(journal.sends.path);
			try {
				db.exec(change);
				assert.equal(db.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
				const before = db
					.prepare("SELECT * FROM sqlite_schema ORDER BY name")
					.all();
				const schemaError = {
					code: "STORAGE_FAILED",
					message: /journal schema is missing or has changed/,
				};
				await assert.rejects(journal.checkIntegrity(), schemaError);
				await assert.rejects(
					journal.sends.claim(send.operationId, send.contentHash),
					schemaError,
				);
				const draft = draftRecord();
				await assert.rejects(journal.drafts.claim(draft), schemaError);
				assert.equal(await journal.drafts.get(draft.operationId), null);
				assert.deepEqual(
					db.prepare("SELECT * FROM sqlite_schema ORDER BY name").all(),
					before,
				);
				assert.deepEqual(await journal.sends.get(send.operationId), send);
			} finally {
				db.close();
			}
		});
	}
});

test("journal health counts unresolved operations and excludes terminal records", async (t) => {
	const { journal } = await fixture(t);
	const draft = draftRecord();
	const send = sendRecord();
	const inboxId = randomUUID();
	await journal.drafts.claim(draft);
	await journal.sends.prepare(send);
	await journal.inbox.claim({
		operationId: inboxId,
		requestHash: "inbox request",
		request: {
			operationId: inboxId,
			...original,
			mailbox: "INBOX",
			change: { action: "mark_read" },
		},
		plan: {
			kind: "flag",
			flag: "\\Seen",
			enabled: true,
			sourceMayDisappear: false,
		},
		messageId: null,
		metadataHash: "inbox metadata",
		createdAt: send.createdAt,
		updatedAt: send.updatedAt,
	});
	assert.deepEqual((await journal.checkIntegrity()).unresolved, {
		drafts: 1,
		sends: 1,
		inbox: 1,
	});

	await journal.drafts.saved(draft.operationId, original, "revision");
	await journal.sends.claim(send.operationId, send.contentHash);
	await journal.sends.finish(send.operationId, {
		status: "accepted",
		accepted: ["recipient@example.com"],
		rejected: [],
	});
	await journal.inbox.abort(inboxId, "cancelled before dispatch");
	assert.deepEqual((await journal.checkIntegrity()).unresolved, {
		drafts: 0,
		sends: 0,
		inbox: 0,
	});
});

test("concurrent startup initializes all journal facets and isolates accounts", async (t) => {
	const { directory, journal } = await fixture(t);
	const second = createOperationJournal(account, directory);
	const draft = draftRecord();
	const send = sendRecord();
	const [claimed, prepared, missing] = await Promise.all([
		journal.drafts.claim(draft),
		second.sends.prepare(send),
		journal.inbox.get(randomUUID()),
	]);
	assert.equal(claimed, true);
	assert.deepEqual(prepared, send);
	assert.equal(missing, null);
	await journal.drafts.saved(draft.operationId, original, "original revision");
	assert.deepEqual(await second.drafts.resolve(draft.operationId), original);
	const other = createOperationJournal("other@example.com", directory);
	assert.equal(await other.sends.get(send.operationId), null);
});

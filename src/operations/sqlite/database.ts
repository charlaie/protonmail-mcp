import { chmod, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { getConfigDirectory } from "@/config/paths.js";
import { hashContent } from "@/shared/content-hash.js";
import { MailError } from "@/shared/mail-error.js";

const JOURNAL_VERSION = 1;
const JournalVersionSchema = z.object({ user_version: z.number().int() });

const JOURNAL_SCHEMA = [
	"CREATE TABLE sends (id TEXT PRIMARY KEY, record TEXT NOT NULL);",
	"CREATE TABLE draft_claims (identity TEXT PRIMARY KEY, operation_id TEXT NOT NULL);",
	"CREATE TABLE drafts (id TEXT PRIMARY KEY, message_id TEXT UNIQUE NOT NULL, record TEXT NOT NULL);",
	"CREATE TABLE draft_mutations (identity TEXT PRIMARY KEY, operation_id TEXT NOT NULL);",
	"CREATE TABLE inbox_operations (id TEXT PRIMARY KEY, record TEXT NOT NULL);",
	"CREATE TABLE inbox_claims (identity TEXT PRIMARY KEY, operation_id TEXT NOT NULL);",
	"CREATE TABLE draft_identities (identity TEXT PRIMARY KEY, draft_id TEXT NOT NULL, record TEXT NOT NULL);",
	"CREATE INDEX draft_identities_by_id ON draft_identities (draft_id);",
	"CREATE INDEX drafts_by_logical_id ON drafts (json_extract(record, '$.draftId'));",
];

const JournalDefinitionSchema = z.object({ sql: z.string() });

/** Verify the definitions that protect claims, including constraints and indexes. */
export function checkJournalSchema(db: DatabaseSync) {
	const actual = new Set(
		db
			.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL")
			.all()
			.map((row) => JournalDefinitionSchema.parse(row).sql),
	);
	for (const statement of JOURNAL_SCHEMA) {
		// SQLite stores the CREATE statement without its trailing semicolon.
		if (actual.has(statement.slice(0, -1))) continue;
		throw new MailError(
			"STORAGE_FAILED",
			"The operation journal schema is missing or has changed. Preserve the journal and inspect its records before retrying any attempted write.",
			"configure",
		);
	}
}

function journalVersion(db: DatabaseSync) {
	return JournalVersionSchema.parse(db.prepare("PRAGMA user_version").get())
		.user_version;
}

const StoredObjectSchema = z.object({
	type: z.string(),
	name: z.string(),
	sql: z.string().nullable(),
});

const JOURNAL_STATEMENTS = new Set(
	JOURNAL_SCHEMA.map((statement) => statement.slice(0, -1)),
);

/**
 * Earlier builds created a subset of the current tables without a version.
 * Such a journal is adopted only when every object is a current definition
 * and no table holds a record, so no claim or recovery evidence can be lost.
 */
function isEmptyEarlierJournal(db: DatabaseSync) {
	const objects = db
		.prepare("SELECT type, name, sql FROM sqlite_schema")
		.all()
		.map((row) => StoredObjectSchema.parse(row));
	const definitions = objects.filter((object) => object.sql !== null);
	if (!definitions.every((object) => JOURNAL_STATEMENTS.has(object.sql ?? "")))
		return false;
	return objects
		.filter((object) => object.type === "table")
		.every(
			(table) =>
				db.prepare(`SELECT 1 FROM "${table.name}" LIMIT 1`).get() === undefined,
		);
}

function initializeJournal(db: DatabaseSync) {
	if (journalVersion(db) === JOURNAL_VERSION) return;
	transact(db, () => {
		const version = journalVersion(db);
		if (version === JOURNAL_VERSION) return;
		if (version !== 0 || !isEmptyEarlierJournal(db))
			throw new MailError(
				"STORAGE_FAILED",
				"Unsupported operation journal format. Journals containing records are not migrated. Keep the existing journal for manual recovery; use a separate operationsDirectory for a fresh development account state.",
				"configure",
			);
		const existing = new Set(
			db
				.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL")
				.all()
				.map((row) => JournalDefinitionSchema.parse(row).sql),
		);
		for (const statement of JOURNAL_SCHEMA)
			if (!existing.has(statement.slice(0, -1))) db.exec(statement);
		db.exec(`PRAGMA user_version=${JOURNAL_VERSION}`);
	});
}

function transact<T>(db: DatabaseSync, operation: (db: DatabaseSync) => T) {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = operation(db);
		db.exec("COMMIT");
		return result;
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

async function preparePrivateFile(directory: string, path: string) {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const file = await open(path, "a", 0o600);
	await file.close();
	await chmod(path, 0o600);
}

function storageError(error: unknown) {
	if (error instanceof MailError) return error;
	return new MailError(
		"STORAGE_FAILED",
		"Operation journal could not be accessed. Restore access and inspect the operation ID before retrying any attempted write.",
		"configure",
		{ cause: error },
	);
}

export function createOperationDatabase(
	account: string,
	directory = join(getConfigDirectory(), "send-operations"),
) {
	const path = join(directory, `${hashContent(account)}.sqlite`);

	async function use<T>(operation: (db: DatabaseSync) => T): Promise<T> {
		try {
			await preparePrivateFile(directory, path);
			const db = new DatabaseSync(path);
			try {
				db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;");
				initializeJournal(db);
				return operation(db);
			} finally {
				db.close();
			}
		} catch (error) {
			throw storageError(error);
		}
	}

	function transaction<T>(operation: (db: DatabaseSync) => T) {
		return use((db) =>
			transact(db, (locked) => {
				checkJournalSchema(locked);
				return operation(locked);
			}),
		);
	}

	return { path, use, transaction, checkSchema: () => use(checkJournalSchema) };
}

export type OperationDatabase = ReturnType<typeof createOperationDatabase>;

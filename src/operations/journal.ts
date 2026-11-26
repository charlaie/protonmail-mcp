import { stat, statfs } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
	checkJournalSchema,
	createOperationDatabase,
} from "@/operations/sqlite/database.js";
import { createDraftJournal } from "@/operations/sqlite/drafts.js";
import { createInboxJournal } from "@/operations/sqlite/inbox.js";
import { createSendJournal } from "@/operations/sqlite/sending.js";
import { MailError } from "@/shared/mail-error.js";

const IntegrityResultSchema = z.object({ integrity_check: z.literal("ok") });

function checkIntegrity(db: DatabaseSync) {
	checkJournalSchema(db);
	const results = db.prepare("PRAGMA integrity_check(1)").all();
	const passed =
		results.length === 1 && IntegrityResultSchema.safeParse(results[0]).success;
	if (!passed)
		throw new MailError(
			"STORAGE_FAILED",
			"The operation journal failed SQLite integrity checks. Preserve the journal and inspect its records before retrying any attempted write.",
			"configure",
		);
}

export function createOperationJournal(account: string, directory?: string) {
	const database = createOperationDatabase(account, directory);
	const drafts = createDraftJournal(database);
	const sends = createSendJournal(database);
	const inbox = createInboxJournal(database);
	return {
		drafts,
		sends,
		inbox,
		async checkIntegrity() {
			await database.use(checkIntegrity);
			const [file, filesystem, draftCount, sendCount, inboxCount] =
				await Promise.all([
					stat(database.path),
					statfs(database.path),
					drafts.countUnresolved(),
					sends.countUnresolved(),
					inbox.countUnresolved(),
				]);
			return {
				fileBytes: file.size,
				availableBytes: filesystem.bavail * filesystem.bsize,
				unresolved: { drafts: draftCount, sends: sendCount, inbox: inboxCount },
			};
		},
	};
}

import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { allowAllMessages } from "@/bridge/imap/reading/messages.js";
import { bridgeSavedDraft } from "@/bridge/testing/bridge-drafts.js";
import {
	FakeImap,
	fixtureMessage,
	testConfig,
} from "@/bridge/testing/fixtures.js";
import type { GetMessageInput } from "@/mail/identity.js";
import { testFile, testImage } from "@/mail/outgoing/media/test-fixtures.js";
import { createSendService } from "@/mail/sending/service.js";
import { permissiveChecks } from "@/mail/sending/test-fixtures.js";
import { createDraftStore } from "@/operations/sqlite/drafts.js";
import { createSendStore } from "@/operations/sqlite/sending.js";
import { CreateDraftSchema } from "./requests.js";
import { createDraftService } from "./service.js";
import {
	allowAllWrites,
	permissiveDraftChecks,
	physicalEdit,
} from "./test-fixtures.js";

// Regressions from live Bridge 3.27.2 testing: Bridge rewrites every draft it
// stores, so APPEND verification, reads, edits and sends must tolerate it.

class BridgeImap extends FakeImap {
	override rewriteAppend = bridgeSavedDraft;
}

class LostBridgeAppend extends BridgeImap {
	override async append(
		...args: Parameters<FakeImap["append"]>
	): Promise<never> {
		await super.append(...args);
		throw new Error("APPEND acknowledged to server but connection lost");
	}
}

const latinFile = {
	filename: "notes.txt",
	contentType: "text/plain",
	charset: "iso-8859-1",
	contentBase64: Buffer.from("caf\xe9", "latin1").toString("base64"),
};

async function fixture(t: TestContext, client: FakeImap = new BridgeImap()) {
	const directory = await mkdtemp(join(tmpdir(), "protonmail-bridge-copies-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	client.mailboxes.set("Drafts", client.mailboxes.get("Drafts") ?? []);
	const service = () =>
		createDraftService(
			testConfig,
			async (operation) => operation(client),
			createDraftStore(testConfig.user, directory),
		);
	return { client, directory, drafts: service(), service };
}

function createInput(fields: Record<string, unknown>) {
	return {
		...CreateDraftSchema.parse({ operationId: randomUUID(), ...fields }),
		mailbox: "Drafts",
	};
}

function savedIdentity(outcome: { status: string }): GetMessageInput {
	assert.equal(outcome.status, "completed");
	assert.ok("identity" in outcome);
	return outcome.identity as GetMessageInput;
}

test("drafts rewritten by Bridge on APPEND complete instead of staying in appending", async (t) => {
	const { drafts, client } = await fixture(t);
	const addressed = await drafts.create(
		createInput({
			to: "recipient@example.com",
			subject: "Smoke test",
			text: "No reply is needed.",
		}),
		{ authorize: allowAllWrites },
	);
	const identity = savedIdentity(addressed.outcome);
	const read = await drafts.read(identity, allowAllMessages);
	assert.equal(read.draftId, addressed.draftId);
	assert.match(read.from, /Bridge User/);
	assert.equal(read.subject, "Smoke test");
	assert.equal(read.text.trimEnd(), "No reply is needed.");

	// Bridge serves an empty subject as "(No Subject)".
	const empty = await drafts.create(createInput({}), {
		authorize: allowAllWrites,
	});
	const emptyRead = await drafts.read(
		savedIdentity(empty.outcome),
		allowAllMessages,
	);
	assert.equal(emptyRead.draftId, empty.draftId);
	assert.equal(emptyRead.subject, "");
	assert.equal(client.appends.length, 2);
});

test("an uncertain APPEND rewritten by Bridge reconciles to its saved copy and resolves its draft ID", async (t) => {
	const { drafts, client, service } = await fixture(t, new LostBridgeAppend());
	const input = createInput({ to: "recipient@example.com", text: "Keep me" });
	const uncertain = await drafts.create(input, { authorize: allowAllWrites });
	assert.equal(uncertain.outcome.status, "appending");

	const saved = await service().reconcile(input.operationId, allowAllMessages);
	const identity = savedIdentity(saved.outcome);
	const resolved = await service().resolveReference(
		{ draftId: saved.draftId, mailbox: "Drafts" },
		"Drafts",
	);
	assert.deepEqual(resolved, identity);
	assert.equal(client.appends.length, 1);
});

test("Bridge-saved rich drafts keep their text, files and image alt through read, edit and send", async (t) => {
	const { drafts, client, directory } = await fixture(t);
	const created = await drafts.create(
		createInput({
			to: "recipient@example.com",
			text: "Body < & >\nSecond line",
			attachments: [testFile, latinFile],
			inlineImages: [testImage],
		}),
		{ authorize: allowAllWrites },
	);
	const identity = savedIdentity(created.outcome);
	const stored = client.mailboxes.get("Drafts")?.at(-1)?.source?.toString();
	assert.ok(stored);
	assert.match(stored, /filename=report\.pdf; name=report\.pdf/);
	assert.doesNotMatch(stored, /text\/plain; charset=utf-8/);

	const read = await drafts.read(identity, allowAllMessages);
	assert.equal(read.text, "Body < & >\nSecond line");
	assert.equal(read.media.length, 3);
	assert.equal(
		read.media.find((part) => part.kind === "inline")?.alt,
		testImage.alt,
	);

	// A subject-only patch must not erase the body Bridge stored as HTML.
	const edited = await drafts.edit({
		request: physicalEdit({
			operationId: randomUUID(),
			...identity,
			expectedRevision: read.revision,
			subject: "Changed",
		}),
		mailbox: "Drafts",
		...permissiveDraftChecks,
	});
	const editedIdentity = savedIdentity(edited.outcome);
	const snapshot = await drafts.snapshot(editedIdentity, allowAllMessages);
	assert.equal(snapshot.message.subject, "Changed");
	assert.equal(snapshot.message.text, "Body < & >\nSecond line");
	const files = snapshot.message.media.map((part) => part.file.contentBase64);
	assert.deepEqual(
		files.sort(),
		[
			latinFile.contentBase64,
			testFile.contentBase64,
			testImage.contentBase64,
		].sort(),
	);

	const submitted: string[] = [];
	const sends = createSendService(testConfig, {
		store: createSendStore(testConfig.user, directory),
		submit: async (message) => {
			submitted.push(message.text);
			return { status: "accepted", accepted: message.to, rejected: [] };
		},
	});
	const record = await sends.prepare({
		operationId: randomUUID(),
		request: {},
		message: snapshot.message,
		source: {
			kind: "draft",
			...editedIdentity,
			fingerprint: snapshot.fingerprint,
			draftMessageId: snapshot.draftMessageId,
		},
	});
	const sent = await sends.send(record, snapshot.message, permissiveChecks);
	assert.equal(sent.outcome.status, "accepted");
	assert.deepEqual(submitted, ["Body < & >\nSecond line"]);
});

test("reply threading survives Bridge saves and edits, and Bridge internal IDs never reach a draft send", async (t) => {
	const { drafts, client } = await fixture(t);
	const threading = {
		inReplyTo: ["<parent@example.com>"],
		references: ["<root@example.com>", "<parent@example.com>"],
	};
	const created = await drafts.create(
		{
			...createInput({ to: "author@example.com", text: "Reply" }),
			...threading,
		},
		{ authorize: allowAllWrites },
	);
	const identity = savedIdentity(created.outcome);
	const stored = client.mailboxes.get("Drafts")?.at(-1)?.source?.toString();
	assert.ok(stored);
	assert.doesNotMatch(stored, /In-Reply-To/i);
	assert.match(stored, /@protonmail\.internalid/);

	const snapshot = await drafts.snapshot(identity, allowAllMessages);
	assert.deepEqual(snapshot.message.inReplyTo, threading.inReplyTo);
	assert.deepEqual(snapshot.message.references, threading.references);

	const edited = await drafts.edit({
		request: physicalEdit({
			operationId: randomUUID(),
			...identity,
			expectedRevision: snapshot.fingerprint,
			text: "Edited reply",
		}),
		mailbox: "Drafts",
		...permissiveDraftChecks,
	});
	const editedSnapshot = await drafts.snapshot(
		savedIdentity(edited.outcome),
		allowAllMessages,
	);
	assert.equal(editedSnapshot.message.text.trimEnd(), "Edited reply");
	assert.deepEqual(editedSnapshot.message.inReplyTo, threading.inReplyTo);
	assert.deepEqual(editedSnapshot.message.references, threading.references);

	// A draft written in another client only carries Bridge's self-reference.
	const foreign = fixtureMessage(5, { sender: testConfig.user });
	foreign.source = Buffer.from(
		`From: "Bridge User" <${testConfig.user}>\r\nTo: author@example.com\r\nSubject: Written elsewhere\r\nMessage-ID: <foreign@example.com>\r\nReferences: <abc123==@protonmail.internalid>\r\nX-Pm-Internal-Id: abc123==\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello\r\n`,
	);
	client.mailboxes.get("Drafts")?.push(foreign);
	const adopted = await drafts.snapshot(
		{ mailbox: "Drafts", uidValidity: "7", uid: 5 },
		allowAllMessages,
	);
	assert.deepEqual(adopted.message.inReplyTo, []);
	assert.deepEqual(adopted.message.references, []);
});

test("draft cleanup confirms deletions Bridge reported as failed and finishes drafts left flagged deleted", async (t) => {
	for (const failure of ["expunge_once", "false_after_expunge"] as const)
		await t.test(`edit cleanup after ${failure}`, async (t) => {
			const { drafts, client } = await fixture(t, new FakeImap());
			const created = await drafts.create(
				createInput({ to: "recipient@example.com", text: "Original" }),
				{ authorize: allowAllWrites },
			);
			const identity = savedIdentity(created.outcome);
			const read = await drafts.read(identity, allowAllMessages);
			client.deleteFailure = failure;
			const edited = await drafts.edit({
				request: physicalEdit({
					operationId: randomUUID(),
					...identity,
					expectedRevision: read.revision,
					text: "Replacement",
				}),
				mailbox: "Drafts",
				...permissiveDraftChecks,
			});
			assert.equal(edited.outcome.status, "completed");
			assert.equal(
				client.mailboxes
					.get("Drafts")
					?.some((message) => message.uid === identity.uid),
				false,
			);
		});

	await t.test("sent draft cleanup after a failed expunge", async (t) => {
		const { drafts, client } = await fixture(t, new FakeImap());
		const created = await drafts.create(
			createInput({ to: "recipient@example.com", text: "Sent" }),
			{ authorize: allowAllWrites },
		);
		const identity = savedIdentity(created.outcome);
		const snapshot = await drafts.snapshot(identity, allowAllMessages);
		client.deleteFailure = "expunge_once";
		assert.deepEqual(
			await drafts.deleteSnapshot(
				identity,
				snapshot.fingerprint,
				allowAllMessages,
				allowAllWrites,
			),
			{ status: "deleted" },
		);
		assert.equal(client.deletions, 2);
	});

	await t.test("cleanup retry of a draft left flagged deleted", async (t) => {
		const { drafts, client } = await fixture(t, new FakeImap());
		const created = await drafts.create(
			createInput({ to: "recipient@example.com", text: "Sent" }),
			{ authorize: allowAllWrites },
		);
		const identity = savedIdentity(created.outcome);
		const snapshot = await drafts.snapshot(identity, allowAllMessages);
		client.deleteFailure = "false";
		await assert.rejects(
			drafts.deleteSnapshot(
				identity,
				snapshot.fingerprint,
				allowAllMessages,
				allowAllWrites,
			),
			/not confirmed/,
		);
		const stuck = client.mailboxes.get("Drafts")?.at(-1);
		stuck?.flags?.add("\\Deleted");
		await assert.rejects(
			drafts.read(identity, allowAllMessages),
			/marked for deletion/,
		);
		client.deleteFailure = "none";
		assert.deepEqual(
			await drafts.deleteSnapshot(
				identity,
				snapshot.fingerprint,
				allowAllMessages,
				allowAllWrites,
			),
			{ status: "deleted" },
		);
	});
});

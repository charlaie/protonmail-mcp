import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { isSpecType } from "@modelcontextprotocol/server";
import { createImapService } from "@/bridge/imap/service.js";
import {
	FakeImap,
	fixtureMessage,
	testConfig,
} from "@/bridge/testing/fixtures.js";
import { testFile, testImage } from "@/mail/outgoing/media/test-fixtures.js";
import { createSendService } from "@/mail/sending/service.js";
import { createTestClient } from "@/mcp/integration/test-client.js";
import { createServer } from "@/mcp/server.js";
import { ListSendOperationsOutputSchema } from "@/mcp/tools/sending/schemas.js";
import { createDraftStore } from "@/operations/sqlite/drafts.js";
import { createSendStore } from "@/operations/sqlite/sending.js";
import { createReadPolicy } from "@/policy/schema.js";
import { saveReadPolicy } from "@/policy/store.js";
import { ToolNameSchema } from "@/policy/tools.js";
import {
	DeleteDraftOutputSchema,
	DraftOperationOutputSchema,
	GetDraftOutputSchema,
	ListDraftOperationsOutputSchema,
} from "./schemas.js";

async function fixture(t: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), "protonmail-draft-tools-"));
	const policyFile = join(directory, "policy.json");
	t.after(async () => {
		await rm(directory, { recursive: true, force: true });
	});
	await saveReadPolicy(
		createReadPolicy({
			bridgeUser: testConfig.user,
			allowedTools: ToolNameSchema.options,
			allowedMailboxes: ["Drafts", "INBOX"],
			allowedSenderEmails: [],
		}),
		policyFile,
	);
	const imapClient = new FakeImap();
	imapClient.mailboxes.set("Drafts", []);
	imapClient.mailboxes.set("INBOX", [fixtureMessage(2)]);
	const imap = createImapService(testConfig, {
		run: async (operation) => operation(imapClient),
		draftStore: createDraftStore(testConfig.user, directory),
	});
	const sends = createSendService(testConfig, {
		store: createSendStore(testConfig.user, directory),
		submit: async () => {
			throw new Error("These tests must never send");
		},
	});
	const client = await createTestClient(t, () =>
		createServer({
			config: testConfig,
			policyFile,
			operationsDirectory: directory,
			imap,
			sends,
		}),
	);
	return {
		...client,
		directory,
		imapClient,
		callTool: async (name: string, args: object) => {
			const result = await client.callTool(name, args);
			assert.ok(isSpecType.CallToolResult(result));
			return result.structuredContent;
		},
	};
}

test("MCP unfinished create, read revision and patch edit use the advertised output contracts", async (t) => {
	const { callTool, imapClient } = await fixture(t);
	const operationId = randomUUID();
	const created = DraftOperationOutputSchema.parse(
		await callTool("create_draft", { operationId }),
	);
	assert.ok("outcome" in created && "identity" in created.outcome);
	assert.equal(created.outcome.status, "completed");
	const draft = GetDraftOutputSchema.parse(
		await callTool("get_draft", created.outcome.identity),
	);
	assert.ok("revision" in draft);
	assert.equal(draft.from, testConfig.user);
	assert.deepEqual(draft.to, []);
	const input = {
		operationId: randomUUID(),
		uid: draft.uid,
		uidValidity: draft.uidValidity,
		expectedRevision: draft.revision,
		text: "Added body",
		to: ["recipient@example.com"],
	};
	const edited = DraftOperationOutputSchema.parse(
		await callTool("edit_draft", input),
	);
	assert.ok("outcome" in edited && "identity" in edited.outcome);
	assert.equal(edited.outcome.status, "completed");
	const replayed = DraftOperationOutputSchema.parse(
		await callTool("edit_draft", input),
	);
	assert.deepEqual(replayed, edited);
	const updated = GetDraftOutputSchema.parse(
		await callTool("get_draft", edited.outcome.identity),
	);
	assert.ok("text" in updated);
	assert.equal(updated.text.trim(), "Added body");
	assert.deepEqual(updated.to, ["recipient@example.com"]);
	assert.equal(imapClient.appends.length, 2);
});

test("reply draft operation replays after its source disappears without another source read or append", async (t) => {
	const { callTool, imapClient } = await fixture(t);
	const input = {
		operationId: randomUUID(),
		mailbox: "INBOX",
		uid: 2,
		uidValidity: "7",
		text: "Reply",
	};
	const reply = DraftOperationOutputSchema.parse(
		await callTool("create_reply_draft", input),
	);
	assert.ok("outcome" in reply);
	assert.equal(reply.outcome.status, "completed");
	const sourceFetchesBefore = imapClient.sourceFetches;
	imapClient.mailboxes.set("INBOX", []);
	assert.deepEqual(
		DraftOperationOutputSchema.parse(
			await callTool("create_reply_draft", input),
		),
		reply,
	);
	assert.equal(imapClient.sourceFetches, sourceFetchesBefore);
	assert.equal(imapClient.appends.length, 1);
});

test("journal metadata remains available during policy outage, pagination ends, and recovery remains policy protected", async (t) => {
	const { callTool, directory, imapClient } = await fixture(t);
	imapClient.deleteFailure = "throw";
	const created = DraftOperationOutputSchema.parse(
		await callTool("create_draft", {
			operationId: randomUUID(),
			to: "recipient@example.com",
		}),
	);
	assert.ok("outcome" in created && "identity" in created.outcome);
	const draft = GetDraftOutputSchema.parse(
		await callTool("get_draft", created.outcome.identity),
	);
	assert.ok("revision" in draft);
	const operationId = randomUUID();
	const edited = DraftOperationOutputSchema.parse(
		await callTool("edit_draft", {
			operationId,
			uid: draft.uid,
			uidValidity: draft.uidValidity,
			expectedRevision: draft.revision,
			text: "Replacement",
		}),
	);
	assert.ok("outcome" in edited);
	assert.equal(edited.outcome.status, "cleanup_failed");
	await rm(join(directory, "policy.json"));
	assert.deepEqual(
		DraftOperationOutputSchema.parse(
			await callTool("get_draft_operation", { operationId }),
		),
		edited,
	);
	const listed = ListDraftOperationsOutputSchema.parse(
		await callTool("list_draft_operations", { limit: 1 }),
	);
	assert.ok("operations" in listed);
	assert.equal(listed.operations.length, 1);
	assert.equal(listed.nextOffset, null);
	const [operation] = listed.operations;
	assert.ok(operation);
	assert.equal("requestHash" in operation, false);
	assert.equal("text" in operation, false);
	const empty = ListDraftOperationsOutputSchema.parse(
		await callTool("list_draft_operations", { offset: 1 }),
	);
	assert.ok("operations" in empty);
	assert.deepEqual(empty.operations, []);
	assert.equal(empty.nextOffset, null);
	const sends = ListSendOperationsOutputSchema.parse(
		await callTool("list_send_operations", {}),
	);
	assert.ok("operations" in sends);
	assert.deepEqual(sends.operations, []);
	const refused = await callTool("retry_draft_cleanup", { operationId });
	assert.match(JSON.stringify(refused), /POLICY_NOT_CONFIGURED/);
	assert.equal(imapClient.deletions, 1);
});

test("reply draft tools accept explicitly supplied files and images and expose manifests without bytes", async (t) => {
	const { callTool, imapClient } = await fixture(t);
	const result = DraftOperationOutputSchema.parse(
		await callTool("create_reply_draft", {
			operationId: randomUUID(),
			mailbox: "INBOX",
			uid: 2,
			uidValidity: "7",
			text: "Reply with files",
			attachments: [testFile],
			inlineImages: [testImage],
		}),
	);
	assert.ok("outcome" in result && "identity" in result.outcome);
	assert.equal(result.outcome.status, "completed");
	assert.equal(result.media.length, 2);
	const draft = GetDraftOutputSchema.parse(
		await callTool("get_draft", result.outcome.identity),
	);
	assert.ok("revision" in draft);
	assert.equal(draft.media.length, 2);
	assert.equal(
		draft.media.find((part) => part.kind === "attachment")?.filename,
		testFile.filename,
	);
	assert.equal(JSON.stringify(draft).includes("contentBase64"), false);
	assert.equal(imapClient.appends.length, 1);
});

test("draft pages reconstruct a long body and reject a changed revision", async (t) => {
	const { callTool, request } = await fixture(t);
	const text = `${"a".repeat(3999)}😀${"b".repeat(6000)}`;
	const created = DraftOperationOutputSchema.parse(
		await callTool("create_draft", { operationId: randomUUID(), text }),
	);
	assert.ok("outcome" in created && "identity" in created.outcome);
	const first = GetDraftOutputSchema.parse(
		await callTool("get_draft", created.outcome.identity),
	);
	assert.ok("revision" in first);
	assert.equal(first.text.length, 3999);
	assert.equal(first.textPage.nextOffset, 3999);
	const next = GetDraftOutputSchema.parse(
		await callTool("get_draft", {
			draftId: first.draftId,
			textOffset: first.textPage.nextOffset,
			expectedRevision: first.revision,
			textLimit: 16_000,
		}),
	);
	assert.ok("revision" in next);
	assert.equal((first.text + next.text).trimEnd(), text);
	assert.equal(first.text.length + next.text.length, first.textPage.totalChars);
	assert.equal(next.textPage.nextOffset, null);
	const missingRevision = (
		await request("tools/call", {
			name: "get_draft",
			arguments: { draftId: first.draftId, textOffset: 3999 },
		})
	).result;
	assert.ok(isSpecType.CallToolResult(missingRevision));
	assert.equal(missingRevision.isError, true);
	const edited = DraftOperationOutputSchema.parse(
		await callTool("edit_draft", {
			draftId: first.draftId,
			expectedRevision: first.revision,
			operationId: randomUUID(),
			text: "changed",
		}),
	);
	assert.ok("outcome" in edited && edited.outcome.status === "completed");
	const stale = GetDraftOutputSchema.parse(
		await callTool("get_draft", {
			draftId: first.draftId,
			textOffset: 3999,
			expectedRevision: first.revision,
		}),
	);
	assert.ok("error" in stale);
	assert.equal(stale.error.code, "STALE_IDENTITY");
});

test("delete_draft removes only the read revision and reports retries as already absent", async (t) => {
	const { callTool, imapClient } = await fixture(t);
	const created = DraftOperationOutputSchema.parse(
		await callTool("create_draft", {
			operationId: randomUUID(),
			subject: "Discard me",
		}),
	);
	assert.ok("outcome" in created && "identity" in created.outcome);
	const draft = GetDraftOutputSchema.parse(
		await callTool("get_draft", created.outcome.identity),
	);
	assert.ok("revision" in draft);

	const stale = await callTool("delete_draft", {
		draftId: draft.draftId,
		expectedRevision: "0".repeat(64),
	});
	assert.match(JSON.stringify(stale), /DRAFT_CHANGED/);
	assert.equal(imapClient.mailboxes.get("Drafts")?.length, 1);

	const request = { draftId: draft.draftId, expectedRevision: draft.revision };
	const deleted = DeleteDraftOutputSchema.parse(
		await callTool("delete_draft", request),
	);
	assert.ok("status" in deleted);
	assert.equal(deleted.status, "deleted");
	assert.equal(deleted.uid, draft.uid);
	assert.equal(imapClient.mailboxes.get("Drafts")?.length, 0);
	const retried = DeleteDraftOutputSchema.parse(
		await callTool("delete_draft", request),
	);
	assert.ok("status" in retried);
	assert.equal(retried.status, "already_absent");
});

test("edit_draft and delete_draft accept the identity get_draft returns, mailbox included", async (t) => {
	const { callTool, request, imapClient } = await fixture(t);
	const created = DraftOperationOutputSchema.parse(
		await callTool("create_draft", {
			operationId: randomUUID(),
			subject: "v1",
		}),
	);
	assert.ok("outcome" in created && "identity" in created.outcome);
	const identity = created.outcome.identity;
	assert.equal(identity.mailbox, "Drafts");
	const first = GetDraftOutputSchema.parse(
		await callTool("get_draft", identity),
	);
	assert.ok("revision" in first);

	const wrongMailbox = await callTool("delete_draft", {
		...identity,
		mailbox: "INBOX",
		expectedRevision: first.revision,
	});
	assert.match(JSON.stringify(wrongMailbox), /INVALID_INPUT/);
	const mixed = (
		await request("tools/call", {
			name: "delete_draft",
			arguments: {
				draftId: first.draftId,
				mailbox: "Drafts",
				expectedRevision: first.revision,
			},
		})
	).result as { isError?: boolean };
	assert.equal(mixed.isError, true);
	assert.equal(imapClient.mailboxes.get("Drafts")?.length, 1);

	const edited = DraftOperationOutputSchema.parse(
		await callTool("edit_draft", {
			...identity,
			expectedRevision: first.revision,
			operationId: randomUUID(),
			subject: "v2",
		}),
	);
	assert.ok("outcome" in edited && "identity" in edited.outcome);
	assert.equal(edited.outcome.status, "completed");
	const second = GetDraftOutputSchema.parse(
		await callTool("get_draft", edited.outcome.identity),
	);
	assert.ok("revision" in second);
	const deleted = DeleteDraftOutputSchema.parse(
		await callTool("delete_draft", {
			...edited.outcome.identity,
			expectedRevision: second.revision,
		}),
	);
	assert.ok("status" in deleted);
	assert.equal(deleted.status, "deleted");
	assert.equal(imapClient.mailboxes.get("Drafts")?.length, 0);
});

test("delete_draft refuses an original that an unfinished edit still holds", async (t) => {
	const { callTool, imapClient } = await fixture(t);
	const created = DraftOperationOutputSchema.parse(
		await callTool("create_draft", { operationId: randomUUID(), text: "v1" }),
	);
	assert.ok("outcome" in created && "identity" in created.outcome);
	const original = GetDraftOutputSchema.parse(
		await callTool("get_draft", created.outcome.identity),
	);
	assert.ok("revision" in original);
	imapClient.deleteFailure = "throw";
	const edited = DraftOperationOutputSchema.parse(
		await callTool("edit_draft", {
			operationId: randomUUID(),
			uid: original.uid,
			uidValidity: original.uidValidity,
			expectedRevision: original.revision,
			text: "v2",
		}),
	);
	assert.ok("outcome" in edited);
	assert.equal(edited.outcome.status, "cleanup_failed");
	imapClient.deleteFailure = "none";

	const refused = await callTool("delete_draft", {
		uid: original.uid,
		uidValidity: original.uidValidity,
		expectedRevision: original.revision,
	});
	assert.match(JSON.stringify(refused), /OPERATION_CONFLICT/);
	assert.equal(imapClient.mailboxes.get("Drafts")?.length, 2);
});

test("a draft written in Proton Mail is refused by get_draft with a pointer to get_message, which reads it", async (t) => {
	const { callTool, imapClient } = await fixture(t);
	const rich = fixtureMessage(5);
	rich.source = Buffer.from(
		"From: sender@example.com\r\nContent-Type: text/html\r\n\r\n<div>Written <b>elsewhere</b></div>",
	);
	rich.size = rich.source.length;
	imapClient.mailboxes.set("Drafts", [rich]);
	const identity = { mailbox: "Drafts", uid: 5, uidValidity: "7" };

	const refused = JSON.stringify(await callTool("get_draft", identity));
	assert.match(refused, /UNSUPPORTED_CONTENT/);
	assert.match(refused, /Read its text with get_message/);
	const read = JSON.stringify(await callTool("get_message", identity));
	assert.match(read, /Written elsewhere/);
});

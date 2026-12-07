import { strict as assert } from "node:assert";
import { createServer as createNetServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { type TestContext, test } from "node:test";
import {
	createSecureContext,
	createServer as createTlsServer,
	TLSSocket,
} from "node:tls";
import { FakeImap, testConfig } from "@/bridge/testing/fixtures.js";
import { loopbackTlsOptions } from "@/bridge/testing/tls.js";
import {
	createImapSession,
	MAX_CONCURRENT_IMAP_SESSIONS,
	MAX_WAITING_IMAP_OPERATIONS,
} from "./session.js";

test("IMAP queues bursts before opening sockets, refuses overflow and stalls, and releases capacity after failures", async () => {
	let connections = 0;
	const run = createImapSession(
		testConfig,
		() => {
			connections++;
			return new FakeImap();
		},
		300,
	);
	let release = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	const active = Array.from({ length: MAX_CONCURRENT_IMAP_SESSIONS }, () =>
		run(() => hold),
	);
	const stalled = run(async () => "never started");
	await assert.rejects(stalled, { code: "OPERATION_BUSY", retry: "safe" });
	assert.equal(
		connections,
		MAX_CONCURRENT_IMAP_SESSIONS,
		"a waiting operation opens no socket",
	);

	const queued = Array.from({ length: MAX_WAITING_IMAP_OPERATIONS }, () =>
		run(async () => "ran"),
	);
	await assert.rejects(
		run(async () => {}),
		{ code: "OPERATION_BUSY", retry: "safe" },
		"a full queue refuses at once",
	);
	release();
	await Promise.all(active);
	assert.deepEqual(
		await Promise.all(queued),
		queued.map(() => "ran"),
		"queued operations run once capacity frees up",
	);
	connections = 0;

	await assert.rejects(
		run(async () => {
			throw new Error("Fixture command failed");
		}),
		{ code: "OPERATION_FAILED" },
	);
	await Promise.all(
		Array.from({ length: MAX_CONCURRENT_IMAP_SESSIONS }, () =>
			run(async () => {}),
		),
	);
	assert.equal(connections, MAX_CONCURRENT_IMAP_SESSIONS + 1);
});

async function imapFixture(
	t: TestContext,
	mode: "tls" | "starttls" | "plaintext",
) {
	const sockets = new Set<Socket>();
	const commands: { name: string; encrypted: boolean }[] = [];
	const context = createSecureContext(loopbackTlsOptions);
	const responses = new Map([
		["NAMESPACE", '* NAMESPACE (("" "/")) NIL NIL'],
		["LIST", '* LIST (\\HasNoChildren) "/" INBOX'],
		["LSUB", '* LSUB () "/" INBOX'],
		["LOGOUT", "* BYE Test session ended"],
	]);

	function handleConnection(connection: Socket) {
		function listen(socket: Socket, encrypted: boolean) {
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
			socket.on("error", () => socket.destroy());
			const lines = createInterface({ input: socket });
			lines.on("line", (line) => {
				const [tag, name] = line.split(" ", 2);
				if (!tag || !name) return;
				commands.push({ name, encrypted });
				if (name === "STARTTLS" && !encrypted && mode === "starttls") {
					lines.close();
					socket.write(`${tag} OK Begin TLS\r\n`);
					listen(
						new TLSSocket(socket, { isServer: true, secureContext: context }),
						true,
					);
					return;
				}
				const startTls = !encrypted && mode === "starttls" ? " STARTTLS" : "";
				const reply =
					name === "CAPABILITY"
						? `* CAPABILITY IMAP4rev1 NAMESPACE${startTls}`
						: responses.get(name);
				if (reply) socket.write(`${reply}\r\n`);
				if (reply || (name === "LOGIN" && encrypted))
					socket.write(`${tag} OK Completed\r\n`);
				else socket.write(`${tag} BAD Unsupported command\r\n`);
				if (name === "LOGOUT") socket.end();
			});
		}
		listen(connection, mode === "tls");
		connection.write("* OK Isolated test IMAP\r\n");
	}

	const server =
		mode === "tls"
			? createTlsServer(loopbackTlsOptions, handleConnection)
			: createNetServer(handleConnection);
	t.after(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const run = createImapSession({
		...testConfig,
		imapConnectionMode: mode === "tls" ? "tls" : "starttls",
		imapPort: address.port,
	});
	return { run, commands };
}

for (const mode of ["tls", "starttls"] as const) {
	test(`IMAP authenticates and lists mailboxes over ${mode}`, {
		timeout: 10_000,
	}, async (t) => {
		const { run, commands } = await imapFixture(t, mode);
		const mailboxes = await run((client) => client.list());
		assert.deepEqual(
			mailboxes.map(({ path }) => path),
			["INBOX"],
		);
		assert.deepEqual(
			commands.filter(({ name }) => name === "LOGIN"),
			[{ name: "LOGIN", encrypted: true }],
		);
		assert.equal(
			commands.some(({ name }) => name === "STARTTLS"),
			mode === "starttls",
		);
	});
}

test("IMAP refuses a plaintext-only endpoint before sending credentials", {
	timeout: 10_000,
}, async (t) => {
	const { run, commands } = await imapFixture(t, "plaintext");
	await assert.rejects(
		run((client) => client.list()),
		{ code: "CONNECTION_FAILED" },
	);
	assert.deepEqual(commands, [{ name: "CAPABILITY", encrypted: false }]);
});

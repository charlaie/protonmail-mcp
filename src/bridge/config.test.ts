import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ConfigSchema } from "./config.js";

const credentials = {
	user: "me@example.com",
	password: "test-password",
};

test("legacy settings default to STARTTLS and only encrypted modes are allowed", () => {
	const defaults = ConfigSchema.parse(credentials);
	assert.equal(defaults.imapConnectionMode, "starttls");
	assert.equal(defaults.smtpConnectionMode, "starttls");
	const mixed = ConfigSchema.parse({
		...credentials,
		imapConnectionMode: "tls",
	});
	assert.equal(mixed.imapConnectionMode, "tls");
	assert.equal(mixed.smtpConnectionMode, "starttls");
	assert.equal(
		ConfigSchema.safeParse({ ...credentials, smtpConnectionMode: "plain" })
			.success,
		false,
	);
	assert.equal(
		ConfigSchema.safeParse({
			...credentials,
			imapConnectionMode: "tls",
			smtpConnectionMode: "tls",
			host: "remote.example",
		}).success,
		false,
	);
});

test("Bridge usernames can round-trip through saved config as sender addresses", () => {
	assert.equal(
		ConfigSchema.safeParse({ ...credentials, user: "me" }).success,
		false,
	);
	const parsed = ConfigSchema.parse({
		...credentials,
		user: " Me@Example.COM ",
	});
	assert.equal(parsed.user, "Me@Example.COM");
	assert.deepEqual(parsed.ownAddresses, ["me@example.com"]);
	assert.deepEqual(ConfigSchema.parse(parsed), parsed);
});

test("insecure TLS is restricted to literal loopback hosts, with localhost pinned to IPv4", () => {
	for (const host of [
		"127.0.0.1",
		"127.20.30.40",
		"::1",
		"localhost",
		"LOCALHOST",
	])
		assert.equal(
			ConfigSchema.safeParse({ ...credentials, host: host }).success,
			true,
		);
	for (const host of [
		"bridge.example.com",
		"192.168.1.2",
		"127.evil.example",
		"localhost.evil.example",
		"2130706433",
		"::ffff:192.168.1.2",
	])
		assert.equal(
			ConfigSchema.safeParse({ ...credentials, host: host }).success,
			false,
		);
	assert.equal(
		ConfigSchema.parse({ ...credentials, host: "localhost" }).host,
		"127.0.0.1",
	);
	assert.equal(
		ConfigSchema.parse({
			...credentials,
			host: "bridge.example.com",
			tlsRejectUnauthorized: true,
		}).tlsRejectUnauthorized,
		true,
	);
	assert.deepEqual(
		ConfigSchema.parse({
			...credentials,
			ownAddresses: ["Alias@example.com", "me@example.com"],
		}).ownAddresses,
		["me@example.com", "alias@example.com"],
	);
});

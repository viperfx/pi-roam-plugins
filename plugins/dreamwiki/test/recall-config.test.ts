// Key-file parsing: the bearer token is read from an on-machine env file, never from config/wire/UI. These exercise
// the pure parser (`parseEnvValue`) and `~` expansion; `readApiKey` itself just wraps `readFileSync` + the parser.

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { expandHome, parseEnvValue, readApiKey } from "../src/recall-config.ts";

it("parses the named key from a KEY=value env file, last assignment wins", () => {
	const text = [
		"# Hindsight API env",
		"",
		"HINDSIGHT_API_URL=http://127.0.0.1:8888",
		"HINDSIGHT_API_TENANT_API_KEY=old-value",
		'export HINDSIGHT_API_TENANT_API_KEY="tenant-secret-123"',
	].join("\n");
	assert.equal(parseEnvValue(text, "HINDSIGHT_API_TENANT_API_KEY"), "tenant-secret-123");
	assert.equal(parseEnvValue(text, "HINDSIGHT_API_URL"), "http://127.0.0.1:8888");
});

it("strips single/double quotes and the export prefix, ignores comments and blanks", () => {
	assert.equal(parseEnvValue("export K='quoted'", "K"), "quoted");
	assert.equal(parseEnvValue('K="dq"', "K"), "dq");
	assert.equal(parseEnvValue("# K=commented\nK=real", "K"), "real");
});

it("returns undefined for an absent or empty value", () => {
	assert.equal(parseEnvValue("OTHER=x", "K"), undefined);
	assert.equal(parseEnvValue("K=", "K"), undefined);
	assert.equal(parseEnvValue("", "K"), undefined);
});

it("expands a leading ~ to the home directory, leaves other paths unchanged", () => {
	assert.equal(expandHome("~/x/y", "/home/me"), "/home/me/x/y");
	assert.equal(expandHome("~", "/home/me"), "/home/me");
	assert.equal(expandHome("/abs/path", "/home/me"), "/abs/path");
	assert.equal(expandHome("rel/path", "/home/me"), "rel/path");
});

it("reads a key from a real file and fails open (undefined) when the file is missing", () => {
	const dir = mkdtempSync(join(tmpdir(), "dreamwiki-recall-"));
	const path = join(dir, "api.env");
	writeFileSync(path, "HINDSIGHT_API_TENANT_API_KEY=from-file\n");
	assert.equal(readApiKey(path, "HINDSIGHT_API_TENANT_API_KEY"), "from-file");
	assert.equal(readApiKey(join(dir, "nope.env"), "HINDSIGHT_API_TENANT_API_KEY"), undefined);
	assert.equal(readApiKey(path, "ABSENT_NAME"), undefined);
});

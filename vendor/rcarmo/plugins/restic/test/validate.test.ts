import assert from "node:assert/strict";
import { it } from "node:test";
import {
	parseCredentialEnv,
	redactSecrets,
	retentionArgs,
	validateAbsolutePath,
	validateBackupOptions,
	validateBackupPaths,
	validateCredential,
	validateRepositoryUri,
	validateSnapshotId,
} from "../validate.ts";

it("accepts backend URIs and local paths, refuses embedded passwords", () => {
	assert.equal(validateRepositoryUri("s3:s3.amazonaws.com/bucket/path"), "s3:s3.amazonaws.com/bucket/path");
	assert.equal(validateRepositoryUri("sftp:user@host:/srv/repo"), "sftp:user@host:/srv/repo");
	assert.equal(validateRepositoryUri("/srv/restic-repo"), "/srv/restic-repo");
	assert.throws(() => validateRepositoryUri("rest:https://user:secret@host/repo"), /embed a password/);
	assert.throws(() => validateRepositoryUri("relative/path"), /absolute path or start with/);
	assert.throws(() => validateRepositoryUri("--repo"), /dash/);
	assert.throws(() => validateRepositoryUri("s3:has space"), /whitespace/);
});

it("refuses malformed backends and embedded or inline credentials", () => {
	for (const uri of [
		"rest:https://user@host/repo",
		"rest:https://@host/repo",
		"rest:https:/host/repo",
		"rest:ftp://host/repo",
		"rest:https://host/repo?password=secret",
		"rest:https://host/repo#secret",
		"rest:https://host\\@evil/repo",
		"s3:https:/host/bucket",
		"s3:http://user:secret@host/bucket",
		"s3:host/",
		"s3:host//bucket",
		"sftp:user:secret@host:/repo",
		"sftp://user:secret@host/repo",
		"sftp:-oProxyCommand@host:/repo",
		"rclone::s3,secret_access_key=secret:repo",
		"rclone:name,token=secret:repo",
		"rclone:name",
		"b2:bucket",
		"azure:account:secret@container",
		"gs:https://host/container",
		"S3:host/bucket",
		"//host/share",
	]) {
		assert.throws(() => validateRepositoryUri(uri), { message: /^restic:/ }, uri);
	}
	for (const uri of [
		"s3:https://minio.example:9000/bucket/repo",
		"rest:https://[::1]:8000/repo",
		"rclone:backup:repo",
		"sftp://user@host:2222/srv/repo",
		"b2:bucket:repo",
		"azure:container:/repo",
		"gs:bucket:/repo",
		"/srv/restic repo",
	])
		assert.equal(validateRepositoryUri(uri), uri);
});

it("validates backup and restore paths", () => {
	assert.deepEqual(validateBackupPaths(["/home/user/docs", "/home/user/docs", "/etc"]), ["/home/user/docs", "/etc"]);
	assert.throws(() => validateBackupPaths([]), /at least one/);
	assert.throws(() => validateAbsolutePath("relative"), /absolute/);
	assert.throws(() => validateAbsolutePath("/"), /root/);
	assert.throws(() => validateAbsolutePath("-rf"), /dash/);
	assert.throws(() => validateAbsolutePath("/srv/../data"), /dot segments/);
	assert.throws(() => validateAbsolutePath("/srv/data\n"), /control characters/);
});

it("builds retention flags only for non-zero counts", () => {
	assert.deepEqual(retentionArgs({ keepLast: 7, keepDaily: 0, keepWeekly: 4, keepMonthly: 0 }), [
		"--keep-last",
		"7",
		"--keep-weekly",
		"4",
	]);
});

it("validates snapshot IDs and refuses latest", () => {
	assert.equal(validateSnapshotId("ABCDEF12"), "abcdef12");
	assert.throws(() => validateSnapshotId("latest"), /hex/);
	assert.throws(() => validateSnapshotId("abc; rm -rf /"), /hex/);
});

it("allowlists credential env keys and redacts secret values", () => {
	const credential = validateCredential({
		password: "correct horse",
		env: { AWS_ACCESS_KEY_ID: "AKIAEXAMPLE", AWS_SECRET_ACCESS_KEY: "shhh-secret" },
	});
	assert.equal(credential.env.AWS_ACCESS_KEY_ID, "AKIAEXAMPLE");
	assert.throws(() => validateCredential({ password: "x", env: { LD_PRELOAD: "/tmp/evil.so" } }), /not allowed/);
	assert.throws(() => validateCredential({ password: "" }), /empty/);
	assert.throws(
		() => validateCredential({ password: "x", env: parseCredentialEnv("__proto__=masked") }),
		/not allowed/,
	);
	assert.throws(
		() => validateCredential({ password: "x", env: { AWS_ACCESS_KEY_ID: 1 } as unknown as Record<string, string> }),
		/invalid/,
	);
	assert.equal(redactSecrets("leaked shhh-secret here", ["shhh-secret"]), "leaked [redacted] here");
	assert.deepEqual(parseCredentialEnv("AWS_ACCESS_KEY_ID=AKIA\n\nB2_ACCOUNT_ID=abc=def"), {
		AWS_ACCESS_KEY_ID: "AKIA",
		B2_ACCOUNT_ID: "abc=def",
	});
	assert.throws(() => parseCredentialEnv("no-equals"), /KEY=value/);
});

it("validates backup options as lists of bounded plain values", () => {
	assert.deepEqual(
		validateBackupOptions(["**/node_modules", "[a-z]*.tmp", "**/node_modules"], ["work files", "work files"]),
		{
			excludes: ["**/node_modules", "[a-z]*.tmp"],
			tags: ["work files"],
		},
	);
	for (const pattern of [
		"!include-again",
		"[unclosed",
		"[a-]",
		"[z-a]",
		"/",
		"a/../b",
		"a//b",
		"bad\npath",
		"z\\*",
		"x".repeat(257),
	])
		assert.throws(() => validateBackupOptions([pattern]), /invalid exclude/);
	for (const tag of ["one,two", "one\ntwo", " ", " leading", "x\u202ey", "x".repeat(257)])
		assert.throws(() => validateBackupOptions([], [tag]), /invalid backup tags/);
	assert.throws(
		() =>
			validateBackupOptions(
				[],
				Array.from({ length: 33 }, (_, i) => `tag${i}`),
			),
		/at most 32/,
	);
});

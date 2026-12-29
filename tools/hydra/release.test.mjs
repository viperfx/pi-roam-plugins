import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cargoNotice,
	daemonPin,
	nativeDependencies,
	productionPackages,
	validateDaemonPackage,
	validateElf,
	validateVersion,
} from "./release.mjs";

const version = "2.10.3";
const versionInputs = () => [
	{ name: "rcarmo.hydra", version },
	{ name: "pi-roam-hydra", version },
	{ name: "pi-roam-hydra", version },
	[
		{ name: "other", version: "2.0.0" },
		{ name: "pi-roam-hydra", version },
	],
];

test("a release tag must match the plugin manifests, Rust manifest and locked package", () => {
	assert.equal(validateVersion(...versionInputs()), version);
	assert.equal(validateVersion(...versionInputs(), `pi-roam-hydra-v${version}`), version);
	for (const tag of [
		"",
		`v${version}`,
		`pi-roam-hydra-v${version}-rc.1`,
		"pi-roam-hydra-v2.10.4",
		`pi-roam-hydra-v${version}\n`,
	]) {
		assert.throws(() => validateVersion(...versionInputs(), tag), /Hydra release tag/);
	}
	const labels = [/version/, /Hydra package.json version/, /Hydra Cargo.toml version/, /Hydra Cargo.lock version/];
	for (const [i, label] of labels.entries()) {
		const inputs = versionInputs();
		(i === 3 ? inputs[i][1] : inputs[i]).version = "99.0.invalid";
		assert.throws(() => validateVersion(...inputs), label);
	}
	const inputs = versionInputs();
	inputs[0].version += "\n";
	assert.throws(() => validateVersion(...inputs), /version/);
});

test("pi-env must match the reviewed pin, locked connector and installed packages", () => {
	const name = "@earendil-works/pi-env";
	const roam = "@earendil-works/pi-roam";
	const connector = { dependencies: { [name]: daemonPin.version } };
	const daemon = { name, version: daemonPin.version, license: "MIT" };
	const lock = {
		packages: {
			[name]: [`${name}@${daemonPin.version}`, "", {}, daemonPin.integrity],
			[roam]: [`${roam}@${daemonPin.version}`, "", connector, "dummy-integrity"],
		},
	};
	validateDaemonPackage(lock, connector, daemon);
	const wrongIntegrity = structuredClone(lock);
	wrongIntegrity.packages[name][3] = "unreviewed";
	assert.throws(() => validateDaemonPackage(wrongIntegrity, connector, daemon), /bun.lock pi-env integrity/);
	const wrongConnector = structuredClone(lock);
	wrongConnector.packages[roam][2].dependencies[name] = "2.0.0";
	assert.throws(() => validateDaemonPackage(wrongConnector, connector, daemon), /locked connector pi-env version/);
	assert.throws(() => validateDaemonPackage(lock, { dependencies: {} }, daemon), /installed connector pi-env version/);
	assert.throws(
		() => validateDaemonPackage(lock, connector, { ...daemon, version: "2.0.0" }),
		/installed pi-env version/,
	);
	assert.throws(() => validateDaemonPackage(lock, connector, { ...daemon, license: "custom" }), /review the upstream/);
});

test("the reviewed pi-env pin matches the workspace lock and installed SDK", () => {
	const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
	validateDaemonPackage(
		Bun.JSONC.parse(read("bun.lock")),
		JSON.parse(read("node_modules/@earendil-works/pi-roam/package.json")),
		JSON.parse(read("node_modules/@earendil-works/pi-env/package.json")),
	);
	assert.ok(read("tools/hydra/install.sh").includes(`[ "$ev" = 'pi-env ${daemonPin.version}' ]`));
});

function elf(machine) {
	const header = Buffer.alloc(64);
	header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
	header.writeUInt16LE(3, 16);
	header.writeUInt16LE(machine, 18);
	header.writeUInt32LE(1, 20);
	return header;
}

test("Linux executables require a native ELF machine and a 64-bit little-endian executable header", () => {
	validateElf(elf(62), "x64", "test");
	validateElf(elf(183), "arm64", "test");
	assert.throws(() => validateElf(elf(62), "arm64", "test"), /wrong ELF architecture/);
	assert.throws(() => validateElf(elf(62), "__proto__", "test"), /unsupported Linux architecture/);
	assert.throws(() => validateElf(Buffer.alloc(12), "arm64", "test"), /expected.*64-bit/);
	for (const [offset, value] of [
		[4, 1],
		[5, 2],
		[7, 9],
		[16, 1],
	]) {
		const wrong = elf(62);
		wrong[offset] = value;
		assert.throws(() => validateElf(wrong, "x64", "test"), /expected.*64-bit/);
	}
});

test("notices follow native normal and build dependencies without dev-only packages", () => {
	const dep = (pkg, kind) => ({ pkg, dep_kinds: [{ kind }] });
	const node = (id, ...deps) => ({ id, deps });
	const graph = {
		root: "hydra",
		nodes: [
			node("hydra", dep("normal", null), dep("build", "build"), dep("dev", "dev")),
			node("normal", dep("transitive", null), dep("build", "build")),
			node("transitive"),
			node("build", dep("transitive", null)),
			node("dev", dep("dev-transitive", null)),
			node("dev-transitive"),
		],
	};
	const packages = graph.nodes.map(({ id }) => ({ id }));
	const collected = nativeDependencies({ packages, resolve: graph });
	assert.deepEqual(
		collected.map(({ id }) => id),
		["build", "normal", "transitive"],
	);
	assert.throws(
		() => nativeDependencies({ packages: packages.filter(({ id }) => id !== "normal"), resolve: graph }),
		/incomplete Cargo dependency graph/,
	);
});

test("declared notices must resolve to regular files inside the crate", () => {
	const root = mkdtempSync(join(tmpdir(), "hydra-notices-"));
	try {
		const dir = join(root, "crate");
		mkdirSync(dir);
		mkdirSync(join(dir, "docs"));
		writeFileSync(join(dir, "docs", "COPYING.txt"), "Example licence\n");
		writeFileSync(join(root, "outside.txt"), "Not a dependency notice\n");
		symlinkSync(join(root, "outside.txt"), join(dir, "out"));
		const manifest = { name: "crate", version: "1.0.0", manifest_path: join(dir, "Cargo.toml"), source: "fixture" };
		assert.match(cargoNotice({ ...manifest, license_file: "docs/COPYING.txt" }), /Example licence/);
		for (const license_file of ["../outside.txt", join(root, "outside.txt"), "out"]) {
			assert.throws(() => cargoNotice({ ...manifest, license_file }), /notice outside crate/);
		}
		assert.throws(() => cargoNotice({ ...manifest, license_file: "docs" }), /not a regular file/);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});

test("exclude features enabled only by the fixture server, never omit a production package", () => {
	const items = [
		{ name: "iroh-relay", version: "1.7.0" },
		{ name: "fixture-only", version: "1" },
	];
	const tree = "pi-roam-hydra v0.1.0 (here)\niroh-relay v1.7.0\niroh-relay v1.7.0 (proc-macro) (*)\n";
	assert.deepEqual(productionPackages(items, tree), items.slice(0, 1));
	assert.throws(() => productionPackages(items, `${tree}missing v1\n`));
	assert.throws(() => productionPackages([], ""));
});

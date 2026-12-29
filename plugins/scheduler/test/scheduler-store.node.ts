// Run the real SchedulerStore on the case server; the browser fixture never runs task commands.
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { caseServer } from "@earendil-works/pi-roam/v1/testing";
import type { SchedulerConfigureInput } from "../contract.ts";
import { SchedulerStore } from "../store.ts";

function path() {
	return join(caseServer().dataDir, "scheduler-component.sqlite");
}

function withStore<T>(read: (store: SchedulerStore) => T): T {
	const store = new SchedulerStore(path());
	try {
		return read(store);
	} finally {
		store.close();
	}
}

export async function initialize(defaults: SchedulerConfigureInput) {
	withStore((store) => store.updateSettings({ defaultTimezone: "UTC", ...defaults }));
}

export async function removeFixture() {
	const database = path();
	for (const suffix of ["", "-wal", "-shm"]) rmSync(database + suffix, { force: true });
}

export async function getSettings() {
	return withStore((store) => store.getSettings());
}

export async function listTasks(session?: SessionId) {
	return withStore((store) => store.listTasks(session));
}

export async function getTask(id: string) {
	return withStore((store) => store.getTask(id));
}

export async function createTask(input: Parameters<SchedulerStore["createTask"]>[0]) {
	return withStore((store) => store.createTask(input));
}

export async function updateTask(input: Parameters<SchedulerStore["updateTask"]>[0]) {
	return withStore((store) => store.updateTask(input));
}

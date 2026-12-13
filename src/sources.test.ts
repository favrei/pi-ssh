import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { DRIVERS, type SourceRuntime } from "./sources";
import type { SshTarget } from "./types";
import { shQuote } from "./utils";

function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pi-ssh-source-"));
	const ssh = join(dir, "ssh");
	const modeFile = join(dir, "size-mode");
	const tailCalls = join(dir, "tail-calls");
	const mode = (value: string) => writeFileSync(modeFile, `${value}\n`);
	mode("normal");
	writeFileSync(tailCalls, "");
	// No real SSH. Normally execute the generated remote command against the fixture
	// file; override size queries to simulate transport and remote command failures.
	writeFileSync(ssh, `#!/bin/bash
export PATH=/usr/bin:/bin
cmd="\${@: -1}"
read -r mode < ${shQuote(modeFile)}
case "$cmd" in
  *"wc -c"*)
    case "$mode" in
      ssh-error) exit 255 ;;
      command-error) printf '0\\n'; exit 1 ;;
      malformed) printf '0garbage\\n'; exit 0 ;;
      unsafe) printf '9007199254740992\\n'; exit 0 ;;
      empty) exit 0 ;;
      timeout) exec /bin/sleep 60 ;;
    esac ;;
  *"tail -c"*) printf 'tail\\n' >> ${shQuote(tailCalls)} ;;
  *) exit 1 ;;
esac
exec /bin/bash -c "$cmd"
`, { mode: 0o755 });
	const pathEnv = process.env.PATH;
	process.env.PATH = dir; // If the fake executable is absent, spawn must reject.
	t.after(() => {
		if (pathEnv === undefined) delete process.env.PATH;
		else process.env.PATH = pathEnv;
		rmSync(dir, { recursive: true, force: true });
	});
	const target: SshTarget = {
		remote: "fake@host", remoteCwd: dir, remoteHome: dir, socket: join(dir, "socket"),
		sshOptions: [], hasPython: false, loginShell: "/bin/bash", shellKind: "bash",
	};
	const source = { kind: "file", path: join(dir, "logs", "training's log") } as const;
	const driver = DRIVERS.file;
	return {
		file: source.path, ssh, mode,
		write(text: string) {
			mkdirSync(dirname(source.path), { recursive: true });
			writeFileSync(source.path, text);
		},
		validate: () => driver.validate(target, source),
		init: () => driver.initRuntime(target, source),
		rehydrate: () => driver.rehydrateRuntime(target, source),
		poll: (rt: SourceRuntime) => driver.poll(target, source, rt, { readDeltas: true }),
		tailCount: () => readFileSync(tailCalls, "utf8").split("\n").length - 1,
	};
}

const lines = (...values: string[]) => ({ matches: values.map((line) => ({ line })) });

test("file monitor skips a timed-out size poll without replaying unchanged history", async (t) => {
	const f = fixture(t);
	f.write("historical milestone\n");
	const rt = await f.init();
	f.mode("timeout");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const pending = f.poll(rt);
	t.mock.timers.tick(20_000);
	const result = await pending;
	t.mock.timers.reset();
	assert.deepEqual(result, {});
	assert.equal(f.tailCount(), 0);
	f.mode("normal");
	assert.deepEqual(await f.poll(rt), lines());
});

test("file monitor delivers lines appended during failed size polls exactly once after recovery", async (t) => {
	const f = fixture(t);
	f.write("historical milestone\n");
	const rt = await f.init();
	for (const failure of ["ssh-error", "command-error", "malformed", "unsafe", "empty"]) {
		f.mode(failure);
		appendFileSync(f.file, `${failure}\n`);
		assert.deepEqual(await f.poll(rt), {}, failure);
	}
	assert.equal(f.tailCount(), 0);
	f.mode("normal");
	assert.deepEqual(await f.poll(rt), lines("ssh-error", "command-error", "malformed", "unsafe", "empty"));
	assert.deepEqual(await f.poll(rt), lines());
});

test("file monitor does not confuse unreadable logs with missing or empty logs", { skip: process.getuid?.() === 0 }, async (t) => {
	const f = fixture(t);
	f.write("historical milestone\n");
	const rt = await f.init();
	chmodSync(f.file, 0o000);
	try {
		assert.deepEqual(await f.poll(rt), {});
		assert.equal(f.tailCount(), 0);
	} finally {
		chmodSync(f.file, 0o600);
	}
	const parent = dirname(f.file);
	chmodSync(parent, 0o600);
	let pending: SourceRuntime;
	try {
		pending = await f.init();
	} finally {
		chmodSync(parent, 0o700);
	}
	assert.deepEqual(await f.poll(pending), {}); // First reliable observation seeds EOF.
	assert.deepEqual(await f.poll(rt), lines());
});

test("file monitor resets on confirmed zero and on a shorter replacement file", async (t) => {
	const f = fixture(t);
	f.write("historical milestone\n");
	const rt = await f.init();
	f.write("");
	assert.deepEqual(await f.poll(rt), lines());
	f.write("new milestone\n");
	assert.deepEqual(await f.poll(rt), lines("new milestone"));
	renameSync(f.file, `${f.file}.1`);
	f.write("rotated\n");
	assert.deepEqual(await f.poll(rt), lines("rotated"));
	assert.deepEqual(await f.poll(rt), lines());
});

test("file monitor reads a longer replacement from the start after confirmed disappearance", async (t) => {
	const f = fixture(t);
	f.write("old log\n");
	const rt = await f.init();
	renameSync(f.file, `${f.file}.1`);
	assert.deepEqual(await f.poll(rt), {});
	f.write("first milestone\nsecond milestone\n");
	assert.deepEqual(await f.poll(rt), lines("first milestone", "second milestone"));
	assert.deepEqual(await f.poll(rt), lines());
});

test("file monitor can attach before the file or its parent directory exists", async (t) => {
	const f = fixture(t);
	await f.validate();
	const rt = await f.init();
	assert.deepEqual(await f.poll(rt), {});
	f.write("first milestone\n");
	assert.deepEqual(await f.poll(rt), lines("first milestone"));
	assert.deepEqual(await f.poll(rt), lines());
});

test("file monitor seeds EOF on the first reliable observation after failed attach or rehydrate", async (t) => {
	const f = fixture(t);
	f.write("historical milestone\n");
	f.mode("empty");
	const attached = await f.init();
	renameSync(f.ssh, `${f.ssh}.disabled`);
	const rehydrated = await f.rehydrate(); // Spawn rejects instead of returning a failed exit code.
	renameSync(`${f.ssh}.disabled`, f.ssh);
	assert.deepEqual(await f.poll(attached), {});
	assert.deepEqual(await f.poll(rehydrated), {});
	f.mode("normal");
	assert.deepEqual(await f.poll(attached), {});
	assert.deepEqual(await f.poll(rehydrated), {});
	assert.equal(f.tailCount(), 0);
	appendFileSync(f.file, "after recovery\n");
	for (const rt of [attached, rehydrated]) {
		assert.deepEqual(await f.poll(rt), lines("after recovery"));
		assert.deepEqual(await f.poll(rt), lines());
	}
});

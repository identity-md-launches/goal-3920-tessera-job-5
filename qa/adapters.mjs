import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { inspection, interruptPublication } from "../test/support/intake-adapters.mjs";

// Exercise launcher control flow without a compiler, driver, database or URL
// from the host. The overlay doesn't contain the base PostgreSQL suites.
const launcher = new URL("../scripts/test-postgres.mjs", import.meta.url);
const script = readFileSync(launcher, "utf8").replace(/^import .* from .*;$/gm, "")
  .replaceAll("import.meta.url", JSON.stringify(launcher.href));
function launch(url, missing = "", buildStatus = 0) {
  const runs = [], errors = [];
  const stop = {};
  let exit = 0;
  try {
    runInNewContext(script, {
      URL, fileURLToPath,
      process: { env: { TESSERA_PG_URL: url }, execPath: "node", exit(code) { exit = code; throw stop; } },
      console: { error(message) { errors.push(message); } },
      existsSync: path => !missing || !path.pathname.endsWith(missing),
      spawnSync(command, args) {
        assert.equal(command, "node");
        runs.push([...args]);
        return { status: runs.length === 1 ? buildStatus : 0 };
      },
    });
  } catch (error) {
    if (error !== stop) throw error;
  }
  return { runs, errors, exit };
}

test("live launcher guards run before compilation and retain every suite", () => {
  for (const invalid of [undefined, "  ", "https://private-value.invalid"]) {
    const { runs, errors, exit } = launch(invalid);
    assert.equal(exit, 1);
    assert.deepEqual(runs, []);
    assert.doesNotMatch(errors.join(" "), /private-value/);
  }
  const url = "postgresql://db.invalid/test";
  const suites = ["postgres/conformance", "postgres/concurrency", "postgres/silent", "postgres/inbound",
    "intake-private", "intake-adapters", "intake-privacy"].map(name => "test/" + name + ".test.mjs");
  for (const file of [...suites, "src/persistence/pg-client.ts", "node_modules/typescript/bin/tsc"]) {
    const result = launch(url, file);
    assert.equal(result.exit, 1, file);
    assert.deepEqual(result.runs, []);
  }
  const failed = launch(url, "", 2);
  assert.equal(failed.exit, 2);
  assert.equal(failed.runs.length, 1);
  const { runs, exit } = launch(url);
  assert.equal(exit, 0);
  assert.equal(runs.length, 2);
  assert.match(runs[0][0], /typescript\/bin\/tsc$/);
  assert.deepEqual(runs[1], ["--test", "--test-concurrency=1", ...suites]);
  for (const file of suites.slice(-2)) {
    const source = readFileSync(new URL("../" + file, import.meta.url), "utf8");
    assert.match(source, /!process\.env\.TESSERA_OFFLINE_CHECK\s*&&\s*process\.env\.TESSERA_PG_URL/);
    assert.match(source, /support\/persistence\/real-postgres\.mjs/);
  }
});

test("checkpoint barrier waits for delivery and cancellation suppresses completion", async () => {
  const runner = inspection([["model", "abc"]], true);
  const events = [];
  const controller = new AbortController();
  const pending = runner.run({ cancellation: controller.signal }, async event => {
    await Promise.resolve();
    events.push(event);
  });
  await runner.reached;
  assert.deepEqual(events.map(event => event.type), ["progress", "file"]);
  assert.equal(events[1].file.sha256, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  controller.abort();
  runner.resume();
  assert.equal((await pending).outcome, "cancelled");
  assert.equal(events.length, 2);
});

test("the two publication faults straddle the transaction boundary", async () => {
  for (const after of [false, true]) {
    let commits = 0;
    const store = { async transact(fn) {
      const result = await fn({ operation: async key => key === "target" ? {} : null });
      commits++;
      return result;
    } };
    const fault = interruptPublication(store, "target", Error("injected"), after);
    await assert.rejects(fault.transact(() => 42), /injected/);
    assert.equal(commits, Number(after));
    assert.equal(await fault.transact(() => 42), 42);
    assert.equal(commits, 1 + Number(after));
  }
});

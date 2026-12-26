// Runnable on the delta checkout without the base, Git, npm packages or a database.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url));
const report = JSON.parse(read("qa/qualify.json"));
const compile = path => stripTypeScriptTypes(read(path).toString(), { mode: "transform" });
const moduleUrl = code => "data:text/javascript;base64," + Buffer.from(code).toString("base64");

test("the assembled registry requires original, current and action-specific grants", async () => {
  const contracts = moduleUrl(compile("src/persistence/contracts.ts"));
  const authz = compile("src/persistence/authz.ts").replace('"./contracts.js"', JSON.stringify(contracts));
  const { createAuthorizer } = await import(moduleUrl(authz));
  const actor = { id: "operator" };
  const at = "2026-03-01T00:00:00.000Z";
  const expiresAt = "2026-03-02T00:00:00.000Z";
  const actions = ["intake.run", "intake.release"];
  const grants = actions.map(action => ({ id: action, actorId: actor.id, recordTypes: "*", actions: [action], expiresAt }));
  const auth = createAuthorizer(grants);
  for (const [i, action] of actions.entries()) {
    const capability = grants[i];
    const allowed = overrides => auth.authorize({ actor, capability, action, at, targets: [], ...overrides }).allowed;
    assert.equal(allowed({}), true);
    assert.equal(allowed({ capability: grants[1 - i] }), false);
    assert.equal(allowed({ capability: { ...capability } }), false);
    assert.equal(allowed({ actor: { id: "different" } }), false);
    assert.equal(allowed({ at: expiresAt }), false);
  }
});

test("qualified product deltas match the tested bytes", () => {
  assert.equal(report.baseCommit, "86e7ba12c6bd4057a53b194c7a877e80388a013b");
  assert.equal(report.baseTree, "87f89ed261525a1aa09eb04481d973a49747c42a");
  assert.match(report.productTree, /^[0-9a-f]{40}$/);
  assert.equal(Object.keys(report.sha256).length, report.productPaths);
  for (const name of ["identity", "publication", "service", "session"]) {
    assert.ok(report.sha256["src/intake/" + name + ".ts"]);
  }
  for (const [path, digest] of Object.entries(report.sha256)) {
    assert.match(path, /^(src|test|schemas|scripts|docs)\/[a-zA-Z0-9_./-]+$/);
    assert.ok(!path.split("/").includes(".."));
    assert.equal(createHash("sha256").update(read(path)).digest("hex"), digest, path);
  }
  const strict = report.strict;
  assert.equal(strict.exit, 0);
  assert.equal(strict.tests, strict.pass + strict.skipped);
  assert.equal(strict.fail + strict.cancelled + strict.todo, 0);
  assert.ok(strict.pass >= 1247);
});

test("all sparse sizes, mutation rejections and publication outcomes meet qualification bounds", () => {
  const { runs, mutations, publication, progress } = report.sparse;
  const MiB = 2 ** 20;
  assert.deepEqual(runs.map(r => r.bytes / MiB), [64, 256, 1024]);
  const hashes = JSON.parse(read("qa/sparse.json")).runs;
  for (const [i, run] of runs.entries()) {
    assert.equal(run.sha256, hashes[i].sha256);
    assert.equal(run.sha256, run.independentStreamSha256);
    assert.ok(run.allocatedBytes > 0 && run.allocatedBytes < run.bytes / 64);
    assert.ok(run.child.samples >= run.bytes / MiB);
    assert.ok(run.child.heapTotalPeak <= 64 * MiB);
    assert.equal(run.parent.rssPeak - run.parent.rssStart, run.parent.rssGrowth);
    assert.ok(run.parent.rssGrowth >= 0 && run.parent.rssGrowth <= 128 * MiB);
  }
  for (const [metric, peak, spread] of [["heapUsedPeak", 24, 4], ["externalPeak", 48, 8]]) {
    const series = runs.map(run => run.child[metric]);
    assert.ok(Math.min(...series) > 0 && Math.max(...series) <= peak * MiB);
    assert.ok(Math.max(...series) - Math.min(...series) <= spread * MiB);
  }
  assert.ok(progress.distinctBytesDone.some(n => n > 0 && n < progress.bytesTotal));
  assert.deepEqual(mutations.map(m => m.mutation), ["overwrite", "replacement", "truncation"]);
  assert.ok(mutations.every(m => m.outcome === "rejected" && m.reasonCode === "intake/input-changed"));
  assert.equal(publication.length, runs.length + mutations.length);
  assert.ok(publication.every(p => p.status === "succeeded" && p.code === null));
});

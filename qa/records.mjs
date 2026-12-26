// Runs on the source overlay alone, including before the offline build.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const schema = kind => JSON.parse(read(`schemas/${kind}-record.v1.schema.json`));
const disposition = schema("intake-disposition");
const finding = schema("finding");

function closed(schema, names) {
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual([...schema.required].sort(), [...names].sort());
  assert.deepEqual(Object.keys(schema.properties).sort(), [...names].sort());
}

test("immutable envelopes share one exact, typed manifest pin", () => {
  const common = ["schemaVersion", "recordType", "revisionId", "manifest"];
  closed(disposition, [...common, "intakeId", "profile", "scannerVersion", "policyDigest", "status"]);
  closed(finding, [...common, "findingId", "finding"]);
  assert.deepEqual(disposition.properties.manifest, finding.properties.manifest);
  assert.deepEqual(disposition.$defs, finding.$defs);
  const pin = finding.properties.manifest;
  closed(pin, ["manifestId", "manifestRevisionId"]);
  const uuid = "00000000-0000-4000-8000-000000000001";
  for (const [field, kind] of [["manifestId", "manifest"], ["manifestRevisionId", "revision"]]) {
    const key = kind + "Id";
    assert.equal(pin.properties[field].$ref, "#/$defs/" + key);
    const pattern = new RegExp(finding.$defs[key].pattern, "u");
    for (const type of ["manifest", "revision", "finding", "source"]) {
      assert.equal(pattern.test(`urn:tessera:${type}:${uuid}`), kind === type);
    }
    assert.equal(pattern.test(`urn:tessera:${kind}:${uuid}\n`), false);
  }
  assert.equal(finding.properties.finding.$ref, "https://github.com/khaed1/Tessera/schemas/finding.v1.schema.json");
  const subject = finding.properties.finding.properties.scope.properties.subject;
  closed(subject, ["kind", "recordId"]);
  assert.equal(subject.properties.kind.const, "record");
  assert.equal(subject.properties.recordId.$ref, "#/$defs/manifestId");
});

test("process intake exposes only the disposition dimension and bounded scanner metadata", () => {
  const { status, profile, scannerVersion, policyDigest } = disposition.properties;
  closed(status, ["schemaVersion", "intakeDisposition"]);
  assert.equal(profile.const, "process");
  for (const [property, length] of [[scannerVersion, 128], [policyDigest, 64]]) {
    const pattern = new RegExp(property.pattern, "u");
    const max = "a".repeat(length);
    assert.match(max, pattern);
    for (const invalid of ["", max + "a", max + "\n", "/" + max.slice(1)]) assert.doesNotMatch(invalid, pattern);
  }
});

test("every intake runtime export is public and documented", () => {
  const source = read("src/contracts/canonical/intake.ts");
  const index = read("src/contracts/canonical/index.ts");
  const guide = read("docs/contracts/records.md");
  const names = index.match(/export\s*\{([^}]*)\}\s*from "\.\/intake\.js"/)[1].split(",").map(s => s.trim());
  for (const [, name] of source.matchAll(/^export (?:class|function|const) (\w+)/gm)) {
    assert.ok(names.includes(name), name);
    assert.ok(guide.includes("`" + name + "`"), name);
  }
});

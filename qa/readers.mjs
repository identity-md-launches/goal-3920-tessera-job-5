/**
 * QA for the intake readers (directory, tar/gzip, ZIP).
 *
 * Node builtins only. It reads the reader sources as files and checks what
 * they may and may not touch, then runs the three focused reader test files
 * against those same sources (TypeScript loaded directly, no build step, no
 * dependency) and cross-checks the reported counts against the test files.
 *
 * Run from the repository root: node --test qa/readers.mjs
 */
import { existsSync, readFileSync } from "node:fs";
import nodeModule from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const self = fileURLToPath(import.meta.url);
const root = dirname(dirname(self));
const HOOK = "TESSERA_QA_READERS_HOOK";

if (process.env[HOOK] === "1") {
  // Loader mode: map the compiled layout the tests import (dist/**/*.js) onto the sources (src/**/*.ts).
  const src = pathToFileURL(join(root, "src")).href + "/";
  const dist = pathToFileURL(join(root, "dist")).href + "/";
  nodeModule.registerHooks({
    resolve(specifier, context, next) {
      if (/^\.{1,2}\//.test(specifier) && specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
        let url = new URL(specifier, context.parentURL).href;
        if (url.startsWith(dist)) url = src + url.slice(dist.length);
        if (url.startsWith(src)) {
          const typed = url.slice(0, -3) + ".ts";
          if (existsSync(fileURLToPath(typed))) return { url: typed, format: "module-typescript", shortCircuit: true };
        }
      }
      return next(specifier, context);
    },
  });
} else {
  const { default: test } = await import("node:test");
  const { default: assert } = await import("node:assert/strict");
  const { spawnSync } = await import("node:child_process");

  const SOURCES = ["src/intake/input.ts", "src/intake/tar.ts", "src/intake/zip.ts", "src/intake/paths.ts"];
  const TESTS = [
    { file: "test/intake-input.test.mjs", atLeast: 19 },
    { file: "test/intake-tar.test.mjs", atLeast: 18 },
    { file: "test/intake-zip.test.mjs", atLeast: 17 },
  ];
  const read = (path) => readFileSync(join(root, path), "utf8");
  const imports = (text) => [...text.matchAll(/^\s*import\s[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]);

  test("readers import only read-side builtins and the intake policy: no external programs, no extraction", () => {
    const allowed = new Set([
      "node:fs", "node:fs/promises", "node:path", "node:stream", "node:stream/promises", "node:zlib",
      "./paths.js", "./policy.js", "./ports.js",
    ]);
    for (const path of SOURCES) {
      const text = read(path);
      const found = imports(text);
      assert.ok(found.length > 0, path + " has no imports to check");
      for (const name of found) assert.ok(allowed.has(name), `${path} imports ${name}`);
      // Short failures: report the offending match, never the whole source.
      const clean = (pattern, why) => assert.equal(text.match(pattern)?.[0], undefined, `${path} ${why}`);
      clean(/\bimport\s*\(|\brequire\s*\(|\beval\s*\(|new Function\b/, path + " loads code dynamically");
      assert.doesNotMatch(text, /child_process|worker_threads|node:vm|node:net|node:http|\bprocess\.(env|binding|dlopen)/, path);
      assert.doesNotMatch(text, /\b(writeFile|appendFile|createWriteStream|mkdir|mkdtemp|rename|unlink|rm|rmdir|copyFile|cp|symlink|chmod|chown|utimes|truncate)\s*\(/, path + " writes to the filesystem");
    }
    const fsNames = [...read("src/intake/input.ts").matchAll(/import \{([^}]*)\} from "node:fs\/promises"/g)].flatMap((m) => m[1].split(",").map((n) => n.replace(/\btype\b/, "").trim()));
    const readOnly = new Set(["FileHandle", "access", "lstat", "open", "opendir", "readdir", "realpath", "stat"]);
    assert.ok(fsNames.length > 0);
    for (const name of fsNames) assert.ok(readOnly.has(name), `src/intake/input.ts imports ${name} from node:fs/promises`);
    assert.match(read("src/intake/input.ts"), /O_RDONLY \| constants\.O_NOFOLLOW/);
  });

  test("expansion is measured against compressed bytes zlib consumed, with integer ratios", () => {
    const tar = read("src/intake/tar.ts");
    const zip = read("src/intake/zip.ts");
    for (const [name, text] of [["tar", tar], ["zip", zip]]) {
      assert.match(text, /\.bytesWritten\b/, name + " does not read consumed input from zlib");
      assert.match(text, /createInflateRaw\(/, name);
      assert.match(text, /BigInt\(limits\.maxCompressionRatio\)/, name + " ratio is not integer bigint math");
      assert.match(text, /new PathRegistry\(\)/, name + " does not detect NFC collisions");
    }
    assert.doesNotMatch(tar, /createGunzip|createUnzip/, "tar lets zlib frame gzip members itself");
    assert.doesNotMatch(zip, /1n << 52n|Number\.isInteger\(ratio\)/, "zip still scales fractional ratios");
    assert.match(read("src/intake/input.ts"), /new PathRegistry\(\)/);
  });

  test("focused reader tests pass against the sources, and the counts match the test files", { timeout: 540_000 }, (t) => {
    const direct = typeof nodeModule.registerHooks === "function" && process.features.typescript !== undefined;
    const built = existsSync(join(root, "dist/intake/tar.js"));
    assert.ok(direct || built, `Node ${process.version} cannot load TypeScript sources and no build is present`);
    const env = { ...process.env, [HOOK]: direct ? "1" : "0" };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_OPTIONS;
    const flags = direct
      ? ["--experimental-transform-types", "--disable-warning=ExperimentalWarning", "--import", pathToFileURL(self).href]
      : [];
    let total = 0;
    for (const { file, atLeast } of TESTS) {
      const declared = (read(file).match(/^\s*test\(/gm) ?? []).length;
      const run = spawnSync(process.execPath, [...flags, "--test-reporter=tap", file], {
        cwd: root, env, encoding: "utf8", timeout: 170_000, maxBuffer: 64 * 1024 * 1024,
      });
      const output = `${run.stdout}\n${run.stderr}`;
      const count = (name) => Number(output.match(new RegExp(`^# ${name} (\\d+)$`, "m"))?.[1] ?? NaN);
      const failed = output.split("\n").filter((line) => /^not ok /.test(line)).join("; ");
      assert.equal(run.status, 0, `${file} exited ${run.status ?? run.signal}: ${failed || output.slice(-1500)}`);
      assert.equal(count("fail"), 0, file);
      assert.equal(count("cancelled"), 0, file);
      assert.equal(count("skipped"), 0, file);
      assert.equal(count("pass"), count("tests"), file);
      assert.ok(count("tests") >= declared, `${file} declares ${declared} tests but ${count("tests")} ran`);
      assert.ok(count("tests") >= atLeast, `${file} ran ${count("tests")} tests, expected at least ${atLeast}`);
      total += count("pass");
      t.diagnostic(`${file}: ${count("pass")}/${count("tests")} passed (${direct ? "sources" : "build"})`);
    }
    t.diagnostic(`reader tests passed: ${total}`);
  });
}

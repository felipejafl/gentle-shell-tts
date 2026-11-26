/**
 * The package layout contract (L12).
 *
 * The repository root is the installable Pi package: Pi reads `package.json`
 * from the checkout root, so the manifest, the extension entry it points at and
 * every path it promises to publish must exist. Nothing else in the suite
 * notices a broken manifest, and a broken manifest is invisible until someone
 * tries to install the package.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

type Manifest = {
  name: string;
  version: string;
  private: boolean;
  keywords: string[];
  repository: { url: string };
  homepage: string;
  bugs: { url: string };
  pi: { extensions: string[] };
  files: string[];
};

const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as Manifest;

test("the root manifest is a Pi package that actually loads", () => {
  assert.equal(manifest.name, "gentle-shell-tts");
  assert.ok(manifest.keywords.includes("pi-package"), "the pi-package keyword is what makes the package discoverable");
  assert.ok(manifest.repository.url.length > 0);
  assert.ok(manifest.homepage.length > 0);
  assert.ok(manifest.bugs.url.length > 0);

  assert.equal(manifest.pi.extensions.length, 1);
  const extensionDirectory = resolve(root, manifest.pi.extensions[0]);
  assert.ok(existsSync(extensionDirectory), `missing extension directory: ${extensionDirectory}`);

  const entry = resolve(extensionDirectory, "gentle-tts.ts");
  assert.ok(existsSync(entry), `missing extension entry: ${entry}`);
  assert.match(readFileSync(entry, "utf8"), /^export default function /m, "Pi loads the default export");
});

test("every published path exists and the changelog matches the version", () => {
  for (const entry of manifest.files) {
    assert.ok(existsSync(resolve(root, entry)), `missing published path: ${entry}`);
  }
  assert.ok(manifest.files.includes("CHANGELOG.md"), "the changelog ships with the package");

  const changelog = readFileSync(resolve(root, "CHANGELOG.md"), "utf8");
  assert.ok(
    changelog.includes(`## [${manifest.version}]`),
    `the changelog has no entry for version ${manifest.version}`,
  );
});

test("the package lives at the repository root, not in a nested directory", () => {
  // A git source is cloned and read from its root, so a nested package silently
  // stops being installable through `pi install git:...`.
  assert.equal(existsSync(resolve(root, "gentle-shell-tts")), false);
  assert.ok(existsSync(resolve(root, "lib", "controller.ts")));
  assert.ok(existsSync(resolve(root, "scripts", "tts-worker.py")));
});

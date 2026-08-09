import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";

const skillRoot = path.resolve(import.meta.dirname, "..");
const builderPath = path.join(skillRoot, "scripts", "build-release.mjs");
const signerPath = path.join(skillRoot, "scripts", "sign-release.mjs");
const trustCreatorPath = path.join(
  skillRoot,
  "scripts",
  "create-release-trust.mjs",
);
const releaseWorkflowPath = path.resolve(
  skillRoot,
  "..",
  "..",
  ".github",
  "workflows",
  "publish-keepflash-skill.yml",
);

async function runBuilder(outputPath) {
  const child = spawn(
    process.execPath,
    [
      builderPath,
      "--version",
      "1.1.0",
      "--sequence",
      "2",
      "--output",
      outputPath,
    ],
    { cwd: skillRoot, stdio: ["ignore", "pipe", "pipe"] },
  );
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const exitCode = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(exitCode, 0, Buffer.concat(stderr).toString("utf8"));
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

test("release builder emits a deterministic runtime-only bundle", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "keepflash-release-"));
  try {
    const firstPath = path.join(directory, "first.json");
    const secondPath = path.join(directory, "second.json");
    await runBuilder(firstPath);
    await runBuilder(secondPath);

    const first = await readFile(firstPath);
    const second = await readFile(secondPath);
    assert.deepEqual(first, second);
    const bundle = JSON.parse(first);
    assert.equal(bundle.schemaVersion, 1);
    assert.equal(bundle.skillId, "keepflash");
    assert.equal(bundle.version, "1.1.0");
    assert.equal(bundle.releaseSequence, 2);
    assert.deepEqual(
      bundle.files.map((file) => file.path),
      [
        "SKILL.md",
        "references/tool-contract.md",
        "references/troubleshooting.md",
        "scripts/keepflash.mjs",
        "scripts/setup.mjs",
      ],
    );
    assert.equal(
      bundle.files.some((file) => /tests|evals/.test(file.path)),
      false,
    );
    assert.equal(
      bundle.files.every((file) => /^[a-f0-9]{64}$/.test(file.sha256)),
      true,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("release signer emits a verifiable stable manifest", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "keepflash-release-"));
  try {
    const bundlePath = path.join(directory, "bundle.json");
    const manifestPath = path.join(directory, "manifest.json");
    await runBuilder(bundlePath);
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    const child = spawn(
      process.execPath,
      [
        signerPath,
        "--bundle",
        bundlePath,
        "--artifact-url",
        "https://releases.keepflash.com/skill/stable/1.1.0/bundle.json",
        "--channel",
        "stable",
        "--key-id",
        "release-test",
        "--released-at",
        "2026-08-09T00:00:00.000Z",
        "--expires-at",
        "2026-08-16T00:00:00.000Z",
        "--output",
        manifestPath,
      ],
      {
        cwd: skillRoot,
        env: {
          ...process.env,
          KEEPFLASH_SKILL_RELEASE_PRIVATE_KEY: privateKey.export({
            type: "pkcs8",
            format: "pem",
          }),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stderr = [];
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    const exitCode = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(exitCode, 0, Buffer.concat(stderr).toString("utf8"));

    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const { signature, ...unsignedManifest } = manifest;
    assert.equal(manifest.version, "1.1.0");
    assert.equal(manifest.releaseSequence, 2);
    assert.equal(manifest.channel, "stable");
    assert.equal(manifest.artifact.url.includes("1.1.0"), true);
    assert.equal(
      crypto.verify(
        null,
        Buffer.from(canonicalJson(unsignedManifest)),
        publicKey,
        Buffer.from(signature, "base64"),
      ),
      true,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("trust ceremony keeps private keys separate and root-signs the release keyring", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "keepflash-trust-"));
  try {
    const publicDirectory = path.join(directory, "public");
    const privateDirectory = path.join(directory, "private");
    const child = spawn(
      process.execPath,
      [
        trustCreatorPath,
        "--public-dir",
        publicDirectory,
        "--private-dir",
        privateDirectory,
        "--root-key-id",
        "root-test",
        "--release-key-id",
        "release-test",
        "--not-before",
        "2026-08-09T00:00:00.000Z",
        "--expires-at",
        "2026-11-07T00:00:00.000Z",
      ],
      { cwd: skillRoot, stdio: ["ignore", "pipe", "pipe"] },
    );
    const stderr = [];
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    const exitCode = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(exitCode, 0, Buffer.concat(stderr).toString("utf8"));

    const roots = JSON.parse(
      await readFile(
        path.join(publicDirectory, "root-public-keys.json"),
        "utf8",
      ),
    );
    const keyring = JSON.parse(
      await readFile(
        path.join(publicDirectory, "release-keyring.json"),
        "utf8",
      ),
    );
    const { signature, ...unsignedKeyring } = keyring;
    assert.equal(keyring.keys[0].keyId, "release-test");
    assert.equal(
      crypto.verify(
        null,
        Buffer.from(canonicalJson(unsignedKeyring)),
        roots.keys[0].publicKey,
        Buffer.from(signature, "base64"),
      ),
      true,
    );
    const rootPrivatePath = path.join(
      privateDirectory,
      "root-test.private.pem",
    );
    const releasePrivatePath = path.join(
      privateDirectory,
      "release-test.private.pem",
    );
    assert.equal((await stat(rootPrivatePath)).mode & 0o777, 0o600);
    assert.equal((await stat(releasePrivatePath)).mode & 0o777, 0o600);
    assert.equal(
      (await readFile(rootPrivatePath, "utf8")).includes("PRIVATE KEY"),
      true,
    );
    assert.equal(
      (
        await readFile(publicDirectory + "/release-keyring.json", "utf8")
      ).includes("PRIVATE KEY"),
      false,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("trust ceremony rejects release keys that exceed ninety days", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "keepflash-trust-"));
  try {
    const child = spawn(
      process.execPath,
      [
        trustCreatorPath,
        "--public-dir",
        path.join(directory, "public"),
        "--private-dir",
        path.join(directory, "private"),
        "--root-key-id",
        "root-test",
        "--release-key-id",
        "release-test",
        "--not-before",
        "2026-08-09T00:00:00.000Z",
        "--expires-at",
        "2026-11-08T00:00:00.000Z",
      ],
      { cwd: skillRoot, stdio: ["ignore", "pipe", "pipe"] },
    );
    const stderr = [];
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    const exitCode = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(exitCode, 1);
    assert.match(Buffer.concat(stderr).toString("utf8"), /90 days/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("release workflow serializes channels and rejects non-monotonic releases", async () => {
  const workflow = await readFile(releaseWorkflowPath, "utf8");
  assert.match(workflow, /group: keepflash-skill-/);
  assert.match(workflow, /Verify release sequence is monotonic/);
  assert.match(workflow, /CURRENT_SEQUENCE/);
  assert.match(workflow, /Refuse to overwrite immutable release/);
  assert.match(workflow, /Unexpected HTTP status/);
});

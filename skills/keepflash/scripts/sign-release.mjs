#!/usr/bin/env node

import crypto from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);

function flagValue(argv, name) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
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

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export async function signRelease(options) {
  const bundleBytes = await readFile(path.resolve(options.bundlePath));
  const bundle = JSON.parse(bundleBytes.toString("utf8"));
  if (
    bundle?.schemaVersion !== 1 ||
    bundle?.skillId !== "keepflash" ||
    !/^\d+\.\d+\.\d+$/.test(bundle?.version || "") ||
    !Number.isSafeInteger(bundle?.releaseSequence)
  ) {
    throw new Error("invalid release bundle");
  }
  if (!/^(stable|beta)$/.test(options.channel || "")) {
    throw new Error("--channel must be stable or beta");
  }
  const artifactUrl = new URL(options.artifactUrl);
  if (artifactUrl.protocol !== "https:") {
    throw new Error("--artifact-url must use HTTPS");
  }
  const releasedAt = new Date(options.releasedAt);
  const expiresAt = new Date(options.expiresAt);
  if (
    !Number.isFinite(releasedAt.getTime()) ||
    !Number.isFinite(expiresAt.getTime()) ||
    expiresAt <= releasedAt
  ) {
    throw new Error("release timestamps are invalid");
  }
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(options.keyId || "")) {
    throw new Error("--key-id is invalid");
  }
  const privateKey = process.env.KEEPFLASH_SKILL_RELEASE_PRIVATE_KEY;
  if (!privateKey)
    throw new Error("KEEPFLASH_SKILL_RELEASE_PRIVATE_KEY is required");

  const unsignedManifest = {
    schemaVersion: 1,
    skillId: "keepflash",
    channel: options.channel,
    version: bundle.version,
    releaseSequence: bundle.releaseSequence,
    releasedAt: releasedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    artifact: {
      url: artifactUrl.toString(),
      sha256: sha256(bundleBytes),
      size: bundleBytes.length,
    },
    compatibility: {
      minBootstrapVersion: options.minBootstrapVersion || "1.0.0",
      minNodeVersion: options.minNodeVersion || "20.0.0",
      minSkillVersion: options.minSkillVersion || "1.0.0",
    },
    signingKeyId: options.keyId,
  };
  const manifest = {
    ...unsignedManifest,
    signature: crypto
      .sign(null, Buffer.from(canonicalJson(unsignedManifest)), privateKey)
      .toString("base64"),
  };
  const outputPath = path.resolve(options.outputPath);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
  return manifest;
}

async function main(argv = process.argv.slice(2)) {
  await signRelease({
    bundlePath: flagValue(argv, "bundle"),
    artifactUrl: flagValue(argv, "artifact-url"),
    channel: flagValue(argv, "channel"),
    keyId: flagValue(argv, "key-id"),
    releasedAt: flagValue(argv, "released-at") || new Date().toISOString(),
    expiresAt:
      flagValue(argv, "expires-at") ||
      new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    minBootstrapVersion: flagValue(argv, "min-bootstrap-version"),
    minNodeVersion: flagValue(argv, "min-node-version"),
    minSkillVersion: flagValue(argv, "min-skill-version"),
    outputPath: flagValue(argv, "output"),
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  main().catch((error) => {
    process.stderr.write(`${error?.message || "release signing failed"}\n`);
    process.exitCode = 1;
  });
}

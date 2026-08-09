#!/usr/bin/env node

import crypto from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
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

function validateKeyId(value, flag) {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(value || "")) {
    throw new Error(`${flag} is invalid`);
  }
  return value;
}

function publicPem(key) {
  return key.export({ type: "spki", format: "pem" });
}

function privatePem(key) {
  return key.export({ type: "pkcs8", format: "pem" });
}

export async function createReleaseTrust(options) {
  if (!options.publicDirectory || !options.privateDirectory) {
    throw new Error("--public-dir and --private-dir are required");
  }
  const publicDirectory = path.resolve(options.publicDirectory);
  const privateDirectory = path.resolve(options.privateDirectory);
  const privateRelativeToPublic = path.relative(
    publicDirectory,
    privateDirectory,
  );
  const publicRelativeToPrivate = path.relative(
    privateDirectory,
    publicDirectory,
  );
  if (
    publicDirectory === privateDirectory ||
    (!privateRelativeToPublic.startsWith("..") &&
      !path.isAbsolute(privateRelativeToPublic)) ||
    (!publicRelativeToPrivate.startsWith("..") &&
      !path.isAbsolute(publicRelativeToPrivate))
  ) {
    throw new Error("public and private key directories must not overlap");
  }
  const rootKeyId = validateKeyId(options.rootKeyId, "--root-key-id");
  const releaseKeyId = validateKeyId(options.releaseKeyId, "--release-key-id");
  const notBefore = new Date(options.notBefore);
  const expiresAt = new Date(options.expiresAt);
  const lifetime = expiresAt.getTime() - notBefore.getTime();
  if (
    !Number.isFinite(notBefore.getTime()) ||
    !Number.isFinite(expiresAt.getTime()) ||
    lifetime <= 0 ||
    lifetime > 90 * 24 * 60 * 60 * 1000
  ) {
    throw new Error("release key lifetime must be between 1 and 90 days");
  }
  const root = crypto.generateKeyPairSync("ed25519");
  const release = crypto.generateKeyPairSync("ed25519");
  const unsignedKeyring = {
    schemaVersion: 1,
    rootKeyId,
    issuedAt: notBefore.toISOString(),
    keys: [
      {
        keyId: releaseKeyId,
        publicKey: publicPem(release.publicKey),
        notBefore: notBefore.toISOString(),
        expiresAt: expiresAt.toISOString(),
      },
    ],
  };
  const keyring = {
    ...unsignedKeyring,
    signature: crypto
      .sign(null, Buffer.from(canonicalJson(unsignedKeyring)), root.privateKey)
      .toString("base64"),
  };
  const roots = {
    schemaVersion: 1,
    keys: [{ keyId: rootKeyId, publicKey: publicPem(root.publicKey) }],
  };

  await mkdir(publicDirectory, { recursive: true, mode: 0o700 });
  await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
  await Promise.all([
    writeFile(
      path.join(publicDirectory, "root-public-keys.json"),
      `${JSON.stringify(roots, null, 2)}\n`,
      { mode: 0o600, flag: "wx" },
    ),
    writeFile(
      path.join(publicDirectory, "release-keyring.json"),
      `${JSON.stringify(keyring, null, 2)}\n`,
      { mode: 0o600, flag: "wx" },
    ),
    writeFile(
      path.join(privateDirectory, `${rootKeyId}.private.pem`),
      privatePem(root.privateKey),
      { mode: 0o600, flag: "wx" },
    ),
    writeFile(
      path.join(privateDirectory, `${releaseKeyId}.private.pem`),
      privatePem(release.privateKey),
      { mode: 0o600, flag: "wx" },
    ),
  ]);
  return { rootKeyId, releaseKeyId, publicDirectory, privateDirectory };
}

async function main(argv = process.argv.slice(2)) {
  const result = await createReleaseTrust({
    publicDirectory: flagValue(argv, "public-dir"),
    privateDirectory: flagValue(argv, "private-dir"),
    rootKeyId: flagValue(argv, "root-key-id"),
    releaseKeyId: flagValue(argv, "release-key-id"),
    notBefore: flagValue(argv, "not-before"),
    expiresAt: flagValue(argv, "expires-at"),
  });
  process.stdout.write(
    `${JSON.stringify({
      status: "created",
      rootKeyId: result.rootKeyId,
      releaseKeyId: result.releaseKeyId,
    })}\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  main().catch((error) => {
    process.stderr.write(`${error?.message || "trust creation failed"}\n`);
    process.exitCode = 1;
  });
}

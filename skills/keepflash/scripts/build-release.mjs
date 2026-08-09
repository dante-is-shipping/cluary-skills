#!/usr/bin/env node

import crypto from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const skillRoot = path.resolve(path.dirname(scriptPath), "..");
const releaseFiles = [
  { source: "runtime/SKILL.md", target: "SKILL.md", mode: 0o600 },
  {
    source: "references/tool-contract.md",
    target: "references/tool-contract.md",
    mode: 0o600,
  },
  {
    source: "references/troubleshooting.md",
    target: "references/troubleshooting.md",
    mode: 0o600,
  },
  {
    source: "scripts/keepflash.mjs",
    target: "scripts/keepflash.mjs",
    mode: 0o700,
  },
  { source: "scripts/setup.mjs", target: "scripts/setup.mjs", mode: 0o700 },
];

function flagValue(argv, name) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export async function buildRelease({ version, releaseSequence, outputPath }) {
  if (!/^\d+\.\d+\.\d+$/.test(version || "")) {
    throw new Error("--version must use MAJOR.MINOR.PATCH");
  }
  if (!Number.isSafeInteger(releaseSequence) || releaseSequence < 1) {
    throw new Error("--sequence must be a positive integer");
  }
  if (!outputPath) throw new Error("--output is required");

  const files = [];
  for (const descriptor of releaseFiles) {
    const content = await readFile(path.join(skillRoot, descriptor.source));
    files.push({
      path: descriptor.target,
      mode: descriptor.mode,
      sha256: sha256(content),
      contentBase64: content.toString("base64"),
    });
  }
  const bundle = {
    schemaVersion: 1,
    skillId: "keepflash",
    version,
    releaseSequence,
    files,
  };
  const resolvedOutputPath = path.resolve(outputPath);
  await mkdir(path.dirname(resolvedOutputPath), { recursive: true });
  await writeFile(resolvedOutputPath, `${JSON.stringify(bundle)}\n`, {
    mode: 0o600,
  });
  return bundle;
}

async function main(argv = process.argv.slice(2)) {
  await buildRelease({
    version: flagValue(argv, "version"),
    releaseSequence: Number(flagValue(argv, "sequence")),
    outputPath: flagValue(argv, "output"),
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  main().catch((error) => {
    process.stderr.write(`${error?.message || "release build failed"}\n`);
    process.exitCode = 1;
  });
}

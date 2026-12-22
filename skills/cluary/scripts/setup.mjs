#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { formatCliError, main } from "./cluary.mjs";

// Importing the setup module must never start a login.
if (
  import.meta.main ??
  (process.argv[1] &&
    realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
) {
  main(["auth", "login"]).catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}

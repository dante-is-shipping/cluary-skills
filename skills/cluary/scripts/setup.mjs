#!/usr/bin/env node

import { formatCliError, main } from "./cluary.mjs";

main(["auth", "login"]).catch((error) => {
  process.stderr.write(`${formatCliError(error)}\n`);
  process.exitCode = 1;
});

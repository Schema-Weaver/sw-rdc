#!/usr/bin/env node
import { runCli } from './cli.js';

runCli(process.argv.slice(2)).then((code) => {
  if (code !== 0) process.exitCode = code;
}).catch((error: unknown) => {
  process.stderr.write(
    `Fatal CLI error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});

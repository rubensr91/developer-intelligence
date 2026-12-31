#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { runCli } from '../lib/cli.mjs';

let version;
try{version=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;}catch{/* runCli reports bounded error */}
const out=await runCli(process.argv.slice(2),version);
if(out.stdout)process.stdout.write(out.stdout);
if(out.stderr)process.stderr.write(out.stderr);
process.exitCode=out.code;

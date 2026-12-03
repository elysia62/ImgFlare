#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { basename } from 'node:path';

const log = process.env.TEST_COMMAND_LOG;
const command = process.argv[1];
if (!log || !command) throw new Error('Missing command log or executable path');

appendFileSync(log, JSON.stringify({ command: basename(command), args: process.argv.slice(2) }) + '\n');
if (process.argv.includes('dev')) setInterval(() => {}, 1000);

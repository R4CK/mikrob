#!/usr/bin/env tsx
/**
 * Card eac1aef6 F-1 (cybersec2 44043, MikroB-DONTES 44044): a thin stdin->stdout
 * CLI wrapper around prompt-safety.ts's neutralizeAtPathMentions(), so a
 * non-Node caller (scripts/watchdog-replay.py, the replay path that bypasses
 * every wrap function) can reuse the ONE regex instead of re-implementing it.
 * Reads all of stdin, writes the neutralised text to stdout unchanged
 * otherwise. No trailing newline is added or removed.
 */
import { readFileSync } from 'node:fs'
import { neutralizeAtPathMentions } from '../src/prompt-safety.js'

const raw = readFileSync(0, 'utf-8')
process.stdout.write(neutralizeAtPathMentions(raw))

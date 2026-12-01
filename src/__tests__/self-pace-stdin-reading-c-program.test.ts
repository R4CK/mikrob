// Card 29206a91 round 3 (CYBERED NO-GO 40889 B-1, confirmed by MikroB DECISION 40891 item 3):
// the HERESTRING/-c co-match fix in executableStrings() (STDIN_READING_C_PROGRAM_RX, see
// self-pace-gate.mjs) closes a real bypass -- `bash -c 'bash -s' <<< P` and its siblings all run
// P as code, not as inert stdin data for the -c program, because the INNER program ALSO reads
// its own stdin as code -- but no test exercised the exact nested shape before this card. The
// code's own comment states the mutation this pins: "the skip in executableStrings() widened
// back to 'any -c program skips, the original shape'" (removing the
// STDIN_READING_C_PROGRAM_RX check at the `if (cMatch && !STDIN_READING_C_PROGRAM_RX.test(...))
// continue` line) turns 4 of these 5 shapes back into a silent allow.
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'

const SCHED = 'cron' + 'tab -r'
const bash = (command: string) => (gateDecision('Bash', { command }) as { deny: boolean }).deny

describe('a -c shell whose own program reads stdin as code still executes a here-string (card 29206a91 round 3, cybered 40697 B-1 corpus)', () => {
  it.each([
    ["bash -c 'bash -s' <<< P", `bash -c 'bash -s' <<< '${SCHED}'`],
    ["bash -c 'exec bash' <<< P", `bash -c 'exec bash' <<< '${SCHED}'`],
    ["bash -c 'source /dev/stdin' <<< P", `bash -c 'source /dev/stdin' <<< '${SCHED}'`],
    ["bash -c '. /dev/stdin' <<< P", `bash -c '. /dev/stdin' <<< '${SCHED}'`],
    ["sh -c 'sh -s' <<< P", `sh -c 'sh -s' <<< '${SCHED}'`],
    // the fifth corpus shape (plain bash here-string, no -c at all) is already pinned by the
    // existing self-pace-english-word-binaries.test.ts 'here-string into a -s shell' case and by
    // self-pace-quoted-shell-code.test.ts's source//dev/stdin here-string cases -- not duplicated
    // here, but run once more below as a cross-check alongside the newly-pinned nested shapes.
    ["plain bash here-string (cross-check, already pinned elsewhere)", `bash <<< '${SCHED}'`],
  ])('denies: %s', (_name, command) => {
    expect(bash(command), `"${command}" must deny`).toBe(true)
  })

  // CONTROL: a -c program that does NOT itself read stdin as code gets the here-string as plain,
  // inert data -- this is the false-deny card a9417631's own INVARIANT test caught, and the
  // reason the skip exists at all. Must stay allowed, or the fix above has over-corrected.
  it.each([
    ["bash -c 'ls' <<< P (inert data for ls)", `bash -c 'ls' <<< '${SCHED}'`],
    ["bash -c 'cat' <<< P (inert data for cat)", `bash -c 'cat' <<< '${SCHED}'`],
    ["bash -c ':' <<< P (inert data for the no-op builtin)", `bash -c ':' <<< '${SCHED}'`],
  ])('CONTROL, still allows: %s', (_name, command) => {
    expect(bash(command), `"${command}" must stay allowed`).toBe(false)
  })
})

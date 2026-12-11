#!/usr/bin/env tsx
// Dashboard browser-login user administration (break-glass + scripting).
//
//   npm run dashboard-user -- add <username> [--password-stdin]
//   npm run dashboard-user -- reset-password <username> [--password-stdin]
//   npm run dashboard-user -- list
//   npm run dashboard-user -- remove <username>
//   npm run dashboard-user -- sessions:clear [<username>]
//   npm run dashboard-user -- security:reset
//   npm run dashboard-user -- agent-key:mint <agentId> [--rotate]
//   npm run dashboard-user -- agent-key:revoke <agentId>
//   npm run dashboard-user -- device-key:mint <name> [--expires-days=<n>]
//   npm run dashboard-user -- device-key:revoke <name>
//
// device-key:mint/:revoke (card d0e35731): the owner's dashboard browser had no credential of
// its own -- only the shared bearer token every fleet agent also holds (kind:'token'), which
// isHumanCaller (game-mode.ts and siblings) deliberately refuses for write paths that control
// real infrastructure. isHumanCaller already accepts a non-'agent:'-prefixed device key as human
// (see auth-device-keys.ts, agentKeyToAgentId) -- what was missing was any way to MINT one for a
// person rather than an agent: agent-key:mint above always prefixes AGENT_KEY_PREFIX. Same
// trust root as every other command in this file (local CLI access on the host IS the
// credential), straight to the DB, no HTTP session needed to bootstrap the first one.
// agent-key:mint/:revoke (card 9655494c F1-B1, RedHat NO-GO 17005): minting or retiring a fleet
// agent's own agent:<id> identity key used to be an HTTP endpoint gated on a browser SESSION --
// but the shared dashboard token can itself produce a session (create the first user, or
// break-glass-reset an existing owner's password, then log in), so a session proved nothing about
// a human. Moved here instead: same trust root as every other command in this file ("I can run
// this CLI" IS the credential), straight to the database, no HTTP round-trip to forge a session
// against.
//
// THIS IS THE BREAK-GLASS PATH. It talks to SQLite directly -- no HTTP, no
// auth gate -- so it works even when the web login is misconfigured, throttled
// or unreachable. The operator can always run commands on the machine hosting
// the install, so "I can run this CLI" is the root credential.
//
// security:reset is the panic lever: it revokes EVERY device key and clears
// EVERY browser session in one step (future login-enforcement toggles will be
// cleared here too). Passwords and users are untouched; the bearer token keeps
// working. See docs/dashboard-auth-recovery.md.
//
// Passwords are read interactively (twice, muted)
// or from stdin with --password-stdin for automation. No new dependencies:
// node:readline for the prompt (src/hidden-prompt.ts), the app's own db + password-hash modules.

import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { initDatabase, getDb, createDashboardUser, getDashboardUser, listDashboardUsers, deleteDashboardUser, updateDashboardUserPassword, logConfigChange } from '../src/db.js'
import { hashPassword, assertPasswordPolicy, PasswordPolicyError } from '../src/web/password-hash.js'
import { revokeAllForUser } from '../src/web/auth-sessions.js'
import { securityReset } from '../src/web/security-reset.js'
import { notifySecurityEvent } from '../src/notify.js'
import { mintAgentDeviceKey, findAgentDeviceKeys, revokeAgentDeviceKeys, createDeviceKey, listDeviceKeys, revokeDeviceKey, DEVICE_NAME_RE, AGENT_KEY_PREFIX } from '../src/web/auth-device-keys.js'

// Same shape as the retired HTTP route's own validation (card 9655494c F1): a fleet agent id, as
// used in AGENT_KEY_PREFIX + agentId ('agent:<id>') and everywhere in CLAUDE.md's agent roster.
const AGENT_ID_RE = /^[a-z][a-z0-9-]{0,31}$/

// Interactive prompt that does not echo what is typed. Kept inline (not the shared
// src/hidden-prompt.ts module) next to the agent-key:mint/:revoke subcommands above that call it
// -- same file, same trust root, no extra import for a one-file concern.
function promptHidden(
  question: string,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<string> {
  return new Promise((resolve) => {
    const sink = new Writable({ write(_chunk, _enc, done) { done() } })
    const rl = createInterface({ input, output: sink, terminal: true })
    output.write(question)
    rl.question('', (answer) => {
      rl.close()
      output.write('\n')
      resolve(answer)
    })
  })
}

function usage(): never {
  process.stderr.write(
    'Usage:\n' +
    '  dashboard-user add <username> [--password-stdin]\n' +
    '  dashboard-user reset-password <username> [--password-stdin]\n' +
    '  dashboard-user list\n' +
    '  dashboard-user remove <username>\n' +
    '  dashboard-user sessions:clear [<username>]\n' +
    '  dashboard-user security:reset      # revoke ALL device keys + clear ALL browser sessions\n' +
    '  dashboard-user agent-key:mint <agentId> [--rotate]\n' +
    '  dashboard-user agent-key:revoke <agentId>\n' +
    '  dashboard-user device-key:mint <name> [--expires-days=<n>]\n' +
    '  dashboard-user device-key:revoke <name>\n',
  )
  process.exit(2)
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = ''
    process.stdin.setEncoding('utf-8')
    process.stdin.on('data', (c) => (data += c))
    process.stdin.on('end', () => resolve(data.replace(/\n$/, '')))
  })
}

async function acquirePassword(fromStdin: boolean): Promise<string> {
  if (fromStdin) {
    const pw = (await readStdin()).trim()
    assertPasswordPolicy(pw)
    return pw
  }
  const a = await promptHidden('New password: ')
  const b = await promptHidden('Repeat password: ')
  if (a !== b) {
    process.stderr.write('Passwords do not match.\n')
    process.exit(1)
  }
  assertPasswordPolicy(a)
  return a
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2)
  if (!cmd) usage()
  const fromStdin = rest.includes('--password-stdin')
  const positional = rest.filter((a) => !a.startsWith('--'))

  // DASHBOARD_USER_DB_OVERRIDE (test-only, card 0244910e N3): lets a test point this CLI at an
  // isolated DB file instead of the real store/claudeclaw.db. Unset in production -> initDatabase
  // falls back to its normal default, unchanged.
  initDatabase(process.env.DASHBOARD_USER_DB_OVERRIDE)

  switch (cmd) {
    case 'add': {
      const username = positional[0]
      if (!username) usage()
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(username)) {
        process.stderr.write('Invalid username (1-64 chars: letters, digits, . _ -).\n')
        process.exit(1)
      }
      if (getDashboardUser(username)) {
        process.stderr.write(`User "${username}" already exists.\n`)
        process.exit(1)
      }
      const pw = await acquirePassword(fromStdin)
      const hash = await hashPassword(pw)
      createDashboardUser(username, hash)
      process.stdout.write(`Created dashboard login "${username}".\n`)
      break
    }
    case 'reset-password': {
      const username = positional[0]
      if (!username) usage()
      const user = getDashboardUser(username)
      if (!user) {
        process.stderr.write(`User "${username}" not found.\n`)
        process.exit(1)
      }
      const pw = await acquirePassword(fromStdin)
      const hash = await hashPassword(pw)
      updateDashboardUserPassword(user.id, hash)
      revokeAllForUser(user.id)
      // Same audit + channel ping as the HTTP break-glass: a password reset
      // that skipped the current-password proof must always leave a trace.
      logConfigChange('security.break_glass_password_reset', null, user.username, 'cli')
      await notifySecurityEvent(`🔑 Jelszó-reset a dashboard CLI-ből (break-glass): "${user.username}". Ha nem te voltál, a gépen fut valami a nevedben.`)
      process.stdout.write(`Password reset for "${username}"; all their sessions were revoked.\n`)
      break
    }
    case 'list': {
      const users = listDashboardUsers()
      if (users.length === 0) {
        process.stdout.write('No dashboard users (token-only mode).\n')
        break
      }
      for (const u of users) {
        const created = new Date(u.created_at * 1000).toISOString()
        process.stdout.write(`${u.username}${u.disabled ? ' (disabled)' : ''}  created ${created}\n`)
      }
      break
    }
    case 'remove': {
      const username = positional[0]
      if (!username) usage()
      const user = getDashboardUser(username)
      if (!user) {
        process.stderr.write(`User "${username}" not found.\n`)
        process.exit(1)
      }
      revokeAllForUser(user.id)
      deleteDashboardUser(username)
      const remaining = listDashboardUsers().length
      process.stdout.write(`Removed "${username}".${remaining === 0 ? ' No users left -- back to token-only mode.' : ''}\n`)
      break
    }
    case 'security:reset': {
      const r = securityReset('cli')
      await notifySecurityEvent(`🚨 Biztonsági reset futott a dashboard CLI-ből: ${r.deviceKeysRevoked} eszközkulcs visszavonva, ${r.sessionsCleared} böngésző-munkamenet törölve. A hozzáférési token és a jelszavak változatlanok.`)
      process.stdout.write(
        `Security reset done: ${r.deviceKeysRevoked} device key(s) revoked, ${r.sessionsCleared} browser session(s) cleared.\n` +
        'Passwords and the dashboard token are untouched. Devices must be re-enrolled with new keys.\n',
      )
      break
    }
    case 'agent-key:mint': {
      const agentId = positional[0]
      if (!agentId) usage()
      if (!AGENT_ID_RE.test(agentId)) {
        process.stderr.write('Invalid agentId (1-32 chars: lowercase letters, digits, -, starting with a letter).\n')
        process.exit(1)
      }
      const rotate = rest.includes('--rotate')
      const existing = findAgentDeviceKeys(agentId)
      if (existing.length > 0 && !rotate) {
        process.stderr.write(`agent_id "${agentId}" already has a key -- pass --rotate to replace it.\n`)
        process.exit(1)
      }
      if (rotate) revokeAgentDeviceKeys(agentId)
      const minted = mintAgentDeviceKey(agentId)
      // The raw key exists ONLY here, once -- the caller (store/agent-key-provision.sh) writes it
      // straight to the agent's own 0600 file and never logs this output anywhere.
      process.stdout.write(`${minted.key}\n`)
      break
    }
    case 'agent-key:revoke': {
      const agentId = positional[0]
      if (!agentId) usage()
      const revoked = revokeAgentDeviceKeys(agentId)
      if (revoked === 0) {
        process.stderr.write(`No key found for agent_id "${agentId}".\n`)
        process.exit(1)
      }
      process.stdout.write(`Revoked ${revoked} key(s) for "${agentId}".\n`)
      break
    }
    case 'device-key:mint': {
      const name = positional[0]
      if (!name) usage()
      // Checked BEFORE the shape regex: "agent:peti" also fails DEVICE_NAME_RE (no colon
      // allowed), which would otherwise mask this more specific, more useful refusal reason.
      if (name.startsWith(AGENT_KEY_PREFIX)) {
        process.stderr.write(`Name must not start with "${AGENT_KEY_PREFIX}" -- that prefix is reserved for fleet agent identity keys (agent-key:mint) and reads as non-human everywhere isHumanCaller checks it.\n`)
        process.exit(1)
      }
      if (!DEVICE_NAME_RE.test(name)) {
        process.stderr.write('Invalid name (1-64 letters/digits/space/._- , unicode letters allowed).\n')
        process.exit(1)
      }
      const expiresArg = rest.find((a) => a.startsWith('--expires-days='))
      let expiresInDays: number | undefined
      if (expiresArg) {
        expiresInDays = Number(expiresArg.slice('--expires-days='.length))
        if (!Number.isFinite(expiresInDays) || expiresInDays <= 0) {
          process.stderr.write('Invalid --expires-days (must be a positive number).\n')
          process.exit(1)
        }
      }
      const minted = createDeviceKey(name, expiresInDays ? { expiresInDays } : {})
      // Raw key exists ONLY here, once -- same convention as agent-key:mint above: the caller
      // relays it to the human it was minted for and never logs this output anywhere durable.
      process.stdout.write(`${minted.key}\n`)
      break
    }
    case 'device-key:revoke': {
      const name = positional[0]
      if (!name) usage()
      // CYBERSEC NO-GO 44419 F-1: mirror the mint-side check -- an agent: name is a fleet
      // identity key (agent-key:revoke owns it, and the agent-key-secret-guard hook does not
      // recognise this shape), not a human device key this command should ever touch.
      if (name.startsWith(AGENT_KEY_PREFIX)) {
        process.stderr.write(`Name must not start with "${AGENT_KEY_PREFIX}" -- that is a fleet agent identity key, revoke it with agent-key:revoke instead.\n`)
        process.exit(1)
      }
      const matches = listDeviceKeys().filter((k) => k.name === name)
      if (matches.length === 0) {
        process.stderr.write(`No device key found named "${name}".\n`)
        process.exit(1)
      }
      // F-1: a Bridge-paired key (install_id set) has an SSH authorized_keys line this CLI has
      // no way to remove -- only DELETE /api/auth/device-keys/<id> (routes/auth.ts) does both
      // halves. Deleting just the DB row here would print "Revoked" while SSH access survives.
      const bridgePaired = matches.filter((k) => k.installId)
      if (bridgePaired.length > 0) {
        process.stderr.write(`"${name}" is a Bridge-paired key (has an install id) -- this CLI only deletes the dashboard row and would leave its SSH authorized_keys line behind. Revoke it via DELETE /api/auth/device-keys/<id> instead, which removes both halves.\n`)
        process.exit(1)
      }
      let count = 0
      for (const k of matches) if (revokeDeviceKey(k.id)) count++
      process.stdout.write(`Revoked ${count} key(s) named "${name}".\n`)
      break
    }
    case 'sessions:clear': {
      const username = positional[0]
      if (username) {
        const user = getDashboardUser(username)
        if (!user) {
          process.stderr.write(`User "${username}" not found.\n`)
          process.exit(1)
        }
        revokeAllForUser(user.id)
        process.stdout.write(`Cleared all sessions for "${username}".\n`)
      } else {
        getDb().exec('DELETE FROM auth_sessions')
        process.stdout.write('Cleared ALL dashboard login sessions.\n')
      }
      break
    }
    default:
      usage()
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    if (err instanceof PasswordPolicyError) {
      process.stderr.write(`${err.message}\n`)
    } else {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`)
    }
    process.exit(1)
  })

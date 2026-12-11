import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { STORE_DIR, WEB_PORT } from '../config.js'
import { AGENTS_BASE_DIR } from './agent-config.js'
import { channelStateDir, type ChannelProviderType } from '../channel-provider.js'

const KNOWN_PROVIDERS = new Set<string>(['telegram', 'slack', 'discord', 'googlechat', 'teams'])

// Resolve the directory where an agent's channel plugin stores its bot .env.
// Search order:
//   1. <AGENTS_BASE_DIR>/<agentId>/.claude/channels/<provider>   (sub-agent own channel)
//   2. ~/.claude/channels/<provider>-<agentId>                   (alternative naming)
//   3. channelStateDir(provider)                                 (main agent -- env override,
//      then legacy shared path while unmigrated, then install-scoped; #915)
export function resolveAgentChannelStateDir(agentId: string, provider: string): string {
  const mainDir = KNOWN_PROVIDERS.has(provider)
    ? channelStateDir(provider as ChannelProviderType)
    : join(homedir(), '.claude', 'channels', provider)
  const candidates = [
    join(AGENTS_BASE_DIR, agentId, '.claude', 'channels', provider),
    join(homedir(), '.claude', 'channels', `${provider}-${agentId}`),
    mainDir,
  ]
  return candidates.find((d) => existsSync(join(d, '.env'))) ?? candidates[candidates.length - 1]
}

// Which inbound attachment kinds are actually audio.
//
// The channel tag carries attachment_kind, and the Telegram plugin uses it for
// EVERY attachment type -- "document", "photo" and so on, not just audio. The
// directive endpoint used to decide "was this a voice message?" from the mere
// PRESENCE of an attachment_file_id, so sending a PDF to an agent in `auto`
// voice mode made it answer a document with a synthesized voice message (and
// pushed the PDF through speech-to-text). Observed 2026-07-29 with an 826 kB
// PDF attachment.
const AUDIO_KINDS = new Set(['voice', 'audio', 'video_note'])

// True only when the inbound attachment is known to be audio. An absent or
// unrecognised kind counts as NOT audio: the conservative direction is to stay
// in text, because a wrong "speak" is a wrong-format answer to the owner, while
// a wrong "stay quiet" only loses the audio nicety.
export function inboundIsAudio(kind: string | null | undefined, fileId: string | null | undefined): boolean {
  if (!fileId) return false
  return AUDIO_KINDS.has(String(kind ?? '').trim().toLowerCase())
}

// Build a ready-to-run TTS directive block injected after the STT transcript.
// Returns null if the dashboard token file is missing, unreadable or empty.
//
// VOICETOKENLEAK1101: the directive is prompt text, so it lands in the agent's
// pane and in its transcript. It must carry only a REFERENCE to the token file,
// read by the shell when the command runs, never the token value itself.
export function buildTtsDirective(opts: {
  chatId: string
  stateDir: string
  voiceModel: string
}): string | null {
  try {
    const tokenPath = join(STORE_DIR, '.dashboard-token')
    // Existence only -- the VALUE is never read here any more. It used to be interpolated straight
    // into the command below, which put a root-equivalent credential into the agent's prompt, its
    // transcript, and /proc/<pid>/cmdline of the curl it then ran (card 2834e7f3, Cybered NO-GO).
    // The snippet now reads the file itself, at the moment it runs.
    if (!existsSync(tokenPath)) return null
    // The content is read ONLY to check it is non-empty, never embedded below (see the comment
    // above -- the directive still has the shell read it fresh at run time).
    if (!readFileSync(tokenPath, 'utf-8').trim()) return null
    const { chatId, stateDir, voiceModel } = opts
    // Escape stateDir for embedding in a jq string argument
    const escapedStateDir = stateDir.replace(/'/g, "'\\''")
    // Escape tokenPath for embedding in a single-quoted shell word -- a bare `${tokenPath}`
    // inside the command substitution below is a second, unquoted shell command of its own
    // (`cat ${tokenPath}`), so a space or apostrophe in STORE_DIR would split the path or break
    // the quoting outright, not just mis-render it.
    const escapedTokenPath = tokenPath.replace(/'/g, "'\\''")
    // The header goes through a 0600 temp FILE rather than stdin: `-d @-` already owns stdin here
    // (jq pipes the body in), so `-H @-` / `-K -` are not available at this call site.
    return (
      `\n\n[Hang válasz direktíva]: A fenti hangüzenetre HANGBAN válaszolj. ` +
      `Amikor megvan a válaszod szövege, futtasd le ezt a parancsot (a szöveget JSON-escape-elve add meg a --arg-ban):\n` +
      `\`\`\`bash\n` +
      `hdr="$(mktemp)"; chmod 600 "$hdr"; trap 'rm -f "$hdr"' EXIT\n` +
      `printf 'Authorization: Bearer %s\\n' "$(cat '${escapedTokenPath}')" > "$hdr"\n` +
      `jq -n --arg t "A_VÁLASZOD_SZÖVEGE" '{"text":$t,"chat_id":"${chatId}","state_dir":"${escapedStateDir}","voice_model":"${voiceModel}"}' | ` +
      `curl -s -X POST http://localhost:${WEB_PORT}/api/voice/tts -H "Content-Type: application/json" -H @"$hdr" -d @-\n` +
      `\`\`\`\n` +
      `Szöveges választ NE küldj -- CSAK a fenti curl-t futtasd le a hangküldéshez.`
    )
  } catch {
    return null
  }
}

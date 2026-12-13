// Card 1a1bb34f: partial port of upstream's verify.ts (912 lines, MIOAGENTINSTALL1114). This
// first landing is read-side only (credential connect/disconnect + catalog browse) -- the actual
// package-signature verification (verifyDelivery, meetsMinMarveenVersion, parseVersion) is NOT
// ported here. It belongs to the install/apply path, deferred to follow-up card a7af3fe5.
//
// Only the constants and the Jwk type that remote.ts and keys.ts need are ported, verbatim from
// upstream (src/web/agent-package/verify.ts).

/** Public key shape the catalog/credential responses reference by kid (Sz-4.6). */
export interface Jwk {
  readonly kty: 'OKP'
  readonly crv: 'Ed25519'
  readonly x: string
  readonly kid: string
}

export const SLUG_RE = /^(?=.{2,40}$)[a-z0-9]+(-[a-z0-9]+)*$/
/** Sz-3.1 version and min_marveen_version. */
export const VERSION_RE = /^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$/

export const MAX_DELIVERY_BYTES = 3 * 1024 * 1024

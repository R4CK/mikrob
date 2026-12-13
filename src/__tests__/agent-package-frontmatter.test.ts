// agent-package/frontmatter.ts (card a7af3fe5, subtask 2b): frontmatter scan of a package text file,
// ported from upstream (upstream/develop @ 00113df82, src/web/agent-package/frontmatter.ts). Self-contained
// allowlist grammar (no local deps): only `name:`/`description:` keys, no duplicate keys, no tab-started
// lines, no stray `---`/`...` markers inside the block, quoted values must close on their own line, block
// headers (`|`/`>`) must open on a properly indented next line.
import { describe, it, expect } from 'vitest'
import { frontmatterFindings } from '../web/agent-package/frontmatter.js'

describe('frontmatterFindings', () => {
  it('is empty for text with no frontmatter fence', () => {
    expect(frontmatterFindings('just some text\nno fence here\n')).toEqual([])
  })

  it('is empty for a clean, allowed frontmatter block', () => {
    const text = '---\nname: my-package\ndescription: does a thing\n---\nbody text\n'
    expect(frontmatterFindings(text)).toEqual([])
  })

  it('refuses an unterminated frontmatter block', () => {
    const text = '---\nname: my-package\n'
    expect(frontmatterFindings(text)).toEqual([{ rule: 'frontmatter-unterminated', line: 1 }])
  })

  it('refuses a key outside the allowlist', () => {
    const text = '---\nname: ok\nauthor: someone\n---\n'
    expect(frontmatterFindings(text)).toEqual([{ rule: 'frontmatter-key', line: 3 }])
  })

  it('refuses a duplicate key', () => {
    const text = '---\nname: a\nname: b\n---\n'
    expect(frontmatterFindings(text)).toContainEqual({ rule: 'frontmatter-duplicate-key', line: 3 })
  })

  it('refuses a tab-started line inside the block', () => {
    const text = '---\nname: ok\n\tdescription: bad\n---\n'
    expect(frontmatterFindings(text)).toContainEqual({ rule: 'frontmatter-tab', line: 3 })
  })

  it('refuses a stray --- marker inside the block', () => {
    const text = '---\nname: ok\nfoo: ---\n---\n'
    expect(frontmatterFindings(text)).toContainEqual({ rule: 'frontmatter-marker', line: 3 })
  })

  it('refuses an unindented continuation line (no open block)', () => {
    const text = '---\nname: ok\n  stray indent\n---\n'
    expect(frontmatterFindings(text)).toContainEqual({ rule: 'frontmatter-indent', line: 3 })
  })

  it('accepts a closed double-quoted value', () => {
    const text = '---\nname: "quoted value"\n---\n'
    expect(frontmatterFindings(text)).toEqual([])
  })

  it('refuses an unclosed quoted value', () => {
    const text = '---\nname: "unclosed\n---\n'
    expect(frontmatterFindings(text)).toContainEqual({ rule: 'frontmatter-quoted-value', line: 2 })
  })

  it('accepts a block-literal value with a properly indented first line', () => {
    const text = '---\ndescription: |\n  line one\n  line two\n---\n'
    expect(frontmatterFindings(text)).toEqual([])
  })

  it('refuses a plain value that is a YAML non-string word (e.g. "true")', () => {
    const text = '---\nname: true\n---\n'
    expect(frontmatterFindings(text)).toContainEqual({ rule: 'frontmatter-value', line: 2 })
  })

  it('refuses leading whitespace before the opening fence', () => {
    const text = '  \n---\nname: ok\n---\n'
    expect(frontmatterFindings(text)).toEqual([{ rule: 'frontmatter-fence', line: 2 }])
  })
})

import { strFromU8, unzipSync } from 'fflate'

/**
 * The OOXML container helpers, shared by the two readers that open one: the
 * pptx text path and format sniff in `extractDocumentText`, and the xlsx
 * grid in `readXlsx`.
 * This module holds the repo's only `unzipSync` calls — a second xlsx or
 * pptx parser would have to come through here, which is where it would be
 * noticed.
 */

export type Zip = Record<string, Uint8Array>
export type ZipEntry = { path: string; n: number; xml: string }

export function unzip(bytes: Uint8Array): Zip {
  return unzipSync(bytes)
}

/**
 * Most central-directory entries a sniff walks. A real deck or workbook has
 * a few thousand members at most, and the directory's declared count is
 * attacker-controlled: without a cap, a hundred bytes claiming a hundred
 * million entries hold the worker for close to a minute.
 */
const MAX_SNIFF_ENTRIES = 10_000

/** Thrown from inside the filter to stop the directory walk early. */
class StopWalk {
  constructor(readonly found: string | null) {}
}

/**
 * The first member of `wanted` a zip's central directory lists, or null when
 * none appears within `MAX_SNIFF_ENTRIES` entries or the bytes are not a
 * readable zip. Inflates nothing, so it costs only the directory; never throws.
 */
export function findZipMember(
  bytes: Uint8Array,
  wanted: ReadonlySet<string>,
): string | null {
  let seen = 0
  try {
    unzipSync(bytes, {
      filter: (file) => {
        if (wanted.has(file.name)) throw new StopWalk(file.name)
        if (++seen >= MAX_SNIFF_ENTRIES) throw new StopWalk(null)
        return false
      },
    })
  } catch (stop) {
    return stop instanceof StopWalk ? stop.found : null
  }
  return null
}

/** Decoded zip member, or undefined when the archive doesn't carry it. */
export function entry(zip: Zip, path: string): string | undefined {
  const bytes = Object.hasOwn(zip, path) ? zip[path] : undefined
  return bytes ? strFromU8(bytes) : undefined
}

/**
 * Zip entries matching a numbered-file pattern, in numeric order — slide10
 * sorts after slide9, which a lexical sort gets wrong.
 */
export function numbered(zip: Zip, pattern: RegExp): Array<ZipEntry> {
  return Object.entries(zip)
    .map(([path, bytes]) => {
      const m = path.match(pattern)
      return m ? { path, n: Number(m[1]), xml: strFromU8(bytes) } : null
    })
    .filter((x): x is ZipEntry => x !== null)
    .sort((a, b) => a.n - b.n)
}

/**
 * Text of every <tag>…</tag> run, entity-decoded, whitespace-only runs kept —
 * a cell's text is verbatim, so a lone-space run between two rich-text runs
 * is part of the value.
 */
export function allRuns(xml: string, tag: string): Array<string> {
  const pattern = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g')
  return [...xml.matchAll(pattern)].map((m) => decodeXml(m[1]))
}

/** Text of every <tag>…</tag> run, entity-decoded, whitespace-only runs dropped. */
export function ooxmlRuns(xml: string, tag: string): Array<string> {
  return allRuns(xml, tag).filter((t) => t.trim() !== '')
}

const ENTITIES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
])

export function decodeXml(value: string): string {
  return value.replace(/&(#x?[0-9a-fA-F]+|[a-z]+);/g, (whole, code: string) => {
    if (code.startsWith('#x') || code.startsWith('#X')) {
      return String.fromCodePoint(parseInt(code.slice(2), 16))
    }
    if (code.startsWith('#')) {
      return String.fromCodePoint(Number(code.slice(1)))
    }
    return ENTITIES.get(code) ?? whole
  })
}

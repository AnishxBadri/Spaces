import { strToU8, unzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import {
  canonicalMime,
  detectFormat,
  extractDocumentText,
  sniffFormat,
} from './extract'
import type { Format } from './extract'

/**
 * OOXML fixtures are built here rather than committed as binaries: the
 * parsers are regex-over-XML, so the XML shape *is* the thing under test,
 * and a checked-in .pptx hides it.
 */
function ooxml(files: Record<string, string>): Uint8Array {
  return zipSync(
    Object.fromEntries(
      Object.entries(files).map(([path, xml]) => [path, strToU8(xml)]),
    ),
  )
}

function slide(...runs: Array<string>): string {
  return `<?xml version="1.0"?><p:sld xmlns:a="x"><p:cSld><p:spTree>${runs
    .map((r) => `<a:p><a:r><a:t>${r}</a:t></a:r></a:p>`)
    .join('')}</p:spTree></p:cSld></p:sld>`
}

/**
 * A minimal, valid PDF: one page per entry, each drawing its lines in
 * Helvetica — or nothing at all for `null`, which is a page with no text
 * layer (what a scanned page looks like to a text extractor). Built by hand
 * for the same reason as the OOXML fixtures, and the xref offsets are real
 * so pdf.js reads it without falling back to reconstruction. The type is
 * 1pt because pdf.js drops glyphs that fall off the page: at 1pt a line
 * holds ~900 characters and a page ~500 lines, enough to fill the column.
 */
function pdf(pages: Array<Array<string> | null>): Uint8Array {
  const escape = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`)
  const objects: Array<string> = []
  const pageIds = pages.map((_, i) => 4 + i * 2)
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  pages.forEach((lines, i) => {
    const pageId = pageIds[i]
    const stream = lines
      ? `BT /F1 1 Tf 1.2 TL 36 756 Td ${lines.map((l) => `(${escape(l)}) Tj T*`).join(' ')} ET`
      : '0 0 1 rg 72 72 200 200 re f'
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId + 1} 0 R >>`
    objects[pageId + 1] =
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
  })

  let body = '%PDF-1.4\n'
  const offsets: Array<number> = []
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = body.length
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`
  }
  const xref = body.length
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`
  for (let id = 1; id < objects.length; id++) {
    body += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`
  }
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return strToU8(body)
}

/** A zip with one member's central-directory compression method rewritten. */
function withCompression(
  zip: Uint8Array,
  member: string,
  method: number,
): Uint8Array {
  const out = Uint8Array.from(zip)
  const view = new DataView(out.buffer)
  const name = strToU8(member)
  for (let at = 0; at + 46 <= out.length; at++) {
    if (view.getUint32(at, true) !== 0x02014b50) continue
    const length = view.getUint16(at + 28, true)
    const found = out.subarray(at + 46, at + 46 + length)
    if (found.every((b, i) => b === name[i]) && length === name.length) {
      view.setUint16(at + 10, method, true)
      return out
    }
  }
  throw new Error(`no central entry for ${member}`)
}

/**
 * A local-header magic, then a zip64 end-of-central-directory record, its
 * locator and a classic end record: about a hundred bytes that declare
 * `count` entries and hold none.
 */
function zip64ClaimingEntries(count: number): Uint8Array {
  const out = new Uint8Array(102)
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x04034b50, true)
  view.setUint32(4, 0x06064b50, true)
  view.setUint32(4 + 32, count, true)
  view.setUint32(4 + 48, 0, true)
  view.setUint32(60, 0x07064b50, true)
  view.setUint32(68, 4, true)
  view.setUint32(80, 0x06054b50, true)
  view.setUint16(88, 0xffff, true)
  view.setUint32(96, 0xffffffff, true)
  return out
}

describe('detectFormat', () => {
  it('prefers the extension — browsers mislabel real decks', () => {
    expect(detectFormat('deck.pptx', 'application/octet-stream')).toBe('pptx')
  })
  it('falls back to mime when the name has no extension', () => {
    expect(detectFormat('attachment', 'application/pdf')).toBe('pdf')
  })
  it('treats any text/* as text', () => {
    expect(detectFormat('notes', 'text/x-rst')).toBe('text')
  })
  it('returns null when neither says anything useful', () => {
    expect(detectFormat('scan', 'image/png')).toBeNull()
    expect(detectFormat(null, null)).toBeNull()
  })
})

const FORMATS = [
  'pdf',
  'docx',
  'pptx',
  'xlsx',
  'text',
] as const satisfies ReadonlyArray<Format>
// Fails to compile when a Format is added and not listed above.
const everyFormatListed: [Exclude<Format, (typeof FORMATS)[number]>] extends [
  never,
]
  ? true
  : false = true

describe('canonicalMime', () => {
  it('reads back as its own format under any name with no extension', () => {
    expect(everyFormatListed).toBe(true)
    for (const format of FORMATS) {
      for (const name of [null, 'Orrin investor deck', 'MD', 'download.bin']) {
        expect(detectFormat(name, canonicalMime(format))).toBe(format)
      }
    }
  })
  it('names the real registered types', () => {
    expect(canonicalMime('pdf')).toBe('application/pdf')
    expect(canonicalMime('pptx')).toBe(
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    )
    expect(canonicalMime('text')).toBe('text/plain')
  })
})

describe('extractDocumentText — routing', () => {
  it('reports unsupported (not failed) for a format with no extractor', async () => {
    const out = await extractDocumentText({
      bytes: strToU8('binary'),
      filename: 'scan.png',
      mime: 'image/png',
    })
    expect(out.status).toBe('unsupported')
  })

  it('reports unsupported for a supported format that holds no text', async () => {
    const out = await extractDocumentText({
      bytes: strToU8('   \n\n  '),
      filename: 'empty.txt',
    })
    expect(out).toMatchObject({ status: 'unsupported' })
  })

  it('reports failed when the bytes are broken, not unsupported', async () => {
    const out = await extractDocumentText({
      bytes: strToU8('not a zip'),
      filename: 'deck.pptx',
    })
    expect(out.status).toBe('failed')
  })
})

describe('pptx', () => {
  it('reads slides in numeric order, not lexical', async () => {
    const bytes = ooxml({
      'ppt/slides/slide1.xml': slide('First'),
      'ppt/slides/slide2.xml': slide('Second'),
      'ppt/slides/slide10.xml': slide('Tenth'),
    })
    const out = await extractDocumentText({ bytes, filename: 'deck.pptx' })
    expect(out.status).toBe('done')
    const text = out.status === 'done' ? out.text : ''
    expect(text.indexOf('Second')).toBeLessThan(text.indexOf('Tenth'))
    expect(text).toContain('[Slide 10]')
  })

  it('captures speaker notes — the numbers often live there', async () => {
    const bytes = ooxml({
      'ppt/slides/slide1.xml': slide('Traction'),
      'ppt/notesSlides/notesSlide1.xml': slide('ARR is $1.2M as of March'),
    })
    const out = await extractDocumentText({ bytes, filename: 'deck.pptx' })
    expect(out.status === 'done' && out.text).toContain('ARR is $1.2M')
  })

  it('decodes XML entities in slide text', async () => {
    const bytes = ooxml({
      'ppt/slides/slide1.xml': slide('R&amp;D &lt;40% of spend&gt;'),
    })
    const out = await extractDocumentText({ bytes, filename: 'deck.pptx' })
    expect(out.status === 'done' && out.text).toContain('R&D <40% of spend>')
  })
})

describe('pdf', () => {
  it('marks each page in the shape pptx marks each slide', async () => {
    const bytes = pdf([
      ['Vayu Orbital', 'Seed round'],
      ['Traction', 'ARR is $1.2M'],
      ['Team'],
    ])
    const out = await extractDocumentText({ bytes, filename: 'deck.pdf' })
    expect(out).toMatchObject({ status: 'done', format: 'pdf' })
    const text = out.status === 'done' ? out.text : ''
    expect(text).toMatch(
      /^\[Page 1\]\nVayu Orbital\nSeed round\n\n\[Page 2\]\nTraction\nARR is \$1\.2M\n\n\[Page 3\]\nTeam$/,
    )
  })

  it('still marks a one-page PDF', async () => {
    const out = await extractDocumentText({
      bytes: pdf([['Term sheet']]),
      filename: 'terms.pdf',
    })
    expect(out.status === 'done' && out.text).toBe('[Page 1]\nTerm sheet')
  })

  it('keeps real page numbers across a page with no text layer', async () => {
    const out = await extractDocumentText({
      bytes: pdf([['Cover'], null, ['Market']]),
      filename: 'deck.pdf',
    })
    const text = out.status === 'done' ? out.text : ''
    expect(text).toContain('[Page 3]\nMarket')
    expect(text).not.toContain('[Page 2]')
  })

  it('reports a PDF with no text layer as unsupported, not a column of markers', async () => {
    const out = await extractDocumentText({
      bytes: pdf([null, null, null]),
      filename: 'scan.pdf',
    })
    expect(out).toMatchObject({ status: 'unsupported', format: 'pdf' })
  })

  it('does not let whitespace normalization fold the markers', async () => {
    const out = await extractDocumentText({
      bytes: pdf([['Moat:    patents', '', '', ''], ['   Ask   ']]),
      filename: 'deck.pdf',
    })
    expect(out.status === 'done' && out.text).toBe(
      '[Page 1]\nMoat: patents\n\n[Page 2]\nAsk',
    )
  })

  it('truncates after the markers are in, so a long deck cannot blow the column', async () => {
    // ~450k characters a page: four and a bit pages fill 2,000,000.
    const page = Array.from({ length: 500 }, () => 'x'.repeat(900))
    const out = await extractDocumentText({
      bytes: pdf(Array.from({ length: 6 }, () => page)),
      filename: 'long.pdf',
    })
    const text = out.status === 'done' ? out.text : ''
    expect(text).toHaveLength(2_000_000)
    expect(text.startsWith('[Page 1]\n')).toBe(true)
    expect(text).toContain('\n\n[Page 5]\n')
    expect(text).not.toContain('[Page 6]')
  })
})

describe('xlsx', () => {
  const workbook = ooxml({
    'xl/workbook.xml':
      '<workbook><sheets><sheet name="Cap Table (post)" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml':
      '<sst><si><t>Series </t><t>A</t></si><si><t>Founders</t></si></sst>',
    'xl/worksheets/sheet1.xml':
      '<worksheet><sheetData>' +
      '<row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
      '<row><c r="A2"><v>4200000</v></c><c r="B2" t="inlineStr"><is><t>62.5%</t></is></c></row>' +
      '<row><c r="A3"/></row>' +
      '</sheetData></worksheet>',
  })

  it('uses the real sheet name — the most searchable string in the file', async () => {
    const out = await extractDocumentText({
      bytes: workbook,
      filename: 'captable.xlsx',
    })
    expect(out.status === 'done' && out.text).toContain('[Cap Table (post)]')
  })

  it('concatenates rich-text runs inside one shared string', async () => {
    const out = await extractDocumentText({
      bytes: workbook,
      filename: 'captable.xlsx',
    })
    expect(out.status === 'done' && out.text).toContain('Series A')
  })

  it('keeps raw numbers and inline strings, drops fully empty rows', async () => {
    const out = await extractDocumentText({
      bytes: workbook,
      filename: 'captable.xlsx',
    })
    const text = out.status === 'done' ? out.text : ''
    expect(text).toContain('4200000\t62.5%')
    expect(text.trim().split('\n')).toHaveLength(3) // title + 2 rows
  })
})

describe('plain text', () => {
  it('passes through and collapses runaway whitespace', async () => {
    const out = await extractDocumentText({
      bytes: strToU8('Thesis:   launch   cost\n\n\n\n\nbelow $1000/kg\n'),
      filename: 'thesis.md',
    })
    expect(out.status === 'done' && out.text).toBe(
      'Thesis: launch cost\n\nbelow $1000/kg',
    )
  })

  it('drops a NUL in a declared text file, keeping the words either side', async () => {
    const out = await extractDocumentText({
      bytes: strToU8('Orbitra burn\u0000 is 40k, N\u0000et 12'),
      filename: 'orbitra notes.txt',
    })
    expect(out).toEqual({
      status: 'done',
      format: 'text',
      text: 'Orbitra burn is 40k, Net 12',
      sniffed: false,
    })
  })

  it('calls a declared file of only NULs and whitespace unsupported', async () => {
    const out = await extractDocumentText({
      bytes: Uint8Array.from([0x00, 0x20, 0x00, 0x0a, 0x00, 0x09, 0x00]),
      filename: 'blank export.csv',
    })
    expect(out).toEqual({
      status: 'unsupported',
      format: 'text',
      reason: 'File contains no extractable text',
    })
  })
})

/**
 * Seeded so a failure replays: mulberry32, enough spread for test inputs.
 */
function seeded(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Byte pieces weighted toward what breaks a text column or a decoder. */
const PIECES: Array<Array<number>> = [
  [0x00],
  [0x00, 0x00, 0x00],
  [0x01],
  [0x07],
  [0x0b],
  [0x1f],
  [0x7f],
  [0x09],
  [0x0a],
  [0x0d],
  [0x0d, 0x0a],
  [0x20],
  [0x20, 0x20, 0x20],
  [0xc2, 0xa0], // no-break space
  [0xc3, 0x28], // invalid continuation
  [0xff],
  [0x85], // stray continuation byte
  [0xe2, 0x82], // truncated sequence
  [0xed, 0xa0, 0x80], // a lone high surrogate, UTF-8 encoded
  [0xed, 0xb0, 0x80], // a lone low surrogate, UTF-8 encoded
  [0xf0, 0x9f, 0x9a, 0x80], // a valid four-byte character
  [0xe3, 0x80, 0x80], // ideographic space
]

function randomBytes(next: () => number): Uint8Array {
  const out: Array<number> = []
  const pieces = Math.floor(next() * 40)
  for (let i = 0; i < pieces; i++) {
    if (next() < 0.4) {
      out.push(0x61 + Math.floor(next() * 26))
    } else {
      out.push(...PIECES[Math.floor(next() * PIECES.length)])
    }
  }
  return Uint8Array.from(out)
}

describe('declared text, over arbitrary bytes', () => {
  const cases = Array.from({ length: 300 }, (_, i) => i)
  const next = seeded(0x5eed)
  const inputs = cases.map(() => randomBytes(next))

  it('never hands back a done text holding a NUL, and answers the same twice', async () => {
    let done = 0
    for (const bytes of inputs) {
      const first = await extractDocumentText({ bytes, mime: 'text/plain' })
      const second = await extractDocumentText({ bytes, mime: 'text/plain' })
      expect(second).toEqual(first)
      expect(first.status).not.toBe('failed')
      if (first.status === 'done') {
        done++
        expect(first.text).not.toContain('\u0000')
        expect(first.text.length).toBeGreaterThan(0)
      }
    }
    // The generator must reach the case under test, not only blanks.
    expect(done).toBeGreaterThan(cases.length / 2)
  })

  it('reads its own output back unchanged', async () => {
    for (const bytes of inputs) {
      const first = await extractDocumentText({ bytes, mime: 'text/plain' })
      if (first.status !== 'done') continue
      const again = await extractDocumentText({
        bytes: strToU8(first.text),
        filename: 'round trip.txt',
      })
      expect(again).toEqual(first)
    }
  })
})

describe('format from the bytes, when the name and declared type say nothing', () => {
  const docx = ooxml({
    '[Content_Types].xml': '<Types/>',
    'word/document.xml':
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body><w:p><w:r><w:t>Orrin Labs memo</w:t></w:r></w:p></w:body></w:document>',
  })
  const pptx = ooxml({
    '[Content_Types].xml': '<Types/>',
    'ppt/presentation.xml': '<p:presentation/>',
    'ppt/slides/slide1.xml': slide('Orrin Labs raises a seed'),
  })
  const xlsx = ooxml({
    'xl/workbook.xml':
      '<workbook><sheets><sheet name="Raise" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml':
      '<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>Orrin pre-money</t></is></c></row></sheetData></worksheet>',
  })
  // Five-byte 'é€' groups never align with a power-of-two slice, so the
  // UTF-8 check's slice edges fall inside characters throughout.
  const longText = strToU8(`Orrin board notes ${'é€'.repeat(30_000)}`)

  /** Every readable fixture, with the name that would have routed it anyway. */
  const readable = [
    { name: 'pdf', bytes: pdf([['Orrin Labs deck']]), named: 'x.pdf' },
    { name: 'docx', bytes: docx, named: 'x.docx' },
    { name: 'pptx', bytes: pptx, named: 'x.pptx' },
    { name: 'xlsx', bytes: xlsx, named: 'x.xlsx' },
    {
      name: 'text',
      bytes: strToU8('Orrin board notes\r\nRunway:\t14 months\f'),
      named: 'x.txt',
    },
    { name: 'long text', bytes: longText, named: 'x.txt' },
  ] as const

  const silentNames = [null, 'Orrin investor deck', 'download.bin']
  const silentMimes = [
    null,
    '',
    'application/octet-stream',
    'binary/octet-stream',
    'application/x-download',
  ]

  it.each(readable)('reads $name by its bytes', async ({ bytes, named }) => {
    const format = detectFormat(named)
    for (const mime of [null, 'application/octet-stream']) {
      const out = await extractDocumentText({
        bytes,
        filename: 'Orrin investor deck',
        mime,
      })
      expect(out).toMatchObject({ status: 'done', format })
    }
  })

  it('reads each fixture exactly as the correctly named file, for every silent name and type', async () => {
    for (const { bytes, named } of readable) {
      const reference = await extractDocumentText({ bytes, filename: named })
      expect(reference).toMatchObject({ status: 'done', sniffed: false })
      const sniffed = { ...reference, sniffed: true }
      expect(await extractDocumentText({ bytes })).toEqual(sniffed)
      for (const filename of silentNames) {
        for (const mime of silentMimes) {
          expect(await extractDocumentText({ bytes, filename, mime })).toEqual(
            sniffed,
          )
        }
      }
    }
  })

  it('records a type that reads the file back the same way without its bytes', async () => {
    for (const { bytes } of readable) {
      for (const filename of silentNames) {
        const out = await extractDocumentText({ bytes, filename, mime: null })
        if (out.status !== 'done') throw new Error(`${filename}: ${out.status}`)
        expect(out.sniffed).toBe(true)
        const recorded = canonicalMime(out.format)
        expect(detectFormat(filename, recorded)).toBe(out.format)
        // Read again under the recorded type: declared now, same text.
        expect(
          await extractDocumentText({ bytes, filename, mime: recorded }),
        ).toEqual({ ...out, sniffed: false })
      }
    }
  })

  it('says a format from the name or a specific type was declared, not sniffed', async () => {
    for (const { bytes, named } of readable) {
      expect(
        await extractDocumentText({
          bytes,
          filename: named,
          mime: 'application/octet-stream',
        }),
      ).toMatchObject({ status: 'done', sniffed: false })
    }
    expect(
      await extractDocumentText({
        bytes: strToU8('Orrin board notes'),
        filename: 'Orrin notes',
        mime: 'text/plain; charset=utf-8',
      }),
    ).toMatchObject({ status: 'done', format: 'text', sniffed: false })
  })

  it('gives the same outcome on a second run', async () => {
    for (const { bytes } of readable) {
      const input = { bytes, filename: 'Orrin', mime: null }
      expect(await extractDocumentText(input)).toEqual(
        await extractDocumentText(input),
      )
    }
  })

  it('leaves a zip that is not an office document unsupported', async () => {
    const bytes = ooxml({
      'readme.txt': 'Orrin data room',
      'word/other.xml': '<x/>',
    })
    expect(sniffFormat(bytes)).toBeNull()
    expect(
      await extractDocumentText({ bytes, filename: 'Orrin data room' }),
    ).toEqual({
      status: 'unsupported',
      format: 'unknown',
      reason: 'No text extractor for Orrin data room',
    })
  })

  it('leaves binary with a NUL or a stray control byte unsupported', async () => {
    const bytes = Uint8Array.from([0x4f, 0x72, 0x72, 0x00, 0x69, 0x6e])
    expect(
      await extractDocumentText({
        bytes,
        filename: 'blob',
        mime: 'application/octet-stream',
      }),
    ).toEqual({
      status: 'unsupported',
      format: 'unknown',
      reason: 'No text extractor for application/octet-stream',
    })
    expect(sniffFormat(strToU8('Orrin\x1b[31m'))).toBeNull()
    expect(sniffFormat(strToU8('Orrin\x7fnotes'))).toBe('text')
  })

  it('leaves empty bytes and invalid UTF-8 unsupported', () => {
    expect(sniffFormat(new Uint8Array())).toBeNull()
    expect(sniffFormat(Uint8Array.from([0x4f, 0xc3, 0x28, 0x41]))).toBeNull()
    // A file that ends mid-character is broken, not cut.
    expect(sniffFormat(Uint8Array.from([0x4f, 0x72, 0xe2, 0x82]))).toBeNull()
  })

  it('keeps a character that straddles a decoding slice as text', () => {
    for (const offset of [65_534, 65_535, 131_071]) {
      expect(sniffFormat(strToU8(`${'a'.repeat(offset)}€ Orrin`))).toBe('text')
    }
    expect(sniffFormat(longText)).toBe('text')
  })

  it('judges the whole file, so a late NUL or bad byte is never stored', async () => {
    const header = strToU8(`Orrin export ${'a'.repeat(200_000)}`)
    for (const bad of [[0x00], [0x01], [0xc3, 0x28], [0xff], [0xe2, 0x82]]) {
      const bytes = new Uint8Array(header.length + bad.length)
      bytes.set(header)
      bytes.set(bad, header.length)
      expect(sniffFormat(bytes)).toBeNull()
      expect(
        await extractDocumentText({ bytes, filename: 'Orrin export' }),
      ).toMatchObject({ status: 'unsupported', format: 'unknown' })
    }
  })

  it('stops at the first office part without inflating any member', () => {
    const bytes = withCompression(
      ooxml({ 'media/odd.bin': 'Orrin', 'word/document.xml': '<w:document/>' }),
      'media/odd.bin',
      99,
    )
    // The odd member really is unreadable: a full unzip refuses it.
    expect(() => unzipSync(bytes)).toThrow()
    expect(sniffFormat(bytes)).toBe('docx')
  })

  it('gives up on a directory that claims a huge entry count', () => {
    expect(sniffFormat(zip64ClaimingEntries(100_000_000))).toBeNull()
  })

  it('does not take a bare name for an extension', async () => {
    for (const name of ['txt', 'MD', 'JSON', 'pdf', '.csv']) {
      expect(detectFormat(name, null)).toBeNull()
    }
    expect(detectFormat('Orrin.notes.md', null)).toBe('text')
    expect(
      await extractDocumentText({
        bytes: pptx,
        filename: 'MD',
        mime: 'application/octet-stream',
      }),
    ).toMatchObject({ status: 'done', format: 'pptx' })
  })

  it('lets a declared name or type win over the bytes', async () => {
    const bytes = pdf([['Orrin Labs deck']])
    const out = await extractDocumentText({
      bytes,
      filename: 'x.txt',
      mime: 'application/pdf',
    })
    expect(out).toMatchObject({ status: 'done', format: 'text' })
    expect(out.status === 'done' && out.text.startsWith('%PDF-1.4')).toBe(true)
    expect(
      (await extractDocumentText({ bytes: pptx, mime: 'text/plain' })).format,
    ).toBe('text')
  })

  it('does not second-guess a specific declared type it cannot read', async () => {
    for (const bytes of [pptx, strToU8('<svg>Orrin logo</svg>')]) {
      expect(
        await extractDocumentText({ bytes, mime: 'image/svg+xml' }),
      ).toEqual({
        status: 'unsupported',
        format: 'unknown',
        reason: 'No text extractor for image/svg+xml',
      })
    }
    // A generic type with parameters is still generic.
    expect(
      await extractDocumentText({
        bytes: pptx,
        mime: 'Application/Octet-Stream; name="deck"',
      }),
    ).toMatchObject({ status: 'done', format: 'pptx' })
  })

  it('never throws on any truncation of any fixture', () => {
    for (const { bytes } of readable) {
      // Every length for the small fixtures; a stride keeps the big one fast.
      const step = bytes.length > 4096 ? 997 : 1
      for (let n = 0; n <= bytes.length; n += step) {
        expect(() => sniffFormat(bytes.subarray(0, n))).not.toThrow()
      }
    }
  })

  it('never throws on seeded random bytes, with and without a zip header', () => {
    let seed = 0x5eed
    const next = () => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
      return seed >>> 24
    }
    for (let i = 0; i < 500; i++) {
      const bytes = Uint8Array.from({ length: next() + 1 }, next)
      if (i % 2 === 0)
        bytes.set([0x50, 0x4b, 0x03, 0x04].slice(0, bytes.length))
      expect(() => sniffFormat(bytes)).not.toThrow()
    }
  })
})

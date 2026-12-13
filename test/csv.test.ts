/**
 * Formula cells in CSV downloads, as a class: every way a spreadsheet may read a cell as a formula
 * (a trigger character after any leading whitespace, tab or carriage return first, full-width
 * forms) gets the `'` prefix, and ordinary text is left alone.
 */
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { csvCell } from '../src/viewer/csv.ts'

/** The text a spreadsheet sees once the CSV quoting is undone. */
function unquote(cell: string): string {
  return cell.startsWith('"') ? cell.slice(1, -1).replaceAll('""', '"') : cell
}

const TRIGGERS = ['=', '+', '-', '@', '\u{FF1D}', '\u{FF0B}', '\u{FF0D}', '\u{FF20}']
const LEADING = [
  '',
  ' ',
  '   ',
  '\u{A0}',
  '\u{202F}',
  '\u{2007}',
  '\u{3000}',
  '\u{FEFF}',
  '\u{200B}',
  '\u{2060}',
  '\n',
  ' \u{A0} ',
]

describe('csvCell neutralises formula cells', () => {
  for (const lead of LEADING) {
    for (const trigger of TRIGGERS) {
      const value = `${lead}${trigger}HYPERLINK("http://example.test","x")`
      test(`${JSON.stringify(lead)} + ${JSON.stringify(trigger)}`, () => {
        expect(unquote(csvCell(value)).startsWith("'")).toBe(true)
      })
    }
  }

  test('tab and carriage return first are neutralised', () => {
    expect(unquote(csvCell('\tcmd')).startsWith("'")).toBe(true)
    expect(unquote(csvCell('\r=1')).startsWith("'")).toBe(true)
  })

  test('ordinary text is unchanged', () => {
    for (const plain of [
      'GET /invoices 200',
      'a=b',
      ' hello',
      '\u{A0}x',
      'x-y',
      'mail@example.test',
    ]) {
      expect(unquote(csvCell(plain))).toBe(plain)
    }
  })

  test('property: any whitespace run before a trigger is neutralised', () => {
    const space = fc.constantFrom(
      ' ',
      '\u{A0}',
      '\u{2000}',
      '\u{2009}',
      '\u{3000}',
      '\u{FEFF}',
      '\u{200B}',
      '\t',
    )
    fc.assert(
      fc.property(
        fc.array(space, { maxLength: 8 }),
        fc.constantFrom(...TRIGGERS),
        fc.string(),
        (run, t, rest) => {
          expect(unquote(csvCell(`${run.join('')}${t}${rest}`)).startsWith("'")).toBe(true)
        },
      ),
    )
  })
})

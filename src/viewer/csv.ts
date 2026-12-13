/**
 * CSV export that is safe to open in spreadsheet apps.
 *
 * **Formula cells:** a cell starting with `=`, `+`, `-`, `@`, tab or carriage return can run as a
 * formula in Excel, LibreOffice or Google Sheets. Spreadsheets also skip leading whitespace before
 * deciding, so `" =1+1"` or a no-break space before `=` counts too. Log text comes from users
 * (paths, messages), so such cells get a leading `'`, which spreadsheets show as plain text (OWASP
 * guidance).
 *
 * @module
 */
import type { ViewerRecord } from './filters.ts'

/**
 * A cell a spreadsheet may read as a formula: tab or carriage return first, or `=` `+` `-` `@`
 * (and their full-width forms) after any run of whitespace. `\s` covers spaces, no-break spaces
 * (U+00A0, U+202F), the U+2000 block, U+3000 and the BOM; the zero-width characters are added.
 */
const FORMULA_START =
  /^(?:[\t\r]|[\s\u{200B}-\u{200D}\u{2060}]*[=+\-@\u{FF1D}\u{FF0B}\u{FF0D}\u{FF20}])/u

/** The exported columns, in order. Objects (`fields`, `err`) are written as JSON. */
export const CSV_COLUMNS: readonly string[] = Object.freeze([
  'time',
  'level',
  'msg',
  'requestId',
  'traceId',
  'tenantId',
  'actorId',
  'fields',
  'err',
])

/** Format one value as a CSV cell: formula-neutralised and quoted when needed. */
export function csvCell(value: unknown): string {
  if (value === undefined || value === null) return ''
  let text =
    typeof value === 'string'
      ? value
      : typeof value === 'object'
        ? JSON.stringify(value)
        : String(value)
  if (FORMULA_START.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/** The header row (with CRLF, as RFC 4180 specifies). */
export function csvHeader(): string {
  return `${CSV_COLUMNS.join(',')}\r\n`
}

/** One record as a CSV row (with CRLF). */
export function csvRow(record: ViewerRecord): string {
  return `${CSV_COLUMNS.map((column) => csvCell(record[column])).join(',')}\r\n`
}

/**
 * Escape one CSV cell. Values come from third-party job posts, so a cell that a
 * spreadsheet would run as a formula gets a leading apostrophe.
 */
export function csvEscape(v = '') {
  let s = String(v ?? '');
  if (/^[\s]*[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

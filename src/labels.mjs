// The `**Label:** value` header a schedule file uses: read every label above the first `## `
// heading, and set one in place (or add it at the end of the header) without touching the rest.
// A file saved on Windows ends its lines with CRLF: the CR is never part of a value, and a line keeps its own ending.
const LABEL = /^\*\*([A-Za-z][A-Za-z ]*):\*\*\s*(.*)$/;

export const labelLine = (label, value) => `**${label}:** ${value}`;

/** { lowercased label: value } for the header. */
export function readLabels(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    if (/^##\s/.test(line)) break;
    const m = line.match(LABEL);
    if (m) out[m[1].trim().toLowerCase()] = m[2].trim();
  }
  return out;
}

/** The text with one label set: replaced where it is, else added after the header's last label. */
export function setLabel(text, label, value) {
  const raw = String(text).split("\n");
  const lines = raw.map((l) => l.replace(/\r$/, ""));
  const cr = raw[0].endsWith("\r") ? "\r" : "";
  let cut = lines.findIndex((l) => /^##\s/.test(l));
  if (cut < 0) cut = lines.length;
  let last = -1;
  for (let i = 0; i < cut; i++) {
    const m = lines[i].match(LABEL);
    if (!m) continue;
    last = i;
    if (m[1].trim().toLowerCase() === String(label).toLowerCase()) {
      raw[i] = labelLine(label, value) + (raw[i].endsWith("\r") ? "\r" : "");
      return raw.join("\n");
    }
  }
  const h = last >= 0 ? -1 : lines.findIndex((l) => /^#\s/.test(l));
  const at = Math.min(last >= 0 ? last + 1 : h >= 0 ? h + 2 : 0, raw.length);
  // Past the last line, the line before takes the CR and the new one ends the file, as the old last line did.
  if (cr && at === raw.length) raw[at - 1] += raw[at - 1].endsWith(cr) ? "" : cr;
  raw.splice(at, 0, labelLine(label, value) + (at === raw.length ? "" : cr));
  return raw.join("\n");
}

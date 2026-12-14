/**
 * Text-level helpers for a Cordis profile patch (`cordis.patch.yml`).
 *
 * Everything here is a pure function over strings: the caller reads the file,
 * edits the text here, and writes it back. That keeps the delicate part —
 * finding one row and touching only its `disabled:` line — testable without a
 * running harness.
 *
 * Guarantees the rest of the plugin relies on:
 *   - line endings, a leading BOM, and the trailing newline survive an edit;
 *   - every byte outside the edited line is preserved verbatim;
 *   - group nodes (`name: cordis:group`), `mcp-*` rows that declare no MCP
 *     server (such as this plugin's own config row), rows whose `serverName`
 *     is missing or duplicated, and rows whose `disabled:` is a loader
 *     expression are reported, never silently rewritten.
 */

const BOM = '\uFEFF';
const ROW_RE = /^(\s*)-\s+id:\s*([\w.-]+)\s*$/;
const ID_LINE_RE = /^(\s*)-\s+id:\s*/;
const DISABLED_ANY_RE = /^\s*disabled:\s*/;
const DISABLED_BOOL_RE = /^\s*disabled:\s*(true|false)\s*$/;
const GROUP_RE = /name:\s*['"]?cordis:group/;
// Two row shapes declare an MCP server: the plain client row, and the manager's
// server row, whose `serverName` sits one level deeper under `config:`. The same
// profile file also holds this plugin's own `mcp-toggles` config row, whose id
// happens to share the prefix, which is why a module whitelist is not enough on
// its own: a matched row must also carry exactly one serverName and one transport.
const SERVER_RE = /^\s*name:\s*['"]?@deepseek-ai\/(?:dsh-mcp-client|dsh-mcp-manager\/server)['"]?\s*(?:#.*)?$/m;
// The nested shape is the one whose fields could be read from the wrong level,
// so it must prove it declares exactly one server; the flat client row keeps its
// historical tolerance (a row without `transport` was listed before too).
const NESTED_SERVER_RE = /^\s*name:\s*['"]?@deepseek-ai\/dsh-mcp-manager\/server['"]?\s*(?:#.*)?$/m;
const SERVER_NAME_COUNT_RE = /^\s*serverName:\s*\S+/gm;
const TRANSPORT_COUNT_RE = /^\s*transport:\s*\S+/gm;

/** How many times a single-valued key appears anywhere in a row block. */
const countKeys = (text, pattern) => (text.match(pattern) || []).length;

const isMcpRow = (id) => id.startsWith('mcp-');

const unquote = (value) => String(value == null ? '' : value).trim().replace(/^['"]|['"]$/g, '');

/**
 * Split a patch document into lines plus the three details an edit must keep:
 * whether it starts with a BOM, which newline style it uses, and whether it
 * ends with a newline.
 */
export function scanDocument(text) {
  const source = String(text == null ? '' : text);
  const bom = source.startsWith(BOM);
  const body = bom ? source.slice(1) : source;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const trailingEol = body.endsWith('\n');
  const lines = body.split(/\r\n|\n/);
  if (trailingEol) lines.pop();
  return { bom, eol, trailingEol, lines };
}

export function joinDocument({ bom, eol, trailingEol, lines }) {
  return (bom ? BOM : '') + lines.join(eol) + (trailingEol ? eol : '');
}

/**
 * Every loader row whose id starts with `mcp-`, at any nesting depth.
 *
 * A block runs from its `- id:` line to the next sibling (or shallower) `- id:`
 * line, a comment separator, or the end of the document.
 */
export function findBlocks(lines) {
  const blocks = [];
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index].match(ROW_RE);
    if (!match || !isMcpRow(match[2])) continue;
    const indent = match[1].length;
    let end = lines.length;
    for (let cursor = index + 1; cursor < lines.length; cursor++) {
      const next = lines[cursor].match(ID_LINE_RE);
      if (next && next[1].length <= indent) {
        end = cursor;
        break;
      }
      if (/^\s*#\s*-{2,}/.test(lines[cursor])) {
        end = cursor;
        break;
      }
    }
    blocks.push({ id: match[2], start: index, end, indent });
  }
  return blocks;
}

/** Read one block into the shape the page renders, or null for a group or a non-client row. */
export function parseBlock(lines, block) {
  const body = lines.slice(block.start, block.end);
  const text = body.join('\n');
  if (GROUP_RE.test(text)) return null;
  // An `mcp-*` id alone is not enough: this plugin's own row uses that prefix.
  // A matched module name is not enough either: the row must look like one
  // server, or the fields below would be read from the wrong nesting level.
  if (!SERVER_RE.test(text)) return null;
  if (NESTED_SERVER_RE.test(text)) {
    if (countKeys(text, SERVER_NAME_COUNT_RE) !== 1) return null;
    if (countKeys(text, TRANSPORT_COUNT_RE) !== 1) return null;
  }

  const pick = (pattern) => {
    const match = text.match(pattern);
    return match ? unquote(match[1]) : '';
  };

  const args = [];
  const argsStart = body.findIndex((line) => /^\s*args:\s*$/.test(line));
  if (argsStart >= 0) {
    for (let cursor = argsStart + 1; cursor < body.length; cursor++) {
      const item = body[cursor].match(/^(\s*)-\s*(.+?)\s*$/);
      if (!item) break;
      args.push(unquote(item[2]));
    }
  }

  const command = pick(/^\s*command:\s*(.+)$/m);
  return {
    id: block.id,
    name: pick(/^\s*serverName:\s*(.+)$/m) || block.id.replace(/^mcp-/, ''),
    transport: pick(/^\s*transport:\s*(.+)$/m) || 'stdio',
    /** `env` is deliberately not read: credentials never leave the file. */
    command: command || args[0] || '',
    args: command ? args : args.slice(1),
    disabled: body.some((line) => /^\s*disabled:\s*true\s*$/.test(line)),
  };
}

/** `{ servers }` for a patch document; re-read this per request to see new rows. */
export function readServers(text) {
  const doc = scanDocument(text);
  const servers = [];
  for (const block of findBlocks(doc.lines)) {
    const parsed = parseBlock(doc.lines, block);
    if (parsed) servers.push(parsed);
  }
  // Two rows declaring one serverName would make a switch ambiguous: the later
  // registration loses, and flipping one row would not do what the page implies.
  const byName = new Map();
  for (const server of servers) byName.set(server.name, (byName.get(server.name) ?? 0) + 1);
  for (const server of servers) {
    if (byName.get(server.name) > 1) server.conflict = true;
  }
  return { ...doc, servers };
}

/**
 * Set `disabled` on one row, leaving every other byte alone.
 *
 * Returns `{ ok, changed, text, error }`. `changed: false` means the file is
 * already in the requested state, so the caller can skip the write.
 */
export function setDisabled(text, id, disabled) {
  const doc = scanDocument(text);
  const block = findBlocks(doc.lines).find((candidate) => candidate.id === id);
  if (!block) return { ok: false, changed: false, text, error: `row not found: ${id}` };

  const body = doc.lines.slice(block.start, block.end);
  if (GROUP_RE.test(body.join('\n'))) {
    return { ok: false, changed: false, text, error: `group node, not a server: ${id}` };
  }
  const parsed = parseBlock(doc.lines, block);
  if (!parsed) return { ok: false, changed: false, text, error: `not an MCP server row: ${id}` };

  // Refuse a switch whose serverName another row also declares: the outcome
  // would depend on load order rather than on this page.
  const declared = readServers(text).servers.filter((server) => server.name === parsed.name);
  if (declared.length > 1) {
    return {
      ok: false,
      changed: false,
      text,
      error: `serverName "${parsed.name}" is declared by ${declared.length} rows; resolve the duplicate first`,
    };
  }

  const offset = body.findIndex((line) => DISABLED_ANY_RE.test(line));
  const absolute = offset >= 0 ? block.start + offset : -1;

  // A loader expression can span lines; rewriting its first line would corrupt
  // the document, so refuse instead of guessing.
  if (absolute >= 0 && !DISABLED_BOOL_RE.test(doc.lines[absolute])) {
    return {
      ok: false,
      changed: false,
      text,
      error: `disabled: on ${id} is a loader expression; edit it by hand`,
    };
  }

  if (disabled) {
    if (absolute >= 0) {
      if (/^\s*disabled:\s*true\s*$/.test(doc.lines[absolute])) {
        return { ok: true, changed: false, text };
      }
      doc.lines[absolute] = doc.lines[absolute].replace(/^(\s*disabled:\s*).*$/, '$1true');
      return { ok: true, changed: true, text: joinDocument(doc) };
    }
    const pad = ' '.repeat(block.indent + 2);
    doc.lines.splice(block.start + 1, 0, `${pad}disabled: true`);
    return { ok: true, changed: true, text: joinDocument(doc) };
  }

  if (absolute < 0) return { ok: true, changed: false, text };
  doc.lines.splice(absolute, 1);
  return { ok: true, changed: true, text: joinDocument(doc) };
}

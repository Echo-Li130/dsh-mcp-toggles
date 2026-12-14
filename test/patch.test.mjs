import test from 'node:test';
import assert from 'node:assert/strict';
import { findBlocks, readServers, scanDocument, setDisabled } from '../src/patch.mjs';

/**
 * A patch with the shape the plugin has to cope with in the wild: a group node
 * that holds a nested MCP row, a flat MCP row, and non-MCP rows in between.
 * Every path here is an example, never a real machine path.
 */
const PATCH = `# profile patch layer
- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
  config:
    preference: dark

- insert:
    - id: mcp-group
      name: cordis:group
      group: true
      config:
        - id: mcp-example
          name: '@deepseek-ai/dsh-mcp-client'
          config:
            transport: stdio
            serverName: example
            command: /opt/example/node
            args:
              - /opt/example/server.mjs
            env: {}
            cwd: ''

- id: mcp-remote
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    transport: streamable-http
    serverName: remote
    url: https://example.com/mcp
`;

const NESTED_LINE = '        - id: mcp-example\n';
const NESTED_DISABLED = '        - id: mcp-example\n          disabled: true\n';

test('scanDocument keeps the newline style, BOM and trailing newline', () => {
  const doc = scanDocument(PATCH);
  assert.equal(doc.eol, '\n');
  assert.equal(doc.bom, false);
  assert.equal(doc.trailingEol, true);
  assert.equal(doc.lines.length, PATCH.split('\n').length - 1);
});

test('findBlocks sees nested rows at any depth', () => {
  const ids = findBlocks(scanDocument(PATCH).lines).map((block) => block.id);
  assert.deepEqual(ids, ['mcp-group', 'mcp-example', 'mcp-remote']);
});

test('readServers skips group nodes and non-MCP rows', () => {
  const { servers } = readServers(PATCH);
  assert.deepEqual(servers.map((server) => server.id), ['mcp-example', 'mcp-remote']);
});

test('readServers parses the fields the settings page renders', () => {
  const [example, remote] = readServers(PATCH).servers;
  assert.deepEqual(example, {
    id: 'mcp-example',
    name: 'example',
    transport: 'stdio',
    command: '/opt/example/node',
    args: ['/opt/example/server.mjs'],
    disabled: false,
  });
  assert.equal(remote.name, 'remote');
  assert.equal(remote.transport, 'streamable-http');
  assert.equal(remote.command, '');
  assert.deepEqual(remote.args, []);
});

test('readServers never exposes env or credentials', () => {
  for (const server of readServers(PATCH).servers) {
    assert.equal('env' in server, false);
    assert.equal('url' in server, false);
  }
});

test('a commented-out row is not listed', () => {
  const text = "- id: mcp-real\n  name: '@deepseek-ai/dsh-mcp-client'\n  transport: stdio\n# - id: mcp-commented\n";
  assert.deepEqual(readServers(text).servers.map((server) => server.id), ['mcp-real']);
});

test('a client row with double quotes and a trailing comment is still listed', () => {
  const text = '- id: mcp-real\n  name: "@deepseek-ai/dsh-mcp-client"  # bridged server\n  serverName: real\n';
  assert.deepEqual(readServers(text).servers.map((server) => server.id), ['mcp-real']);
});

test('a same-prefix row that is not the MCP client is neither listed nor toggleable', () => {
  const text = `- id: mcp-toggles
  config:
    descriptions:
      example: '示例简介'
`;
  assert.deepEqual(readServers(text).servers, []);
  const edit = setDisabled(text, 'mcp-toggles', true);
  assert.equal(edit.ok, false);
  assert.match(edit.error, /not an MCP server row/);
  assert.equal(edit.text, text);
});

test('disabling inserts one line with the row indent and changes nothing else', () => {
  const edit = setDisabled(PATCH, 'mcp-example', true);
  assert.equal(edit.ok, true);
  assert.equal(edit.changed, true);
  assert.equal(edit.text, PATCH.replace(NESTED_LINE, NESTED_DISABLED));
});

test('disabling twice is idempotent', () => {
  const once = setDisabled(PATCH, 'mcp-example', true);
  const twice = setDisabled(once.text, 'mcp-example', true);
  assert.equal(twice.ok, true);
  assert.equal(twice.changed, false);
  assert.equal(twice.text, once.text);
});

test('enabling removes exactly the line that was inserted', () => {
  const disabled = setDisabled(PATCH, 'mcp-example', true).text;
  const enabled = setDisabled(disabled, 'mcp-example', false);
  assert.equal(enabled.changed, true);
  assert.equal(enabled.text, PATCH);
});

test('enabling an already enabled row is a no-op', () => {
  const edit = setDisabled(PATCH, 'mcp-example', false);
  assert.equal(edit.ok, true);
  assert.equal(edit.changed, false);
  assert.equal(edit.text, PATCH);
});

test('an explicit disabled: false is rewritten, not duplicated', () => {
  const text = "- id: mcp-a\n  name: '@deepseek-ai/dsh-mcp-client'\n  disabled: false\n  serverName: a\n";
  const edit = setDisabled(text, 'mcp-a', true);
  assert.equal(edit.text, "- id: mcp-a\n  name: '@deepseek-ai/dsh-mcp-client'\n  disabled: true\n  serverName: a\n");
  assert.equal(edit.text.split('disabled:').length - 1, 1);
});

test('an unknown row is reported, not created', () => {
  const edit = setDisabled(PATCH, 'mcp-missing', true);
  assert.equal(edit.ok, false);
  assert.match(edit.error, /row not found/);
  assert.equal(edit.text, PATCH);
});

test('a group node is refused', () => {
  const edit = setDisabled(PATCH, 'mcp-group', true);
  assert.equal(edit.ok, false);
  assert.match(edit.error, /group node/);
  assert.equal(edit.text, PATCH);
});

test('an expression-valued disabled line is refused instead of corrupted', () => {
  const text = "- id: mcp-expr\n  name: '@deepseek-ai/dsh-mcp-client'\n  disabled: !!js \"(() => true)()\"\n  serverName: expr\n";
  const edit = setDisabled(text, 'mcp-expr', false);
  assert.equal(edit.ok, false);
  assert.match(edit.error, /loader expression/);
  assert.equal(edit.text, text);
});

test('CRLF files stay CRLF', () => {
  const crlf = PATCH.replace(/\n/g, '\r\n');
  const edit = setDisabled(crlf, 'mcp-example', true);
  assert.equal(edit.ok, true);
  assert.equal(edit.text, crlf.replace(NESTED_LINE.replace(/\n/g, '\r\n'), NESTED_DISABLED.replace(/\n/g, '\r\n')));
  assert.equal(/(?<!\r)\n/.test(edit.text), false);
});

test('a UTF-8 BOM survives an edit', () => {
  const edit = setDisabled('\uFEFF' + PATCH, 'mcp-example', true);
  assert.equal(edit.ok, true);
  assert.equal(edit.text.startsWith('\uFEFF'), true);
  assert.equal(edit.text, '\uFEFF' + PATCH.replace(NESTED_LINE, NESTED_DISABLED));
});

test('a file without a trailing newline gains none', () => {
  const text = PATCH.trimEnd();
  const edit = setDisabled(text, 'mcp-example', true);
  assert.equal(edit.ok, true);
  assert.equal(edit.text.endsWith('\n'), false);
});

test('a row appended later is picked up on the next read', () => {
  const appended = `${PATCH}
- id: mcp-probe
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    transport: stdio
    serverName: probe
    command: /opt/example/node
    args:
      - /opt/example/probe.mjs
`;
  assert.deepEqual(readServers(PATCH).servers.map((server) => server.id), ['mcp-example', 'mcp-remote']);
  assert.deepEqual(readServers(appended).servers.map((server) => server.id), [
    'mcp-example',
    'mcp-remote',
    'mcp-probe',
  ]);
  const disabled = setDisabled(appended, 'mcp-probe', true);
  assert.equal(disabled.ok, true);
  assert.equal(readServers(disabled.text).servers.at(-1).disabled, true);
});

/** The managed shape: a manager server row, whose fields sit under `config:`. */
const MANAGED = `- insert:
    - id: mcp-canva-cn
      name: '@deepseek-ai/dsh-mcp-manager/server'
      config:
        serverName: canva_cn
        transport: stdio
        command: 'C:\\Program Files\\nodejs\\node.exe'
        args:
          - 'E:\\work\\canva-mcp\\server\\index.mjs'
        cwd: 'E:\\work\\canva-mcp'
        startupTimeoutMs: 60000
        toolCallTimeoutMs: 600000
`;

test('a managed server row is listed from its nested config', () => {
  const { servers } = readServers(MANAGED);
  assert.equal(servers.length, 1);
  assert.deepEqual(servers[0], {
    id: 'mcp-canva-cn',
    name: 'canva_cn',
    transport: 'stdio',
    command: 'C:\\Program Files\\nodejs\\node.exe',
    args: ['E:\\work\\canva-mcp\\server\\index.mjs'],
    disabled: false,
  });
});

test('switching a managed row toggles one line beside name and above config', () => {
  const off = setDisabled(MANAGED, 'mcp-canva-cn', true);
  assert.equal(off.ok, true);
  assert.equal(off.changed, true);
  assert.match(off.text, /    - id: mcp-canva-cn\n      disabled: true\n      name: /);
  // everything else is byte-identical
  assert.equal(off.text.replace('      disabled: true\n', ''), MANAGED);
  assert.equal(readServers(off.text).servers[0].disabled, true);

  const on = setDisabled(off.text, 'mcp-canva-cn', false);
  assert.equal(on.ok, true);
  assert.equal(on.changed, true);
  assert.equal(on.text, MANAGED);
});

test('a managed row whose disabled is a loader expression is refused', () => {
  const text = MANAGED.replace(
    "      name: '@deepseek-ai/dsh-mcp-manager/server'",
    "      name: '@deepseek-ai/dsh-mcp-manager/server'\n      disabled: !!js \"(() => true)()\"",
  );
  const edit = setDisabled(text, 'mcp-canva-cn', true);
  assert.equal(edit.ok, false);
  assert.match(edit.error, /loader expression/);
  assert.equal(edit.text, text);
});

test('a managed row without exactly one serverName or transport is not a server', () => {
  const noTransport = MANAGED.replace('        transport: stdio\n', '');
  assert.deepEqual(readServers(noTransport).servers, []);
  const twoNames = MANAGED.replace('        serverName: canva_cn\n', '        serverName: canva_cn\n        serverName: other\n');
  assert.deepEqual(readServers(twoNames).servers, []);
});

test('a serverName declared by two rows is marked and refuses to switch', () => {
  const dup = `- insert:
    - id: mcp-a
      name: '@deepseek-ai/dsh-mcp-manager/server'
      config:
        serverName: same
        transport: stdio
        command: /a
    - id: mcp-b
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: same
        transport: stdio
        command: /b
`;
  const { servers } = readServers(dup);
  assert.equal(servers.length, 2);
  assert.equal(servers.every((server) => server.conflict === true), true);
  const edit = setDisabled(dup, 'mcp-a', true);
  assert.equal(edit.ok, false);
  assert.match(edit.error, /declared by 2 rows/);
  assert.equal(edit.text, dup);
});

test('switching one managed row leaves its neighbour and its own config untouched', () => {
  const two = `- insert:
    - id: mcp-one
      name: '@deepseek-ai/dsh-mcp-manager/server'
      config:
        serverName: one
        transport: stdio
        command: /one
    - id: other-row
      name: "@deepseek-ai/dsh-client-ui-theme"
      config:
        preference: dark
    - id: mcp-two
      name: '@deepseek-ai/dsh-mcp-manager/server'
      config:
        serverName: two
        transport: stdio
        command: /two
`;
  const edit = setDisabled(two, 'mcp-one', true);
  assert.equal(edit.ok, true);
  assert.equal(readServers(edit.text).servers[0].disabled, true);
  assert.equal(readServers(edit.text).servers[1].disabled, false);
  // the plain client row in the middle keeps its text verbatim
  assert.match(edit.text, /- id: other-row\n      name: "@deepseek-ai\/dsh-client-ui-theme"/);
  assert.equal(readServers(edit.text).servers.length, 2);
});

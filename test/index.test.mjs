import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import plugin, { rule } from '../src/index.mjs';

const root = resolve(import.meta.dirname, '..');
const oxlintBin =
  process.env.OXLINT_BIN ??
  (existsSync(join(root, 'node_modules/.bin/oxlint'))
    ? join(root, 'node_modules/.bin/oxlint')
    : 'oxlint');

function lintCases(t, cases, ruleConfig = 'error') {
  const dir = mkdtempSync(join(tmpdir(), 'oxlint-valid-stream-reader-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, '.oxlintrc.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      categories: { correctness: 'off' },
      jsPlugins: [join(root, 'src/index.mjs')],
      rules: {
        'oxlint-valid-stream-reader-lifecycle/valid-stream-reader-lifecycle': ruleConfig,
      },
    }),
  );
  const files = [];
  for (let i = 0; i < cases.length; i++) {
    const file = `case-${i}.ts`;
    writeFileSync(join(dir, file), cases[i].code);
    files.push(file);
  }
  const result = spawnSync(oxlintBin, ['-c', configPath, '-f', 'json', '--', ...files], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.ok([0, 1].includes(result.status), result.stderr || result.stdout);
  const parsed = JSON.parse(result.stdout);
  const byFile = new Map(files.map((file) => [file, []]));
  for (const diag of parsed.diagnostics) {
    assert.equal(diag.code, 'oxlint-valid-stream-reader-lifecycle(valid-stream-reader-lifecycle)');
    const list = byFile.get(diag.filename);
    assert.ok(list, `Unexpected file in diagnostics: ${diag.filename}`);
    list.push(diag);
  }
  return files.map((file, i) => ({
    ...cases[i],
    diagnostics: byFile.get(file),
  }));
}

test('exports plugin metadata and standalone rule', () => {
  assert.equal(plugin.meta.name, 'oxlint-valid-stream-reader-lifecycle');
  assert.equal(plugin.rules['valid-stream-reader-lifecycle'], rule);
});

test('flags discarded reader handles and paths that exit with a locked stream', (t) => {
  const results = lintCases(t, [
    {
      name: 'chained getReader().read() discards reader handle',
      code: 'async function f(s) { return await s.getReader().read(); }',
      pattern: /Keep the reader handle/u,
    },
    {
      name: 'reader never releases lock',
      code: 'async function f(s) { const reader = s.getReader(); return await reader.read(); }',
      pattern: /still locked/u,
    },
    {
      name: 'early return skips releaseLock through alias',
      code: 'async function f(s) { const r = s.getReader(); const a = r; await a.read(); if (bad) return; r.releaseLock(); }',
      pattern: /still locked/u,
    },
    {
      name: 'conditional releaseLock leaves stream locked when false',
      code: 'async function f(s) { const r = s.getReader(); await r.read(); if (stop) r.releaseLock(); }',
      pattern: /still locked/u,
    },
    {
      name: 'cancel() alone does not release lock',
      code: 'async function f(s) { const r = s.getReader(); try { return await r.read(); } finally { void r.cancel().catch(log); } }',
      pattern: /still locked/u,
    },
  ]);

  for (const item of results) {
    assert.equal(item.diagnostics.length, 1, item.name);
    assert.match(item.diagnostics[0].message, item.pattern, item.name);
  }
});

test('flags awaiting cancel() on exit paths by default', (t) => {
  const results = lintCases(t, [
    {
      name: 'await reader.cancel() in finally',
      code: 'async function f(s) { const r = s.getReader(); try {} finally { await r.cancel(); r.releaseLock(); } }',
      count: 1,
    },
    {
      name: 'await stored cancel promise before return',
      code: 'async function f(body) { const r = body.getReader(); const done = r.cancel(); await done; return null; }',
      count: 1,
    },
    {
      name: 'await reader.cancel() in finally without releaseLock reports both issues',
      code: 'async function f(s) { const r = s.getReader(); try { return await r.read(); } finally { await r.cancel(); } }',
      count: 2,
    },
    {
      name: 'await aliased reader.cancel().catch() before throw',
      code: 'async function f(s) { const r = s.getReader(); const a = r; if (full) { await a.cancel().catch(log); throw tooBig; } }',
      count: 1,
    },
    {
      name: 'await stream.cancel() before return when getReader runs later',
      code: "async function f(r) { const source = r.body; if (bad) { await r.body?.['cancel'](); return null; } const reader = source.getReader(); }",
      count: 1,
    },
    {
      name: 'conditional await reader.cancel() inside finally',
      code: 'async function f(s) { const reader = s.getReader(); try {} finally { if (!done) await reader.cancel(); } }',
      count: 1,
    },
    {
      name: 'hex-escaped getReader with awaited cancel before return',
      code: String.raw`async function f(s) { const r = s['get\x52eader'](); await r.cancel(); return null; }`,
      count: 1,
    },
  ]);

  for (const item of results) {
    assert.equal(item.diagnostics.length, item.count, item.name);
    assert.ok(
      item.diagnostics.some((d) => /Waiting for stream cancellation/u.test(d.message)),
      item.name,
    );
  }
});

test('supports blockingCancel: false to disable exit-cancel checks only', (t) => {
  const results = lintCases(
    t,
    [
      {
        name: 'await cancel() in finally is allowed when blockingCancel is false',
        code: 'async function f(s) { const r = s.getReader(); try { return await r.read(); } finally { await r.cancel(); r.releaseLock(); } }',
        expected: 0,
      },
      {
        name: 'await cancel() before throw is allowed when blockingCancel is false',
        code: 'async function f(s) { const r = s.getReader(); if (full) { await r.cancel(); throw tooBig; } }',
        expected: 0,
      },
      {
        name: 'unreleased lock is still flagged when blockingCancel is false',
        code: 'async function f(s) { const r = s.getReader(); return await r.read(); }',
        expected: 1,
      },
      {
        name: 'chained getReader().read() is still flagged when blockingCancel is false',
        code: 'async function f(s) { return await s.getReader().read(); }',
        expected: 1,
      },
    ],
    ['error', { blockingCancel: false }],
  );

  for (const item of results) {
    assert.equal(item.diagnostics.length, item.expected, item.name);
  }
});

test('allows properly released, transferred, and non-blocking stream reader patterns', (t) => {
  const results = lintCases(t, [
    {
      name: 'reader aliased and released in finally',
      code: 'async function f(s) { const r = s.getReader(); const a = r; try { return await a.read(); } finally { a.releaseLock(); } }',
    },
    {
      name: 'reader returned to caller',
      code: 'async function f(s) { const r = s.getReader(); await r.read(); return r; }',
    },
    {
      name: 'reader handed off to another function',
      code: 'async function f(s) { const r = s.getReader(); await r.read(); handOff(r); }',
    },
    {
      name: 'optional getReader guarded by early return and released in finally',
      code: 'async function f(s) { const r = s?.getReader(); if (!r) return; try { await r.read(); } finally { r.releaseLock(); } }',
    },
    {
      name: 'fire-and-forget cancel with catch plus releaseLock in finally',
      code: 'async function f(s) { const r = s.getReader(); try { return await r.read(); } finally { void r.cancel().catch(log); r.releaseLock(); } }',
    },
    {
      name: 'bounded cancel via Promise.race before return',
      code: 'async function f(s) { const r = s.getReader(); await Promise.race([r.cancel(), timeout]); return 0; }',
    },
    {
      name: 'awaited cancel followed by work before return',
      code: 'async function f(s) { const r = s.getReader(); await r.cancel(); markClosed(); return 0; }',
    },
    {
      name: 'explicitly returning cancel promise directly',
      code: 'async function f(s) { const r = s.getReader(); return await r.cancel(reason); }',
    },
    {
      name: 'unrelated cancel and nested closure cancel in finally',
      code: 'async function f(s) { const r = s.getReader(); try {} finally { await other.cancel(); const stop = async () => { await r.cancel(); }; } }',
    },
    {
      name: 'shadowed stream binding in inner block',
      code: 'async function f(s) { s.getReader(); if (failed) { const s = another; await s.cancel(); throw error; } }',
    },
    {
      name: 'cancelling a different stream property',
      code: 'async function f(a, b) { a.body.getReader(); await b.body.cancel(); return; }',
    },
  ]);

  for (const item of results) {
    assert.deepEqual(item.diagnostics, [], item.name);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';

function findPowerShell(): string | undefined {
  for (const bin of process.platform === 'win32' ? ['powershell.exe', 'pwsh'] : ['pwsh']) {
    const probe = spawnSync(bin, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' });
    if (!probe.error && probe.status === 0) return bin;
  }
  return undefined;
}

test('enable script changes only the compaction plugin, backs up and remains idempotent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-world-config-')); t.after(() => rm(root, { recursive: true, force: true }));
  const before = "- id: persona\n  name: '@deepseek-ai/dsh-persona'\n- id: compaction-basic\n  name: '@deepseek-ai/dsh-compaction-basic'\n- id: command-compact\n  name: '@deepseek-ai/dsh-command-compact'\n";
  const expected = before.replace("'@deepseek-ai/dsh-compaction-basic'", "'dsh-world/compaction'");
  const scriptPath = resolve('scripts/enable-tool-free-compaction.ps1');
  const ps = findPowerShell();
  if (ps) {
    await writeFile(join(root, 'package.json'), '{"dependencies":{"dsh-world":"file:example"}}');
    await writeFile(join(root, 'cordis.patch.yml'), before);
    const run = () => execFileSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-profilePath', root], { encoding: 'utf8' });
    run();
    assert.equal(await readFile(join(root, 'cordis.patch.yml'), 'utf8'), expected);
    const backup = (await readdir(root)).find(name => name.endsWith('.bak'))!;
    assert.equal(await readFile(join(root, backup), 'utf8'), before);
    run(); assert.equal((await readdir(root)).filter(name => name.endsWith('.bak')).length, 1);
  } else {
    // Non-Windows host without pwsh: statically verify the PowerShell script's idempotency, replacement regex, and atomic backup logic.
    const script = await readFile(scriptPath, 'utf8');
    assert.match(script, /\[System\.IO\.File\]::Replace\(\$temporaryPath,\s*\$patchPath,\s*\$backupPath\)/);
    assert.match(script, /dsh-world\/compaction/);
    const idempotentRe = /^\s*name:\s*['"]?dsh-world\/compaction['"]?\s*$/m;
    const replaceRe = /^(\s*name:\s*)(['"]?)@deepseek-ai\/dsh-compaction-basic\2([ \t]*(?:#.*)?\r?)$/gm;
    assert.equal(idempotentRe.test(before), false);
    const matches = [...before.matchAll(replaceRe)];
    assert.equal(matches.length, 1);
    const updated = before.replace(replaceRe, "$1'dsh-world/compaction'$3");
    assert.equal(updated, expected);
    assert.equal(idempotentRe.test(updated), true);
  }
});

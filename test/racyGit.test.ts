import { statSync, utimesSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { afterCommand } from '../src/commands/after.js';
import { beforeCommand } from '../src/commands/before.js';
import { hashOptions, loadConfig, type Config } from '../src/core/config.js';
import { getRepo } from '../src/core/git.js';
import { mustHashContent } from '../src/core/snapshot.js';
import { cleanupAll, fakeIo, makeRepo, writeConfig, type TestRepo } from './helpers/tmpRepo.js';

afterEach(cleanupAll);

/**
 * Edits that git's stat cache cannot see: same size, same inode (writeFileSync truncates in
 * place) and the mtime put back to exactly what the index recorded. An unprivileged process
 * can't set ctime on macOS or Linux, so these only get past stat checks with
 * core.trustctime=false, which is what Windows gets anyway (ctime there is the creation
 * time). holdline hashes every file's content in that case, and whenever
 * snapshots.alwaysHashContent is on; both modes run the same cases.
 */
const T = Math.floor(Date.now() / 1000) - 3600; // whole seconds: no sub-second rounding

const ORIGINAL = 'module.exports = (a, b) => a + b;\n';
const EDITED = 'module.exports = (a, b) => a - b;\n'; // same length as ORIGINAL

interface Mode {
  name: string;
  trustctime: boolean;
  extra: Partial<Config>;
}
const MODES: Mode[] = [
  { name: 'core.trustctime=false (content hashing forced)', trustctime: false, extra: {} },
  { name: 'snapshots.alwaysHashContent', trustctime: true, extra: { snapshots: { alwaysHashContent: true } } },
];

function setup(mode: Mode): TestRepo {
  const t = makeRepo();
  if (!mode.trustctime) t.git('config', 'core.trustctime', 'false');
  t.write('.gitignore', '.holdline/\n');
  t.write('src/math.js', ORIGINAL);
  utimesSync(t.p('src/math.js'), T, T);
  t.commitAll('app');
  return t;
}

/** Rewrite a file to same-size content and restore its mtime: invisible to stat. */
function stealthEdit(t: TestRepo, rel: string, content: string): void {
  t.write(rel, content);
  utimesSync(t.p(rel), T, T);
}

function beforeRef(t: TestRepo): string {
  return t.refs().find((r) => r.endsWith('/before'))!;
}

async function filesFindings(t: TestRepo): Promise<string[]> {
  const report = await afterCommand(t.dir, {}, fakeIo());
  return report.reports.find((r) => r.probeId === 'files')!.findings.map((f) => f.title).sort();
}

describe.each(MODES)('stat-invisible edits: $name', (mode) => {
  it('records a file edited just before `before` snapshots, and reports a later change to it', async () => {
    const t = setup(mode);
    await writeConfig(t.dir, {}, mode.extra);
    stealthEdit(t, 'src/math.js', EDITED);

    await beforeCommand(t.dir, { task: 'x', yes: true }, fakeIo());
    expect(t.git('show', `${beforeRef(t)}:src/math.js`)).toBe(EDITED);

    // The agent puts the original back: a real change relative to the "before" snapshot.
    stealthEdit(t, 'src/math.js', ORIGINAL);
    expect(await filesFindings(t)).toEqual(['M src/math.js']);
  });

  it('reports a file edited just before `after`', async () => {
    const t = setup(mode);
    await writeConfig(t.dir, {}, mode.extra);
    await beforeCommand(t.dir, { task: 'x', yes: true }, fakeIo());
    expect(t.git('show', `${beforeRef(t)}:src/math.js`)).toBe(ORIGINAL);

    stealthEdit(t, 'src/math.js', EDITED);
    expect(await filesFindings(t)).toEqual(['M src/math.js']);
  });

  it('records a file a check edits while `before` is finishing as holdline output', async () => {
    const t = setup(mode);
    // A "build" that rewrites a tracked file to same-size content and restores its mtime.
    t.write(
      'build.js',
      `const fs = require('fs'); fs.writeFileSync('src/math.js', ${JSON.stringify(EDITED)}); fs.utimesSync('src/math.js', ${T}, ${T});\n`,
    );
    t.commitAll('build script');
    await writeConfig(t.dir, { build: `"${process.execPath}" build.js` }, mode.extra);

    const session = await beforeCommand(t.dir, { task: 'x', yes: true }, fakeIo());
    const edited = t.git('hash-object', 'src/math.js').trim();
    expect(t.read('src/math.js')).toBe(EDITED);
    expect(session.ownOutputs).toEqual({ 'src/math.js': edited });
  });
});

/** Seconds part of a file's mtime (git without nanosecond support compares only this). */
const sec = (file: string) => Math.floor(statSync(file).mtimeMs / 1000);

/** Wait until the wall clock enters a new second. */
async function nextSecond(): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === now) await new Promise((r) => setTimeout(r, 10));
}

describe('racy git with default settings (the CI failure)', () => {
  it('reports a same-size edit made in the same timestamp tick as the commit', async () => {
    // No utimes and no config changes, as in the CI run: the file is written and the index
    // records it in one second, a same-size edit lands in that same second, and `after` runs
    // in a later second (the CI run's checks took that long). The real index still marks the
    // entry as racy, but a copy of it with a fresh mtime doesn't.
    const t = makeRepo();
    await writeConfig(t.dir);
    t.write('.gitignore', '.holdline/\n');
    t.write('src/math.js', ORIGINAL);
    t.commitAll('app');
    await beforeCommand(t.dir, { task: 'x', yes: true }, fakeIo());
    const index = `${t.gitDir()}/index`;
    // `before` takes about a second on slow machines, so re-record the (unchanged) file in the
    // index at the start of a fresh second, the way `git commit` did in the CI run, then edit.
    // Retry until the write, the index write and the edit share a second.
    for (let attempt = 0; ; attempt++) {
      await nextSecond();
      t.write('src/math.js', ORIGINAL);
      t.git('add', 'src/math.js');
      t.write('src/math.js', EDITED);
      const written = sec(t.p('src/math.js'));
      const sameTick = sec(index) === written && Math.floor(Date.now() / 1000) === written;
      if (sameTick) break;
      if (attempt === 10) throw new Error('could not write and edit within one second');
    }
    await nextSecond();
    expect(await filesFindings(t)).toEqual(['M src/math.js']);
  });
});

describe('when content hashing is forced', () => {
  const windows = process.platform === 'win32';
  const forced = async (config: [string, string][], opts = {}) => {
    const t = makeRepo();
    for (const [k, v] of config) t.git('config', k, v);
    return mustHashContent(await getRepo(t.dir), opts);
  };

  it('trusts git\'s racy-git check with default settings (except on Windows)', async () => {
    expect(await forced([])).toBe(windows);
    expect(await forced([['core.trustctime', 'true'], ['core.checkStat', 'default'], ['core.ignoreStat', 'false']])).toBe(windows);
  });

  it('hashes everything when git looks at less of the stat data', async () => {
    expect(await forced([['core.trustctime', 'false']])).toBe(true);
    expect(await forced([['core.trustctime', 'off']])).toBe(true);
    expect(await forced([['core.checkStat', 'minimal']])).toBe(true);
    expect(await forced([['core.checkStat', 'MINIMAL']])).toBe(true);
    expect(await forced([['core.ignoreStat', 'true']])).toBe(true);
    expect(await forced([['core.ignoreStat', 'yes']])).toBe(true);
  });

  it('uses the last value git would use', async () => {
    const t = makeRepo();
    t.git('config', 'core.trustctime', 'false');
    t.git('config', '--add', 'core.trustctime', 'true');
    expect(await mustHashContent(await getRepo(t.dir))).toBe(windows);
  });

  it('hashes everything when snapshots.alwaysHashContent is on', async () => {
    expect(await forced([], { alwaysHashContent: true })).toBe(true);
    const t = makeRepo();
    await writeConfig(t.dir, {}, { snapshots: { alwaysHashContent: true } });
    expect(hashOptions(await loadConfig(t.dir))).toEqual({ alwaysHashContent: true });
    await writeConfig(t.dir);
    expect(hashOptions(await loadConfig(t.dir))).toEqual({ alwaysHashContent: false });
  });

  it('rejects a non-boolean snapshots.alwaysHashContent', async () => {
    const t = makeRepo();
    await writeConfig(t.dir, {}, { snapshots: { alwaysHashContent: 'yes' as never } });
    await expect(loadConfig(t.dir)).rejects.toThrow(/snapshots.alwaysHashContent must be true or false/);
  });
});

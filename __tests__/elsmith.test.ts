import {execFileSync} from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {installElsmith, checkProject} from '../src/elsmith';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'elsmith test-'));
});
afterEach(async () => {
  await rm(root, {recursive: true, force: true});
});

test.each(['snapshot', '../v0.2.0', 'v1.0', '0.2.0\n', '1.2.3/evil'])(
  'rejects version %j before download',
  async version => {
    const run = jest.fn();
    await expect(installElsmith(version, run, root)).rejects.toThrow(
      'elsmith-version'
    );
    expect(run).not.toHaveBeenCalled();
  }
);

test('builds the tagged source once and reuses the executable', async () => {
  const run = jest.fn(async (file: string, args: string[], cwd?: string) => {
    if (file === 'cargo') {
      expect(args).toEqual([
        'install',
        '--locked',
        '--path',
        join(cwd!, 'rust-elsmith-0.2.0'),
        '--root',
        join(cwd!, 'install')
      ]);
      const bin = join(cwd!, 'install', 'bin');
      await mkdir(bin, {recursive: true});
      await writeFile(join(bin, 'elsmith'), 'tool', {mode: 0o755});
    }
  });
  const tool = await installElsmith('v0.2.0', run, root);
  expect(run.mock.calls[0][1].at(-1)).toBe(
    'https://github.com/conao3/rust-elsmith/archive/refs/tags/v0.2.0.zip'
  );
  expect(await installElsmith('0.2.0', run, root)).toBe(tool);
  expect(run.mock.calls.map(call => call[0])).toEqual([
    'curl',
    'unzip',
    'cargo'
  ]);
  expect(await readFile(tool, 'utf8')).toBe('tool');
});

test('cleans staging and never caches an incomplete installation', async () => {
  const run = jest.fn(async () => {});
  await expect(installElsmith('0.2.0', run, root)).rejects.toThrow('ENOENT');
  expect(
    await readdir(
      join(root, 'setup-keg-elsmith', process.platform + '-' + process.arch)
    )
  ).toEqual([]);
});

test('concurrent installs share the first cached executable', async () => {
  let waiting = 0;
  let release = () => {};
  const bothBuilding = new Promise<void>(resolve => (release = resolve));
  const run = jest.fn(async (file: string, args: string[], cwd?: string) => {
    if (file !== 'cargo') return;
    const bin = join(cwd!, 'install', 'bin');
    await mkdir(bin, {recursive: true});
    await writeFile(join(bin, 'elsmith'), 'tool', {mode: 0o755});
    if (++waiting === 2) release();
    await bothBuilding;
  });
  const [first, second] = await Promise.all([
    installElsmith('0.2.0', run, root),
    installElsmith('0.2.0', run, root)
  ]);
  expect(second).toBe(first);
  expect(await readFile(first, 'utf8')).toBe('tool');
  expect(await readdir(join(first, '..', '..'))).toEqual(['v0.2.0']);
});

test('rejects an occupied cache entry without a valid executable', async () => {
  const run = jest.fn(async (file: string, args: string[], cwd?: string) => {
    if (file !== 'cargo') return;
    const bin = join(cwd!, 'install', 'bin');
    await mkdir(bin, {recursive: true});
    await writeFile(join(bin, 'elsmith'), 'tool', {mode: 0o755});
    await mkdir(join(cwd!, '..', 'v0.2.0'));
    await writeFile(join(cwd!, '..', 'v0.2.0', 'other'), '');
  });
  await expect(installElsmith('0.2.0', run, root)).rejects.toMatchObject({
    code: expect.stringMatching(/^(ENOTEMPTY|EEXIST)$/),
    syscall: 'rename'
  });
});

describe('project checks', () => {
  let tool: string;
  beforeEach(async () => {
    tool = join(root, 'elsmith');
    execFileSync('git', ['init', '-q'], {cwd: root});
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'a #.el'), '');
    await writeFile(join(root, 'b.el'), '');
    await symlink('b.el', join(root, 'link.el'));
    execFileSync('git', ['add', '.'], {cwd: root});
    await writeFile(join(root, 'untracked.el'), '');
  });

  test.each([0, 1])('collects every report on status %i', async status => {
    await writeFile(
      tool,
      `#!/usr/bin/env node
const args=process.argv.slice(2);
if(args.slice(0,3).join(' ')!=='check check-file --file'||args.slice(4).join(' ')!=='--fail-on warning') process.exit(252);
console.log(JSON.stringify({Diagnostics:[{Code:'unused-local',Severity:'warning',Message:'unused',Line:1,Character:3}]}));
process.exitCode=${status};
`,
      {mode: 0o755}
    );
    const {report, failed} = await checkProject(
      tool,
      ['--fail-on', 'warning'],
      root,
      root
    );
    expect(failed).toBe(status === 1);
    const sarif = JSON.parse(await readFile(report, 'utf8'));
    expect(sarif.version).toBe('2.1.0');
    const results = sarif.runs[0].results;
    expect(results).toHaveLength(2);
    expect(results[1]).toEqual({
      ruleId: 'unused-local',
      level: 'warning',
      message: {text: 'unused'},
      locations: [
        {
          physicalLocation: {
            artifactLocation: {uri: 'src/a%20%23.el'},
            region: {startLine: 2, startColumn: 4}
          }
        }
      ]
    });
  });

  test('skips tracked files missing from the worktree', async () => {
    await writeFile(
      tool,
      `#!/bin/sh
echo '{"Diagnostics":[{"Code":"c","Severity":"error","Message":"m","Line":0,"Character":0}]}'
`,
      {mode: 0o755}
    );
    await rm(join(root, 'b.el'));
    const {report} = await checkProject(tool, [], root, root);
    const {results} = JSON.parse(await readFile(report, 'utf8')).runs[0];
    expect(results).toHaveLength(1);
    expect(results[0].locations[0].physicalLocation.artifactLocation.uri).toBe(
      'src/a%20%23.el'
    );
  });

  test('keeps a missing elsmith executable fatal', async () => {
    await expect(checkProject(tool, [], root, root)).rejects.toMatchObject({
      code: 'ENOENT'
    });
  });

  test('propagates CLI failures and rejects malformed output', async () => {
    await writeFile(tool, '#!/bin/sh\nexit 254\n', {mode: 0o755});
    await expect(checkProject(tool, [], root, root)).rejects.toMatchObject({
      code: 254
    });
    await writeFile(tool, "#!/bin/sh\necho '{}'\n");
    await expect(checkProject(tool, [], root, root)).rejects.toThrow(
      'Invalid elsmith report'
    );
  });
});

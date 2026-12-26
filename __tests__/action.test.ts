import {execFileSync, spawnSync} from 'node:child_process';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  mkdirSync
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildSync} from 'esbuild';

const root = mkdtempSync(join(tmpdir(), 'setup-keg-action-'));
const main = join(root, 'index.js');

beforeAll(() => {
  buildSync({
    entryPoints: ['src/main.ts'],
    bundle: true,
    platform: 'node',
    outfile: main
  });
  writeFileSync(join(root, 'curl'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  writeFileSync(
    join(root, 'unzip'),
    `#!/bin/sh
set -e
bin="$4/keg.el-master/bin"
mkdir -p "$bin"
printf '#!/bin/sh\\nexit 0\\n' > "$bin/keg"
chmod +x "$bin/keg"
`,
    {mode: 0o755}
  );
});
afterAll(() => rmSync(root, {recursive: true, force: true}));

test.each(['default', 'install', 'check'])(
  'action outputs in %s mode',
  mode => {
    const home = mkdtempSync(join(root, 'home-'));
    execFileSync('git', ['init', '-q'], {cwd: home});
    writeFileSync(join(home, 'sample.el'), '');
    execFileSync('git', ['add', 'sample.el'], {cwd: home});
    const output = join(home, 'output');
    const paths = join(home, 'paths');
    writeFileSync(output, '');
    writeFileSync(paths, '');
    const bin = join(
      home,
      'setup-keg-elsmith',
      process.platform + '-' + process.arch,
      'v0.2.0'
    );
    if (mode !== 'default') {
      mkdirSync(bin, {recursive: true});
      writeFileSync(
        join(bin, 'elsmith'),
        `#!/bin/sh
echo '{"Diagnostics":[]}'
`,
        {
          mode: 0o755
        }
      );
    }
    const child = spawnSync(process.execPath, [main], {
      cwd: home,
      encoding: 'utf8',
      env: {
        PATH: root + ':' + process.env.PATH,
        HOME: home,
        RUNNER_TOOL_CACHE: home,
        RUNNER_TEMP: home,
        GITHUB_OUTPUT: output,
        GITHUB_PATH: paths,
        'INPUT_RUN-ELSMITH': String(mode === 'check'),
        'INPUT_ELSMITH-VERSION': mode === 'install' ? 'v0.2.0' : ''
      }
    });
    if (child.status !== 0) throw new Error(child.stdout + child.stderr);
    const outputs = readFileSync(output, 'utf8');
    expect(outputs).toContain(join(home, '.keg', 'bin', 'keg'));
    expect(outputs.includes('elsmith-path')).toBe(mode !== 'default');
    expect(readFileSync(paths, 'utf8').includes(bin)).toBe(mode !== 'default');
    expect(outputs.includes('elsmith-sarif')).toBe(mode === 'check');
  }
);

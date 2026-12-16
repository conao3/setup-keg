import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import {installKeg, resolveInstall} from '../src/install';

describe('resolveInstall', () => {
  test('defaults to the snapshot in the existing home directory location', () => {
    const home = path.resolve('home');
    expect(resolveInstall('', '', home)).toEqual({
      version: 'snapshot',
      installPath: path.join(home, '.keg')
    });
  });

  test.each(['0.8.4', 'v0.8.4', '0.8.4-rc.1+ci.2'])(
    'selects release %s and accepts an absolute path with spaces',
    version => {
      const installPath = path.resolve('path with spaces', 'keg');
      expect(resolveInstall(version, installPath, '')).toEqual({
        version: version.replace(/^v/u, ''),
        installPath
      });
    }
  );

  test.each(['latest', '0.8', 'master', '1:2:3', 'v'])(
    'rejects unsupported version %s',
    version => {
      expect(() => resolveInstall(version, path.resolve('keg'), '')).toThrow(
        'version must be snapshot or a release'
      );
    }
  );

  test.each([
    'relative',
    path.parse(path.resolve('keg')).root,
    path.resolve('line\nbreak')
  ])('rejects an unsupported install path', installPath => {
    expect(() => resolveInstall('snapshot', installPath, '')).toThrow(
      'install-path must'
    );
  });
});

describe('installKeg', () => {
  let directory: string;
  let installPath: string;
  const warn = jest.fn();

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'setup-keg-test-'));
    installPath = path.join(directory, 'custom keg');
  });

  afterEach(async () => {
    await rm(directory, {recursive: true, force: true});
  });

  function mockRunner(
    archiveFolder: string,
    mode:
      | 'ok'
      | 'download'
      | 'unzip'
      | 'version'
      | 'symlink'
      | 'non-executable' = 'ok'
  ) {
    return jest.fn(async (file: string, args: string[]) => {
      if (file === 'curl') {
        const output = args[args.indexOf('--output') + 1];
        await writeFile(output, 'fixture download');
        if (mode === 'download') throw new Error('curl exited with code 22');
      } else if (file === 'unzip') {
        if (mode === 'unzip') throw new Error('unzip exited with code 9');
        const bin = path.join(args[3], archiveFolder, 'bin');
        await mkdir(bin, {recursive: true});
        const executable = path.join(bin, 'keg');
        if (mode === 'symlink') {
          await symlink('missing', executable);
        } else {
          await writeFile(executable, 'fixture Keg');
          await chmod(executable, mode === 'non-executable' ? 0o600 : 0o700);
        }
      } else {
        expect(path.basename(file)).toBe('keg');
        expect(args).toEqual(['version']);
        expect(await readdir(directory)).not.toContain(
          path.basename(installPath)
        );
        expect(await readFile(file, 'utf8')).toBe('fixture Keg');
        if (mode === 'version') throw new Error('the launcher failed');
      }
    });
  }

  test.each([
    ['snapshot', 'master', 'heads/master'],
    ['0.8.4', '0.8.4', 'tags/v0.8.4'],
    ['0.8.4-rc.1+ci.2', '0.8.4-rc.1+ci.2', 'tags/v0.8.4-rc.1%2Bci.2']
  ])(
    'installs %s after verifying its staged executable',
    async (version, folder, ref) => {
      const run = mockRunner('keg.el-' + folder);
      const executable = await installKeg({version, installPath}, run, warn);
      const expected = path.join(installPath, 'bin', 'keg');
      expect(executable).toBe(expected);
      expect(await readFile(expected, 'utf8')).toBe('fixture Keg');
      expect(run.mock.calls.map(([file]) => path.basename(file))).toEqual([
        'curl',
        'unzip',
        'keg'
      ]);
      const downloadArgs = run.mock.calls[0][1];
      expect(downloadArgs).toContain('--fail');
      expect(downloadArgs).toContain('--retry');
      expect(downloadArgs.at(-1)).toBe(
        'https://github.com/conao3/keg.el/archive/refs/' + ref + '.zip'
      );
      expect(await readdir(directory)).toEqual(['custom keg']);
      expect(warn).not.toHaveBeenCalled();
    }
  );

  test('leaves an existing installation untouched without downloading', async () => {
    await mkdir(installPath);
    const existing = path.join(installPath, 'owned');
    await writeFile(existing, 'keep me');
    const run = mockRunner('keg.el-master');
    await expect(
      installKeg({version: 'snapshot', installPath}, run, warn)
    ).rejects.toThrow('install path already exists');
    expect(run).not.toHaveBeenCalled();
    expect(await readFile(existing, 'utf8')).toBe('keep me');
  });

  test('does not replace a dangling install symlink', async () => {
    await symlink('missing', installPath);
    const run = mockRunner('keg.el-master');
    await expect(
      installKeg({version: 'snapshot', installPath}, run, warn)
    ).rejects.toThrow('install path already exists');
    expect(run).not.toHaveBeenCalled();
  });

  test.each([
    ['download', 'Failed to download Keg snapshot', 1],
    ['unzip', 'Failed to extract Keg snapshot', 2],
    ['symlink', 'Failed to extract Keg snapshot', 2],
    ['non-executable', 'Failed to extract Keg snapshot', 2],
    ['version', 'Keg version check failed', 3]
  ] as const)('cleans staging on %s failure', async (mode, message, count) => {
    const run = mockRunner('keg.el-master', mode);
    await expect(
      installKeg({version: 'snapshot', installPath}, run, warn)
    ).rejects.toThrow(message);
    expect(run).toHaveBeenCalledTimes(count);
    expect(await readdir(directory)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  test('rejects an archive missing the expected top-level directory', async () => {
    const run = mockRunner('unrelated-tree');
    await expect(
      installKeg({version: 'snapshot', installPath}, run, warn)
    ).rejects.toThrow('Failed to extract Keg snapshot');
    expect(await readdir(directory)).toEqual([]);
  });
});

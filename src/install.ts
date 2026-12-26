import {constants} from 'node:fs';
import {access, lstat, mkdtemp, rename, rm} from 'node:fs/promises';
import * as path from 'node:path';

export type RunCommand = (
  file: string,
  args: string[],
  cwd?: string
) => Promise<void>;

export interface InstallOptions {
  version: string;
  installPath: string;
}

const archiveBase = 'https://github.com/conao3/keg.el/archive/refs';
export const releaseVersion =
  /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/;

export function resolveInstall(
  version: string,
  installPath: string,
  home: string
): InstallOptions {
  const destination = installPath || path.join(home, '.keg');
  if (!path.isAbsolute(destination) || /[\x00-\x1f\x7f]/u.test(destination)) {
    throw new Error(
      'install-path must be an absolute path without control characters.'
    );
  }
  const normalized = path.resolve(destination);
  if (normalized === path.parse(normalized).root) {
    throw new Error('install-path must not be the filesystem root.');
  }

  if (!version || version === 'snapshot') {
    return {version: 'snapshot', installPath: normalized};
  }
  const match = releaseVersion.exec(version);
  if (!match || match[0] !== version || version.length > 80) {
    throw new Error(
      'version must be snapshot or a release such as 0.8.4 or v0.8.4.'
    );
  }
  return {version: match[1], installPath: normalized};
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function requireMissing(destination: string): Promise<void> {
  try {
    await lstat(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error(
    'Keg install path already exists: ' +
      destination +
      '. Choose a new install-path or remove the existing installation first.'
  );
}

export async function download(
  run: RunCommand,
  archive: string,
  url: string
): Promise<void> {
  await run('curl', [
    '-q',
    '--fail',
    '--location',
    '--silent',
    '--show-error',
    '--proto',
    '=https',
    '--proto-redir',
    '=https',
    '--retry',
    '2',
    '--connect-timeout',
    '15',
    '--max-time',
    '120',
    '--output',
    archive,
    url
  ]);
}

export async function installKeg(
  options: InstallOptions,
  run: RunCommand,
  warn: (message: string) => void
): Promise<string> {
  const {version, installPath} = options;
  const snapshot = version === 'snapshot';
  const archiveRef = snapshot
    ? 'heads/master'
    : 'tags/v' + encodeURIComponent(version);
  const parent = path.dirname(installPath);

  // Keep download and extraction private and on the destination filesystem.
  // Never extract into, or merge files with, an existing installation.
  await requireMissing(installPath);
  const staging = await mkdtemp(path.join(parent, '.setup-keg-'));
  try {
    const archive = path.join(staging, 'keg.zip');
    try {
      await download(run, archive, archiveBase + '/' + archiveRef + '.zip');
    } catch (error) {
      throw new Error(
        'Failed to download Keg ' + version + ': ' + errorMessage(error)
      );
    }

    const extracted = path.join(
      staging,
      'keg.el-' + (snapshot ? 'master' : version)
    );
    const bin = path.join(extracted, 'bin');
    const executable = path.join(bin, 'keg');
    try {
      await run('unzip', ['-q', archive, '-d', staging]);
      if (
        !(await lstat(extracted)).isDirectory() ||
        !(await lstat(bin)).isDirectory() ||
        !(await lstat(executable)).isFile()
      ) {
        throw new Error('expected a regular bin/keg file in the archive');
      }
      await access(executable, constants.X_OK);
    } catch (error) {
      throw new Error(
        'Failed to extract Keg ' + version + ': ' + errorMessage(error)
      );
    }

    try {
      await run(executable, ['version']);
    } catch (error) {
      throw new Error('Keg version check failed: ' + errorMessage(error));
    }

    await requireMissing(installPath);
    await rename(extracted, installPath);
    return path.join(installPath, 'bin', 'keg');
  } finally {
    await rm(staging, {recursive: true, force: true}).catch(error => {
      warn('Could not clean up Keg staging files: ' + errorMessage(error));
    });
  }
}

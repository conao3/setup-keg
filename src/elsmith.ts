import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile
} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import * as path from 'node:path';
import {promisify} from 'node:util';
import {download, releaseVersion, RunCommand} from './install';

const execute = promisify(execFile);
const buffer = {maxBuffer: 64 * 1024 * 1024};

async function verify(file: string): Promise<void> {
  if (!(await lstat(file)).isFile())
    throw new Error('Expected a regular elsmith executable');
  await access(file, constants.X_OK);
}

export async function installElsmith(
  version: string,
  run: RunCommand,
  cache = process.env.RUNNER_TOOL_CACHE ||
    process.env.RUNNER_TEMP ||
    path.join(homedir(), '.cache')
): Promise<string> {
  const match = releaseVersion.exec(version);
  if (!match || version.length > 80)
    throw new Error('elsmith-version must be a release such as v0.2.0');
  const tag = 'v' + match[1];
  const root = path.resolve(
    cache,
    'setup-keg-elsmith',
    process.platform + '-' + process.arch
  );
  const destination = path.join(root, tag);
  const executable = path.join(destination, 'elsmith');
  try {
    await verify(executable);
    return executable;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  await mkdir(root, {recursive: true});
  const staging = await mkdtemp(path.join(root, '.build-'));
  try {
    const zip = path.join(staging, 'source.zip');
    await download(
      run,
      zip,
      'https://github.com/conao3/rust-elsmith/archive/refs/tags/' +
        encodeURIComponent(tag) +
        '.zip'
    );
    await run('unzip', ['-q', zip, '-d', staging]);
    const source = path.join(staging, 'rust-elsmith-' + match[1]);
    const output = path.join(staging, 'install');
    // Run outside the checked-out project so its Cargo configuration is ignored.
    await run(
      'cargo',
      ['install', '--locked', '--path', source, '--root', output],
      staging
    );
    const bin = path.join(output, 'bin');
    await verify(path.join(bin, 'elsmith'));
    try {
      await rename(bin, destination);
    } catch (error) {
      const {code} = error as NodeJS.ErrnoException;
      if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
      // Another job cached this release first; use its executable if valid.
      await verify(executable).catch(() => {
        throw error;
      });
    }
    return executable;
  } finally {
    await rm(staging, {recursive: true, force: true});
  }
}

interface Diagnostic {
  Code: string;
  Severity: 'warning' | 'error';
  Message: string;
  Line: number;
  Character: number;
}

function result(file: string, item: Diagnostic) {
  if (
    !Number.isInteger(item.Line) ||
    item.Line < 0 ||
    !Number.isInteger(item.Character) ||
    item.Character < 0 ||
    !['warning', 'error'].includes(item.Severity) ||
    typeof item.Code !== 'string' ||
    typeof item.Message !== 'string'
  )
    throw new Error('Invalid elsmith diagnostic for ' + file);
  return {
    ruleId: item.Code,
    level: item.Severity,
    message: {text: item.Message},
    locations: [
      {
        physicalLocation: {
          artifactLocation: {
            uri: file.split('/').map(encodeURIComponent).join('/')
          },
          region: {startLine: item.Line + 1, startColumn: item.Character + 1}
        }
      }
    ]
  };
}

export async function checkProject(
  tool: string,
  args: string[],
  cwd = process.cwd(),
  temp = process.env.RUNNER_TEMP || tmpdir()
) {
  const {stdout} = await execute('git', ['ls-files', '-z', '--', '*.el'], {
    cwd,
    ...buffer
  });
  const results = [];
  let failed = false;
  for (const file of stdout.split('\0').filter(Boolean)) {
    const absolute = path.resolve(cwd, file);
    // Sparse checkouts and deletions leave tracked files out of the worktree.
    const stats = await lstat(absolute).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!stats?.isFile()) continue;
    const report = await execute(
      tool,
      ['check', 'check-file', '--file', absolute, ...args],
      {cwd, ...buffer}
    ).catch(error => {
      // --fail-on returns a complete JSON report even on exit 1.
      if (error.code !== 1) throw error;
      failed = true;
      return {stdout: error.stdout as string};
    });
    const diagnostics = JSON.parse(report.stdout).Diagnostics;
    if (!Array.isArray(diagnostics))
      throw new Error('Invalid elsmith report for ' + file);
    for (const diagnostic of diagnostics)
      results.push(result(file, diagnostic));
  }
  const directory = await mkdtemp(path.join(temp, 'setup-keg-'));
  const report = path.join(directory, 'elsmith.sarif');
  await writeFile(
    report,
    JSON.stringify({
      version: '2.1.0',
      runs: [
        {
          tool: {driver: {name: 'elsmith'}},
          columnKind: 'utf16CodeUnits',
          results
        }
      ]
    })
  );
  return {report, failed};
}

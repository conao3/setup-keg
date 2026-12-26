import * as core from '@actions/core';
import {spawn} from 'node:child_process';
import {homedir} from 'node:os';
import {dirname} from 'node:path';
import {installElsmith, checkProject} from './elsmith';
import {errorMessage, installKeg, resolveInstall} from './install';

function runCommand(file: string, args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {stdio: 'inherit', cwd});
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            file +
              (signal
                ? ' was terminated by ' + signal
                : ' exited with code ' + code)
          )
        );
    });
  });
}

async function run(): Promise<void> {
  const options = resolveInstall(
    core.getInput('version'),
    core.getInput('install-path'),
    homedir()
  );

  core.startGroup('Install Keg ' + options.version);
  try {
    const executable = await installKeg(options, runCommand, core.warning);
    core.addPath(dirname(executable));
    core.setOutput('keg-path', executable);
  } finally {
    core.endGroup();
  }
  const version = core.getInput('elsmith-version');
  const check =
    core.getInput('run-elsmith') && core.getBooleanInput('run-elsmith');
  if (!version && !check) return;

  const tool = await installElsmith(version || '0.2.0', runCommand);
  core.addPath(dirname(tool));
  core.setOutput('elsmith-path', tool);
  if (check) {
    const args = core.getInput('elsmith-args').split(/\s+/u).filter(Boolean);
    const {report, failed} = await checkProject(tool, args);
    core.setOutput('elsmith-sarif', report);
    if (failed)
      core.setFailed('elsmith findings reached the configured threshold.');
  }
}

void run().catch(error => core.setFailed(errorMessage(error)));

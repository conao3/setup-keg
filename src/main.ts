import * as core from '@actions/core';
import {spawn} from 'node:child_process';
import {homedir} from 'node:os';
import {dirname} from 'node:path';
import {errorMessage, installKeg, resolveInstall} from './install';

function runCommand(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {stdio: 'inherit'});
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
}

void run().catch(error => core.setFailed(errorMessage(error)));

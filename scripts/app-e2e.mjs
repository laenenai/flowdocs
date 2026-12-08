#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {ROOT, startAppStack, stopAll} from './app-stack.mjs';
import {runAppTwoTabSync} from './app-two-tab-sync.mjs';

const keyDir = path.join(ROOT, '.e2e');
const signingKeyFile = path.join(
  keyDir,
  `flowdoc-app-${process.pid}-signing-key.pem`,
);

fs.mkdirSync(keyDir, {recursive: true});
fs.rmSync(signingKeyFile, {force: true});

let stack;
try {
  stack = await startAppStack({
    FLOWDOC_TOKEN_TTL: '90s',
    BFF_SIGNING_KEY_FILE: signingKeyFile,
    BFF_ALLOW_EPHEMERAL_KEY: 'true',
  });

  await runAppTwoTabSync({
    appUrl: 'http://localhost:5173',
    proveRefresh: true,
    restartBff: async () => {
      await stack.stopBff();
      fs.rmSync(signingKeyFile, {force: true});
      await stack.startBff();
      if (!fs.existsSync(signingKeyFile)) {
        throw new Error(`The restarted BFF did not create a new signing key at ${signingKeyFile}`);
      }
    },
  });
  console.log('app e2e: all checks passed');
} catch (error) {
  process.exitCode = 1;
  console.error(`app e2e: failed — ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await stopAll();
  fs.rmSync(signingKeyFile, {force: true});
}

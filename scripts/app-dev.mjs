#!/usr/bin/env node
import process from 'node:process';

import {startAppStack, stopAll} from './app-stack.mjs';

try {
  let unexpectedExit;
  const failed = new Promise((_, reject) => {
    unexpectedExit = reject;
  });
  // The rejection is observed below after startup; attaching a handler now
  // also prevents an early process warning.
  failed.catch(() => {});

  const stack = await startAppStack({}, {onUnexpectedExit: unexpectedExit});
  console.log('\nFlowDoc real app is running.');
  console.log(`App:   ${stack.appUrl}`);
  console.log('Dex:   http://localhost:5556/dex');
  console.log('Login: demo@flowdoc.local / flowdoc-demo');
  console.log('Press Ctrl+C to stop the Node API, Go BFF, and Vite (Dex stays up).');

  await failed;
} catch (error) {
  await stopAll();
  console.error(`app:dev failed — ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

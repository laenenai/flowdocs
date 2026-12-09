#!/usr/bin/env node
import process from 'node:process';

import pg from 'pg';

const [command, ...extra] = process.argv.slice(2);
const databaseURL = process.env.APP_DATABASE_URL;
if (!['ensure', 'drop'].includes(command) || !databaseURL || extra.length > 0) {
  console.error('Usage: APP_DATABASE_URL=<url> node scripts/app-db.mjs ensure|drop');
  process.exit(2);
}

let adminURL;
let databaseName;
try {
  adminURL = new URL(databaseURL);
  databaseName = adminURL.pathname.slice(1);
  if (!/^[A-Za-z0-9_]+$/.test(databaseName)) {
    throw new Error('database name must match /^[A-Za-z0-9_]+$/');
  }
  adminURL.pathname = '/postgres';
} catch (error) {
  console.error(`Invalid database URL: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}

const client = new pg.Client({connectionString: adminURL.toString()});
try {
  await client.connect();
  const result = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [databaseName]);
  const exists = result.rowCount > 0;
  if (command === 'ensure' && !exists) {
    try {
      await client.query(`CREATE DATABASE "${databaseName}"`);
    } catch (error) {
      if (error?.code !== '42P04') throw error;
    }
  }
  if (command === 'drop' && exists) {
    try {
      await client.query(`DROP DATABASE "${databaseName}"`);
    } catch (error) {
      if (error?.code !== '3D000') throw error;
    }
  }
} catch (error) {
  console.error(`app-db ${command} failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await client.end();
}

import {randomUUID} from 'node:crypto';

import type {Actor} from './auth-types.js';
import {pool} from './db-pool.js';

export async function createPdfDocument(input: {
  title: string;
  actor: Actor;
  bucket: string;
}): Promise<{id: string; title: string}> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO documents
       (id, bucket, key, title, state, created_by, created_by_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      input.bucket,
      `pdf/${id}`,
      input.title,
      Buffer.alloc(0),
      input.actor.id,
      input.actor.name,
    ],
  );
  return {id, title: input.title};
}

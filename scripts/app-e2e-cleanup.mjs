// Run every teardown step even when an earlier step fails. The returned
// rejection retains normal nested-finally semantics for the caller.
export async function cleanupAppE2E({stop, dropDatabase, removeSigningKey}) {
  try {
    await stop();
  } finally {
    try {
      await dropDatabase();
    } finally {
      removeSigningKey();
    }
  }
}

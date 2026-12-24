import { runMigrations } from '../../../apps/server/src/db/migrate';
import { pool } from '../../../apps/server/src/db/client';

runMigrations()
  .then((applied) => {
    console.log('MIGRATIONS_OK', applied.length);
  })
  .catch((err) => {
    console.error('MIGRATIONS_FAIL', err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());

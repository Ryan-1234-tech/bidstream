import { migrate } from './migrate.js';
import { closeDb } from './db.js';
await migrate();
await closeDb();

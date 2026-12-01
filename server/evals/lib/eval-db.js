import { Sequelize } from 'sequelize';
import { env } from '../../src/config/env.js';

/*
 * The isolated eval database.
 *
 * Every run gets a fresh, known ledger: a separate database (EVAL_DB_NAME, default
 * `expense_eval`) in the same Postgres, migrated like the app's, with the default accounts and
 * categories and the deterministic sample ledger for a pinned "today". Your real data in DB_NAME
 * is never read or written.
 *
 * Must run before anything imports the app's models: models/sequelize.js and agent/db.js read
 * env.db.name when they first connect, so this switches `env.db.name` first and only then loads
 * them (dynamic imports). It verifies the switch took effect before resetting anything.
 */

export const EVAL_DB_NAME = process.env.EVAL_DB_NAME || 'expense_eval';

function assertSafeName(name) {
  if (!/^[a-z0-9_]+_eval$/.test(name)) {
    throw new Error(`EVAL_DB_NAME must be lowercase letters/digits/underscores ending in "_eval" (got "${name}"). It is wiped on every run.`);
  }
  if (name === env.db.name) throw new Error(`EVAL_DB_NAME must differ from DB_NAME ("${env.db.name}").`);
}

async function createDatabaseIfMissing(name) {
  const admin = new Sequelize('postgres', env.db.user, env.db.password, {
    host: env.db.host, port: env.db.port, dialect: 'postgres', logging: false,
  });
  try {
    const [rows] = await admin.query('SELECT 1 FROM pg_database WHERE datname = :name', { replacements: { name } });
    if (!rows.length) await admin.query(`CREATE DATABASE "${name}"`); // name is validated above
  } catch (err) {
    throw new Error(`Could not reach or create the eval database "${name}" on ${env.db.host}:${env.db.port} ` +
      `(${err.message}). Is Postgres running (docker compose up -d postgres), and can ${env.db.user} CREATE DATABASE?`);
  } finally {
    await admin.close();
  }
}

/**
 * Create / migrate / reset the eval DB and load the pinned ledger.
 * @param {{ now: Date }} opts
 * @returns {Promise<{ ledger: object, accounts: object[], close: () => Promise<void> }>}
 */
export async function prepareEvalDb({ now }) {
  assertSafeName(EVAL_DB_NAME);
  await createDatabaseIfMissing(EVAL_DB_NAME);
  env.db.name = EVAL_DB_NAME;

  const { default: sequelize, Account } = await import('../../src/models/index.js');
  const { initDB } = await import('../../src/config/database.js');
  const { buildSampleLedger, insertSampleLedger } = await import('../../src/db/seed-sample.js');
  const { closeAgentDb } = await import('../../src/agent/db.js');

  const [{ db }] = await sequelize.query('SELECT current_database() AS db', { type: 'SELECT' });
  if (db !== EVAL_DB_NAME || sequelize.config.database !== EVAL_DB_NAME) {
    throw new Error(`Refusing to reset "${db}": the app connection is not on the eval database. ` +
      'Make sure nothing imports the app models before prepareEvalDb().');
  }

  await initDB(); // migrations, agent role login, default accounts and categories
  await sequelize.query('TRUNCATE expenses, accounts, categories RESTART IDENTITY CASCADE');
  await initDB(); // re-seed the defaults from config and warm the caches with the new ids

  const ledger = buildSampleLedger({ now, timezone: env.timezone });
  await sequelize.transaction((transaction) => insertSampleLedger(ledger, transaction));
  const accounts = await Account.findAll({ raw: true });

  return {
    ledger,
    accounts,
    close: async () => { await Promise.all([closeAgentDb(), sequelize.close()]); },
  };
}

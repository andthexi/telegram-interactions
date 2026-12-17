import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

const roots: string[] = [];

const spawnMain = (root: string): Promise<{ code: number | null; stdout: string; stderr: string }> => {
  const databasePath = join(root, 'interactions.db');
  const socketPath = join(root, 'control.sock');
  const childEnvironment = {
    PATH: process.env.PATH,
    TELEGRAM_INTERACTIONS_BOT_TOKEN: 'synthetic-fixture-token',
    TELEGRAM_INTERACTIONS_DATABASE_PATH: databasePath,
    TELEGRAM_INTERACTIONS_SOCKET_PATH: socketPath,
    TELEGRAM_INTERACTIONS_DEFAULT_CHAT_ID: '-100',
    TELEGRAM_INTERACTIONS_DEFAULT_OPERATOR_USER_ID: '42',
    TELEGRAM_INTERACTIONS_DELIVERY_INTERVAL_MS: '100',
  };
  const childSource = `
    const { main } = await import('./src/main.ts');
    const { stat } = await import('node:fs/promises');
    const exists = async (path) => { try { await stat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };
    const bot = {
      api: { answerCallbackQuery: async () => undefined, editMessageText: async () => undefined, editMessageReplyMarkup: async () => undefined, sendMessage: async () => undefined },
      on() {},
      start() { return new Promise((resolve, reject) => setTimeout(() => reject(new Error('child poller failed')), 80)); },
      async stop() {},
    };
    main({ createBot: () => ({ bot, transport: { sendMessage: async () => ({ messageId: 1, chatId: -100, threadId: null }) } }) }).finally(async () => {
      process.stdout.write(JSON.stringify({ controlExists: await exists(${JSON.stringify(socketPath)}) }) + '\\n');
    });
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childSource], {
    cwd: process.cwd(),
    env: childEnvironment,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('main lifetime', () => {
  it('exits nonzero through the exported main path after real composition cleanup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'telegram-main-'));
    roots.push(root);
    const result = await spawnMain(root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('child poller failed');
    expect(JSON.parse(result.stdout.trim())).toEqual({ controlExists: false });
    await expect(stat(join(root, 'control.sock'))).rejects.toMatchObject({ code: 'ENOENT' });
    const database = new Database(join(root, 'interactions.db'), { readonly: true });
    const integrity = database.pragma('integrity_check', { simple: true });
    database.close();
    console.info('main process evidence', JSON.stringify({
      exitCode: result.code,
      stdout: result.stdout.trim(),
      stderr: result.stderr.trim(),
      controlSocketAbsent: true,
      databaseIntegrity: integrity,
    }));
    expect(integrity).toBe('ok');
    await expect(readFile(join(root, 'interactions.db'))).resolves.toBeTruthy();
  });
});

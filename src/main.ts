import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Bot } from 'grammy';

import { loadRuntimeConfig } from './config.js';
import { createInteractionApplication } from './application.js';
import { GrammyTransport } from './telegram.js';
import type { RuntimeBot } from './runtime.js';
import type { TelegramTransport } from './telegram.js';

export interface MainDependencies {
  createBot?: (token: string) => { bot: RuntimeBot; transport: TelegramTransport };
}

export async function main(dependencies: MainDependencies = {}): Promise<void> {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const config = loadRuntimeConfig(process.env, repositoryRoot);
  const external = dependencies.createBot?.(config.token) ?? (() => {
    const bot = new Bot(config.token);
    return { bot: bot as unknown as RuntimeBot, transport: new GrammyTransport(bot.api) };
  })();
  const application = createInteractionApplication(config, external);
  const shutdownOnSignal = (): void => {
    void application.shutdown().catch((error: unknown) => {
      writeError(error);
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', shutdownOnSignal);
  process.once('SIGTERM', shutdownOnSignal);

  try {
    await application.runtime.start().catch(async (startError: unknown) => {
      await application.finished;
      throw startError;
    });
    await application.finished;
  } catch (error) {
    writeError(error);
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', shutdownOnSignal);
    process.off('SIGTERM', shutdownOnSignal);
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  void main();
}

function writeError(error: unknown): void {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
}

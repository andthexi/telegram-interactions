import type { RuntimeConfig } from './config.js';
import { ResultLifecycle } from './lifecycle.js';
import { InteractionService } from './service.js';
import { InteractionStore } from './store.js';
import { InteractionRuntime } from './runtime.js';
import type { RuntimeBot } from './runtime.js';
import type { TelegramTransport } from './telegram.js';
import { TelegramDelivery } from './telegram.js';

export interface ApplicationDependencies {
  bot: RuntimeBot;
  transport: TelegramTransport;
  store?: InteractionStore;
}

export interface InteractionApplication {
  readonly store: InteractionStore;
  readonly runtime: InteractionRuntime;
  readonly finished: Promise<void>;
  shutdown(): Promise<void>;
}

/** Compose the standalone service without reading credentials or starting any external poller. */
export function createInteractionApplication(
  config: RuntimeConfig,
  dependencies: ApplicationDependencies,
): InteractionApplication {
  const store = dependencies.store ?? new InteractionStore(config.databasePath);
  const runtime = new InteractionRuntime({
    bot: dependencies.bot,
    store,
    service: new InteractionService(store, {
      defaultDestination: config.defaultDestination,
      defaultAllowedUserId: config.defaultAllowedUserId,
    }),
    lifecycle: new ResultLifecycle(store),
    delivery: new TelegramDelivery(store, dependencies.transport),
    socketPath: config.socketPath,
    deliveryIntervalMs: config.deliveryIntervalMs,
  });
  let shutdown: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (shutdown !== undefined) return shutdown;
    shutdown = (async (): Promise<void> => {
      const failures: unknown[] = [];
      try {
        await runtime.stop();
      } catch (error) {
        failures.push(error);
      }
      try {
        store.close();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'application shutdown failed');
    })();
    return shutdown;
  };
  const finished = runtime.finished.then(
    () => close(),
    async (error: unknown) => {
      try {
        await close();
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'application failed and cleanup also failed',
          { cause: error },
        );
      }
      throw error;
    },
  );
  void finished.catch(() => undefined);
  return { store, runtime, finished, shutdown: close };
}

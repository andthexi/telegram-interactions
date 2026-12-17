import { GrammyError, HttpError, InlineKeyboard } from 'grammy';

import type { ResultLifecycle } from './lifecycle.js';
import type { InteractionService } from './service.js';
import type { InteractionStore, PendingDeliverySelection } from './store.js';
import { PendingReceiptPersistenceError, RecordedDeliveryOutcome } from './telegram.js';
import type { TelegramDelivery } from './telegram.js';
import type { RenderedMessage } from './telegram.js';
import { UnixSocketServer } from './socket-api.js';
import { SchemaValidationError } from './schemas.js';
import { StaleCallback, UnauthorizedContext } from './store.js';

type CallbackApi = {
  answerCallbackQuery: (id: string, options?: { text?: string }) => Promise<unknown>;
  editMessageText: (chatId: number, messageId: number, text: string, options?: Record<string, unknown>) => Promise<unknown>;
  editMessageReplyMarkup: (chatId: number, messageId: number, options?: Record<string, unknown>) => Promise<unknown>;
  sendMessage: (chatId: number, text: string, options?: Record<string, unknown>) => Promise<unknown>;
};

export interface RuntimeContext {
  callbackQuery?: {
    id: string;
    data?: string;
    from?: { id: number };
    message?: {
      chat: { id: number };
      message_id: number;
      message_thread_id?: number;
    };
  };
  message?: {
    text?: string;
    message_id: number;
    message_thread_id?: number;
    chat: { id: number };
    from?: { id: number };
    reply_to_message?: { message_id: number };
  };
}

export interface RuntimeBot {
  readonly api: CallbackApi;
  on(filter: string, handler: (context: RuntimeContext) => Promise<void>): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface InteractionRuntimeOptions {
  bot: RuntimeBot;
  store: InteractionStore;
  service: InteractionService;
  lifecycle: ResultLifecycle;
  delivery: TelegramDelivery;
  socketPath: string;
  deliveryIntervalMs: number;
}

export class InteractionRuntime {
  private readonly socket: UnixSocketServer;
  readonly finished: Promise<void>;
  private resolveFinished!: () => void;
  private rejectFinished!: (error: unknown) => void;
  private finishedSettled = false;
  private deliveryTimer: NodeJS.Timeout | undefined;
  private started = false;
  private stopping = false;
  private botStartInvoked = false;
  private initialization: Promise<void> | undefined;
  private shutdown: Promise<void> | undefined;
  private activeDelivery: Promise<void> | undefined;
  private deliveryRequested = false;
  private readonly pendingResends = new Map<string, PendingDeliverySelection>();

  constructor(private readonly options: InteractionRuntimeOptions) {
    this.socket = new UnixSocketServer(options.socketPath, options.service.handle);
    this.finished = new Promise<void>((resolve, reject) => {
      this.resolveFinished = resolve;
      this.rejectFinished = reject;
    });
    void this.finished.catch(() => undefined);
  }

  async start(): Promise<void> {
    if (this.started || this.initialization !== undefined || this.stopping) throw new Error('runtime cannot be started in its current state');
    this.options.bot.on('callback_query:data', (context) => this.runHandler(() => this.handleCallback(context)));
    this.options.bot.on('message:text', (context) => this.runHandler(() => this.handleMessage(context)));
    this.initialization = this.initialize();
    try {
      await this.initialization;
    } catch (error) {
      this.fail(error);
      try {
        await this.stop();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'runtime startup failed and cleanup also failed', { cause: error });
      }
      throw error;
    }
  }

  deliverPending(): Promise<void> {
    this.deliveryRequested = true;
    return this.ensureDeliveryPump();
  }

  private ensureDeliveryPump(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.activeDelivery !== undefined) return this.activeDelivery;
    const pump = this.runDeliveryPump();
    this.activeDelivery = pump.finally(() => {
      this.activeDelivery = undefined;
      if (!this.stopping && (this.deliveryRequested || this.pendingResends.size > 0)) {
        void this.ensureDeliveryPump().catch((error: unknown) => this.fail(error));
      }
    });
    return this.activeDelivery;
  }

  private async runDeliveryPump(): Promise<void> {
    try {
      let retryConfirmedReceipts = true;
      while (!this.shouldStop()) {
        this.deliveryRequested = false;
        if (retryConfirmedReceipts) {
          try {
            this.options.delivery.retryPendingReceiptPersistence();
          } catch (error) {
            if (!(error instanceof PendingReceiptPersistenceError)) throw error;
          }
        }
        retryConfirmedReceipts = true;

        const pending = this.options.store.listPendingDelivery();
        let pendingFailure: Error | undefined;
        for (const interaction of pending) {
          if (this.shouldStop()) break;
          try {
            await this.options.delivery.deliver(interaction.interactionId);
          } catch (error) {
            if (error instanceof PendingReceiptPersistenceError) continue;
            if (error instanceof RecordedDeliveryOutcome) continue;
            pendingFailure = error instanceof Error ? error : new Error('delivery pump failed', { cause: error });
            break;
          }
        }

        if (pendingFailure !== undefined) throw pendingFailure;
        const remaining = this.options.store.listPendingDelivery();
        if (remaining.length > 0) {
          retryConfirmedReceipts = false;
          continue;
        }

        const nextResend = this.shouldStop() ? { done: true as const } : this.pendingResends.values().next();
        if (!nextResend.done) {
          const selection = nextResend.value;
          const interaction = selection.interaction;
          this.pendingResends.delete(interaction.interactionId);
          if (selection.replaceDelivered && this.options.store.requeueDeliveredForContext(
            interaction.interactionId,
            interaction.destination.chatId,
            interaction.destination.threadId ?? null,
            interaction.allowedUserId,
          )) {
            try {
              await this.options.delivery.deliver(interaction.interactionId);
            } catch (error) {
              if (!(error instanceof PendingReceiptPersistenceError) && !(error instanceof RecordedDeliveryOutcome)) {
                throw error;
              }
            }
          }
          continue;
        }
        return;
      }
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }

  stop(): Promise<void> {
    if (this.shutdown !== undefined) return this.shutdown;
    this.stopping = true;
    if (this.deliveryTimer !== undefined) {
      clearInterval(this.deliveryTimer);
      this.deliveryTimer = undefined;
    }
    this.shutdown = this.stopResources();
    return this.shutdown;
  }

  private async initialize(): Promise<void> {
    await this.socket.start();
    if (this.shouldStop()) return;
    this.started = true;
    await this.deliverPending();
    if (this.shouldStop()) return;
    this.deliveryTimer = setInterval(() => {
      void this.deliverPending().catch((error: unknown) => this.fail(error));
    }, this.options.deliveryIntervalMs);
    this.botStartInvoked = true;
    void this.options.bot.start().then(
      () => {
        if (!this.shouldStop()) this.fail(new Error('Telegram polling stopped unexpectedly'));
      },
      (error: unknown) => { if (!this.shouldStop()) this.fail(error); },
    );
  }

  private shouldStop(): boolean {
    return this.stopping;
  }

  private fail(error: unknown): void {
    if (this.finishedSettled) return;
    this.finishedSettled = true;
    this.rejectFinished(error);
  }

  private async runHandler(handler: () => Promise<void>): Promise<void> {
    try {
      await handler();
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }

  private async stopResources(): Promise<void> {
    if (this.initialization !== undefined) {
      try {
        await this.initialization;
      } catch {
        await Promise.resolve();
      }
    }
    const failures: unknown[] = [];
    if (this.activeDelivery !== undefined) {
      try {
        await this.activeDelivery;
      } catch (error) {
        failures.push(error);
      }
    }
    const stop = async (operation: () => Promise<void>): Promise<void> => {
      try {
        await operation();
      } catch (error) {
        failures.push(error);
      }
    };
    if (this.botStartInvoked) {
      await stop(() => this.options.bot.stop());
      this.botStartInvoked = false;
    }
    await stop(() => this.socket.stop());
    this.started = false;
    if (!this.finishedSettled) {
      this.finishedSettled = true;
      if (failures.length === 0) this.resolveFinished();
      else if (failures.length === 1) this.rejectFinished(failures[0]);
      else this.rejectFinished(new AggregateError(failures, 'runtime shutdown failed'));
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'runtime shutdown failed');
  }

  private async handleCallback(context: RuntimeContext): Promise<void> {
    const callback = context.callbackQuery;
    if (callback === undefined) return;
    const message = callback.message;
    const userId = callback.from?.id;
    if (
      typeof callback.id !== 'string' || typeof callback.data !== 'string' || message === undefined ||
      typeof message.chat.id !== 'number' || typeof message.message_id !== 'number' || typeof userId !== 'number'
    ) {
      if (typeof callback.id === 'string') await this.answerCallbackBestEffort(callback.id, 'This interaction is no longer active.');
      return;
    }

    let outcome;
    try {
      outcome = this.options.lifecycle.handleCallback({
        token: callback.data,
        userId,
        chatId: message.chat.id,
        threadId: message.message_thread_id ?? null,
      });
    } catch (error) {
      if (error instanceof StaleCallback || error instanceof UnauthorizedContext) {
        await this.answerCallbackBestEffort(callback.id, 'This interaction is no longer active.');
        return;
      }
      throw error;
    }

    const postDecisionFailures: unknown[] = [];
    try {
      if (outcome.card !== null) {
        await this.editCard(message.chat.id, message.message_id, outcome.card);
      } else {
        await this.bestEffortTelegram(() => this.options.bot.api.editMessageReplyMarkup(message.chat.id, message.message_id, {
          reply_markup: { inline_keyboard: [] },
        }));
      }
    } catch (error) {
      postDecisionFailures.push(error);
    }
    try {
      await this.answerCallbackBestEffort(callback.id);
    } catch (error) {
      postDecisionFailures.push(error);
    }
    if (postDecisionFailures.length === 1) throw postDecisionFailures[0];
    if (postDecisionFailures.length > 1) {
      throw new AggregateError(postDecisionFailures, 'post-decision callback work failed', { cause: postDecisionFailures[0] });
    }
  }

  private async handleMessage(context: RuntimeContext): Promise<void> {
    const message = context.message;
    if (message?.from === undefined || message.text === undefined) return;
    if (/^\/pending(?:@[^\s]+)?$/u.test(message.text.trim())) {
      const interactions = this.options.store.selectPendingForContext(
        message.chat.id,
        message.message_thread_id ?? null,
        message.from.id,
      );
      for (const selection of interactions) {
        if (!this.pendingResends.has(selection.interaction.interactionId)) {
          this.pendingResends.set(selection.interaction.interactionId, selection);
        }
      }
      if (interactions.length > 0) this.deliveryRequested = true;
      if (interactions.length > 0) {
        void this.ensureDeliveryPump().catch((error: unknown) => this.fail(error));
      }
      await this.bestEffortTelegram(() => this.options.bot.api.sendMessage(
        message.chat.id,
        interactions.length === 0 ? 'No unanswered interactions.' : 'Pending interaction check complete.',
        message.message_thread_id === undefined ? undefined : { message_thread_id: message.message_thread_id },
      ));
      return;
    }
    if (message.reply_to_message === undefined) return;
    try {
      this.options.lifecycle.handleReply({
        userId: message.from.id,
        chatId: message.chat.id,
        threadId: message.message_thread_id ?? null,
        replyToMessageId: message.reply_to_message.message_id,
        text: message.text,
      });
    } catch (error) {
      if (error instanceof StaleCallback || error instanceof UnauthorizedContext || error instanceof SchemaValidationError) return;
      throw error;
    }
  }


  private async editCard(chatId: number, messageId: number, card: RenderedMessage): Promise<void> {
    const keyboard = new InlineKeyboard();
    for (const row of card.buttons) {
      for (const button of row) keyboard.text(button.label, button.callbackData);
      keyboard.row();
    }
    await this.bestEffortTelegram(() => this.options.bot.api.editMessageText(chatId, messageId, card.text, {
      reply_markup: card.buttons.length === 0 ? { inline_keyboard: [] } : keyboard,
    }));
  }

  private async answerCallbackBestEffort(id: string, text?: string): Promise<void> {
    await this.bestEffortTelegram(() => contextAnswer(this.options.bot.api, id, text));
  }

  private async bestEffortTelegram(operation: () => Promise<unknown>): Promise<void> {
    try {
      await operation();
    } catch (error) {
      if (!(error instanceof GrammyError) && !(error instanceof HttpError)) throw error;
    }
  }
}

async function contextAnswer(api: CallbackApi, id: string, text?: string): Promise<void> {
  await api.answerCallbackQuery(id, text === undefined ? undefined : { text });
}

export function createRuntime(options: InteractionRuntimeOptions): InteractionRuntime {
  return new InteractionRuntime(options);
}

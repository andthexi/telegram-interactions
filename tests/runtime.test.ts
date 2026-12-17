import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { Bot, GrammyError, HttpError } from 'grammy';
import type { FilterQuery } from 'grammy';
import type { Update } from '@grammyjs/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { InteractionRuntime } from '../src/runtime.js';
import { ResultLifecycle } from '../src/lifecycle.js';
import { InteractionService } from '../src/service.js';
import { InteractionStore } from '../src/store.js';
import { TelegramDelivery } from '../src/telegram.js';
import type { RenderedMessage, SentMessage, TelegramTransport } from '../src/telegram.js';
import type { RuntimeBot, RuntimeContext } from '../src/runtime.js';

const schema = {
  schemaVersion: 1 as const,
  revision: 1,
  title: 'Fixture',
  body: 'Body',
  effect: 'Effect',
  acknowledgeLabel: 'Acknowledge',
};

class FakeBot implements RuntimeBot {
  readonly handlers = new Map<string, (context: RuntimeContext) => Promise<void>>();
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  readonly failures = new Map<string, unknown[]>();
  readonly beforeFailure = new Map<string, () => void>();
  started = false;
  private finishPolling!: () => void;
  private failPolling!: (error: unknown) => void;
  private readonly polling = new Promise<void>((resolve, reject) => {
    this.finishPolling = resolve;
    this.failPolling = reject;
  });

  api = {
    answerCallbackQuery: async (id: string, options?: { text?: string }): Promise<boolean> => {
      this.calls.push({ method: 'answerCallbackQuery', args: [id, options] });
      this.throwIfConfigured('answerCallbackQuery');
      return true;
    },
    editMessageText: async (chatId: number, messageId: number, text: string, options?: unknown): Promise<unknown> => {
      this.calls.push({ method: 'editMessageText', args: [chatId, messageId, text, options] });
      this.throwIfConfigured('editMessageText');
      return {};
    },
    editMessageReplyMarkup: async (chatId: number, messageId: number, options?: unknown): Promise<unknown> => {
      this.calls.push({ method: 'editMessageReplyMarkup', args: [chatId, messageId, options] });
      this.throwIfConfigured('editMessageReplyMarkup');
      return {};
    },
    sendMessage: async (chatId: number, text: string, options?: unknown): Promise<unknown> => {
      this.calls.push({ method: 'sendMessage', args: [chatId, text, options] });
      this.throwIfConfigured('sendMessage');
      return {};
    },
  };

  failNext(method: string, error: unknown): void {
    const failures = this.failures.get(method) ?? [];
    failures.push(error);
    this.failures.set(method, failures);
  }

  private throwIfConfigured(method: string): void {
    const failures = this.failures.get(method);
    if (failures === undefined || failures.length === 0) return;
    this.beforeFailure.get(method)?.();
    throw failures.shift();
  }

  on(filter: string, handler: (context: RuntimeContext) => Promise<void>): void {
    this.handlers.set(filter, handler);
  }

  async start(): Promise<void> {
    this.started = true;
    return this.polling;
  }

  async stop(): Promise<void> {
    this.started = false;
    this.finishPolling();
  }

  fail(error: unknown): void { this.failPolling(error); }
  finishUnexpectedly(): void { this.finishPolling(); }

  async emit(filter: string, context: RuntimeContext): Promise<void> {
    await this.handlers.get(filter)?.(context);
  }
}

class FakeTransport implements TelegramTransport {
  calls = 0;
  active = 0;
  maxActive = 0;
  private nextMessageId = 9001;
  private nextGate: { blocked: Promise<void>; started: () => void; release: () => void } | undefined;

  pauseNext(): { started: Promise<void>; release: () => void } {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    this.nextGate = { blocked, started: markStarted, release };
    return { started, release };
  }

  async sendMessage(input: { chatId: number; threadId: number | null; text: string; buttons: RenderedMessage['buttons'] }): Promise<SentMessage> {
    this.calls += 1;
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    const gate = this.nextGate;
    this.nextGate = undefined;
    try {
      if (gate !== undefined) {
        gate.started();
        await gate.blocked;
      }
      return { messageId: this.nextMessageId++, chatId: input.chatId, threadId: input.threadId };
    } finally {
      this.active -= 1;
    }
  }
}

const telegramApiFailure = (method: string): GrammyError => new GrammyError(
  'Telegram rejected the request',
  { ok: false, error_code: 400, description: 'Bad Request: query is too old' },
  method,
  {},
);

const telegramNetworkFailure = (): HttpError => new HttpError('Telegram request failed', new Error('network unavailable'));

describe('InteractionRuntime', () => {
  let directory: string;
  let store: InteractionStore;
  let bot: FakeBot;
  let transport: FakeTransport;
  let runtime: InteractionRuntime;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'telegram-runtime-'));
    store = new InteractionStore(join(directory, 'interactions.db'));
    bot = new FakeBot();
    transport = new FakeTransport();
    runtime = new InteractionRuntime({
      bot,
      store,
      service: new InteractionService(store, { defaultDestination: { chatId: -100, threadId: 7 }, defaultAllowedUserId: 42 }),
      lifecycle: new ResultLifecycle(store),
      delivery: new TelegramDelivery(store, transport),
      socketPath: join(directory, 'runtime.sock'),
      deliveryIntervalMs: 60_000,
    });
    await runtime.start();
  });

  afterEach(async () => {
    await runtime.stop();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('starts grammY handlers and delivers queued interactions', async () => {
    const interaction = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-delivery',
      type: 'notification',
      schema,
      destination: { chatId: -100, threadId: 7 },
      allowedUserId: 42,
    });

    await runtime.deliverPending();

    expect(bot.started).toBe(true);
    expect(store.getInteraction(interaction.interactionId)).toMatchObject({ state: 'delivered', messageId: 9001 });
  });

  it('joins repeated /pending requests to a paused queued send without replacing its receipt', async () => {
    const interaction = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'pending-joins-queued',
      type: 'notification',
      schema,
      destination: { chatId: -100, threadId: 7 },
      allowedUserId: 42,
    });
    const gate = transport.pauseNext();
    const normalDelivery = runtime.deliverPending();
    await gate.started;

    const request = {
      message: { text: '/pending', message_id: 100, message_thread_id: 7, chat: { id: -100 }, from: { id: 42 } },
    };
    const repeated = [bot.emit('message:text', request), bot.emit('message:text', request)];
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(store.getInteraction(interaction.interactionId).state).toBe('delivery_uncertain');
    expect(transport.calls).toBe(1);

    gate.release();
    await Promise.all([normalDelivery, ...repeated]);

    expect(transport.calls).toBe(1);
    expect(transport.maxActive).toBe(1);
    expect(store.getInteraction(interaction.interactionId)).toMatchObject({
      state: 'delivered', messageId: 9001, chatId: -100, threadId: 7,
    });
    expect(store.activeCallbackBindings(interaction.interactionId)).toHaveLength(1);
    expect(store.pollResults('jobsearch', 'alerts')).toEqual([]);
    expect(bot.calls.filter((call) => call.method === 'sendMessage')).toHaveLength(2);
    console.info('pending queued overlap proof', JSON.stringify({ sends: transport.calls, maxActive: transport.maxActive, receipt: store.getInteraction(interaction.interactionId).messageId, bindings: store.activeCallbackBindings(interaction.interactionId).length }));
  });

  it('replaces only scoped delivered response cards and retires the old callback binding', async () => {
    const target = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'pending-delivered-replacement', type: 'notification', schema,
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    const otherTopic = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'pending-other-topic', type: 'notification', schema,
      destination: { chatId: -100, threadId: 8 }, allowedUserId: 42,
    });
    await runtime.deliverPending();
    const oldReceipt = store.getInteraction(target.interactionId);
    const oldToken = store.activeCallbackBindings(target.interactionId)[0]?.token;
    if (oldToken === undefined) throw new Error('fixture original callback binding was not persisted');
    const otherReceipt = store.getInteraction(otherTopic.interactionId);

    await bot.emit('message:text', {
      message: { text: '/pending@fixturebot', message_id: 102, message_thread_id: 7, chat: { id: -100 }, from: { id: 42 } },
    });

    const replacement = store.getInteraction(target.interactionId);
    const newBinding = store.activeCallbackBindings(target.interactionId)[0];
    expect(replacement).toMatchObject({ state: 'delivered', messageId: 9003, chatId: -100, threadId: 7 });
    expect(replacement.messageId).not.toBe(oldReceipt.messageId);
    expect(newBinding?.token).not.toBe(oldToken);
    expect(store.callbackContext(oldToken).binding.active).toBe(false);
    expect(store.getInteraction(otherTopic.interactionId)).toEqual(otherReceipt);
    expect(store.pollResults('jobsearch', 'alerts')).toEqual([]);
    expect(transport.calls).toBe(3);
    expect(transport.maxActive).toBe(1);
    console.info('pending delivered replacement proof', JSON.stringify({ sends: transport.calls, maxActive: transport.maxActive, replacedReceipt: replacement.messageId !== oldReceipt.messageId, oldCallbackInactive: !store.callbackContext(oldToken).binding.active, unrelatedTopicPreserved: store.getInteraction(otherTopic.interactionId).messageId === otherReceipt.messageId }));
  });

  it('cancels a queued delivered-card resend when its existing callback resolves while waiting', async () => {
    const target = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'pending-race-target',
      type: 'notification',
      schema,
      destination: { chatId: -100, threadId: 7 },
      allowedUserId: 42,
    });
    await runtime.deliverPending();
    const oldReceipt = store.getInteraction(target.interactionId);
    const oldBindings = store.activeCallbackBindings(target.interactionId);
    const oldToken = oldBindings[0]?.token;
    if (oldToken === undefined || oldReceipt.messageId === null) throw new Error('fixture delivery receipt was not persisted');

    store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'pending-race-blocker',
      type: 'notification',
      schema,
      destination: { chatId: -100, threadId: 7 },
      allowedUserId: 42,
    });
    const gate = transport.pauseNext();
    const normalDelivery = runtime.deliverPending();
    await gate.started;

    const resend = bot.emit('message:text', {
      message: { text: '/pending', message_id: 101, message_thread_id: 7, chat: { id: -100 }, from: { id: 42 } },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(store.getInteraction(target.interactionId)).toEqual(oldReceipt);
    expect(store.activeCallbackBindings(target.interactionId)).toEqual(oldBindings);

    await bot.emit('callback_query:data', {
      callbackQuery: {
        id: 'pending-race-answer', data: oldToken,
        message: { chat: { id: -100 }, message_id: oldReceipt.messageId, message_thread_id: 7 },
        from: { id: 42 },
      },
    });
    expect(store.getInteraction(target.interactionId)).toMatchObject({ state: 'answered', messageId: oldReceipt.messageId });
    expect(store.pollResults('jobsearch', 'alerts')).toMatchObject([
      { interactionId: target.interactionId, result: { acknowledged: true } },
    ]);

    gate.release();
    await Promise.all([normalDelivery, resend]);

    expect(transport.calls).toBe(2);
    expect(transport.maxActive).toBe(1);
    expect(store.getInteraction(target.interactionId)).toMatchObject({ state: 'answered', messageId: oldReceipt.messageId });
    expect(store.pollResults('jobsearch', 'alerts')).toHaveLength(1);
    console.info('pending answered-race proof', JSON.stringify({ sends: transport.calls, maxActive: transport.maxActive, finalState: store.getInteraction(target.interactionId).state, resultCount: store.pollResults('jobsearch', 'alerts').length, oldReceiptPreserved: store.getInteraction(target.interactionId).messageId === oldReceipt.messageId }));
  });

  it('keeps later selected cards live while each replacement waits for its serialized send turn', async () => {
    const first = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'pending-ordered-first', type: 'notification', schema,
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    const second = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'pending-ordered-second', type: 'notification', schema,
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    await runtime.deliverPending();

    const selected = store.selectPendingForContext(-100, 7, 42);
    expect(selected).toHaveLength(2);
    const firstTurn = selected[0];
    const laterTurn = selected[1];
    if (firstTurn === undefined || laterTurn === undefined) throw new Error('fixture did not select both delivered cards');
    expect([firstTurn.interaction.interactionId, laterTurn.interaction.interactionId].sort()).toEqual(
      [first.interactionId, second.interactionId].sort(),
    );
    const firstBefore = store.getInteraction(firstTurn.interaction.interactionId);
    const laterBefore = store.getInteraction(laterTurn.interaction.interactionId);
    const firstOldBinding = store.activeCallbackBindings(firstTurn.interaction.interactionId)[0];
    const laterOldBinding = store.activeCallbackBindings(laterTurn.interaction.interactionId)[0];
    if (firstOldBinding === undefined || laterOldBinding === undefined || laterBefore.messageId === null) {
      throw new Error('fixture original receipts and callback bindings were not persisted');
    }

    const gate = transport.pauseNext();
    const pending = bot.emit('message:text', {
      message: { text: '/pending', message_id: 103, message_thread_id: 7, chat: { id: -100 }, from: { id: 42 } },
    });
    await gate.started;

    try {
      expect(store.getInteraction(laterTurn.interaction.interactionId)).toEqual(laterBefore);
      expect(store.getInteraction(laterTurn.interaction.interactionId).state).toBe('delivered');
      expect(store.activeCallbackBindings(laterTurn.interaction.interactionId)).toEqual([laterOldBinding]);
      expect(store.activeCallbackBindings(firstTurn.interaction.interactionId)).toEqual([firstOldBinding]);

      await bot.emit('callback_query:data', {
        callbackQuery: {
          id: 'pending-later-original-answer', data: laterOldBinding.token,
          message: { chat: { id: -100 }, message_id: laterBefore.messageId, message_thread_id: 7 },
          from: { id: 42 },
        },
      });
      expect(store.getInteraction(laterTurn.interaction.interactionId)).toMatchObject({ state: 'answered', messageId: laterBefore.messageId });
      expect(store.pollResults('jobsearch', 'alerts')).toMatchObject([
        { interactionId: laterTurn.interaction.interactionId, revision: laterTurn.interaction.revision, result: { acknowledged: true } },
      ]);
    } finally {
      gate.release();
      await pending;
    }
    await runtime.deliverPending();

    const firstAfter = store.getInteraction(firstTurn.interaction.interactionId);
    const replacementBinding = store.activeCallbackBindings(firstTurn.interaction.interactionId)[0];
    expect(firstAfter).toMatchObject({ state: 'delivered', chatId: -100, threadId: 7 });
    expect(firstAfter.messageId).not.toBe(firstBefore.messageId);
    expect(replacementBinding).toMatchObject({ active: true, revision: firstTurn.interaction.revision });
    expect(replacementBinding?.token).not.toBe(firstOldBinding.token);
    expect(store.callbackContext(firstOldBinding.token).binding.active).toBe(false);
    expect(store.getInteraction(laterTurn.interaction.interactionId)).toMatchObject({ state: 'answered', messageId: laterBefore.messageId });
    expect(store.activeCallbackBindings(laterTurn.interaction.interactionId)).toEqual([]);
    expect(store.pollResults('jobsearch', 'alerts')).toHaveLength(1);
    expect(transport.calls).toBe(3);
    expect(transport.maxActive).toBe(1);
    expect(transport.active).toBe(0);
    console.info('pending serialized replacement proof', JSON.stringify({ firstInteractionId: firstTurn.interaction.interactionId, laterInteractionId: laterTurn.interaction.interactionId, sends: transport.calls, maxActive: transport.maxActive, firstReceiptReplaced: firstAfter.messageId !== firstBefore.messageId, laterState: store.getInteraction(laterTurn.interaction.interactionId).state, resultCount: store.pollResults('jobsearch', 'alerts').length }));
  });

  it('handles the later original callback through grammY sequential dispatch during a paused pending resend', async () => {
    const sequentialDirectory = await mkdtemp(join(tmpdir(), 'telegram-runtime-sequential-'));
    const sequentialStore = new InteractionStore(join(sequentialDirectory, 'interactions.db'));
    const sequentialTransport = new FakeTransport();
    const sequentialBot = new Bot('123456:offline-fixture-token', {
      botInfo: {
        id: 1, is_bot: true, first_name: 'Fixture', username: 'fixturebot', can_join_groups: false,
        can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false,
        has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
        can_manage_bots: false, supports_join_request_queries: false,
      },
    });
    const botCalls: Array<{ method: string; args: unknown[] }> = [];
    sequentialBot.api.config.use(async (previous, method, payload, signal) => {
      if (method === 'sendMessage') {
        botCalls.push({ method, args: [payload] });
        return { ok: true, result: true } as never;
      }
      return previous(method, payload, signal);
    });
    const api = {
      answerCallbackQuery: async (id: string, options?: { text?: string }): Promise<unknown> => {
        botCalls.push({ method: 'answerCallbackQuery', args: [id, options] });
        return true;
      },
      editMessageText: async (chatId: number, messageId: number, text: string, options?: Record<string, unknown>): Promise<unknown> => {
        botCalls.push({ method: 'editMessageText', args: [chatId, messageId, text, options] });
        return true;
      },
      editMessageReplyMarkup: async (chatId: number, messageId: number, options?: Record<string, unknown>): Promise<unknown> => {
        botCalls.push({ method: 'editMessageReplyMarkup', args: [chatId, messageId, options] });
        return true;
      },
      sendMessage: async (chatId: number, text: string, options?: Record<string, unknown>): Promise<unknown> => {
        botCalls.push({ method: 'sendMessage', args: [chatId, text, options] });
        return true;
      },
    };
    let finishPolling!: () => void;
    const polling = new Promise<void>((resolve) => { finishPolling = resolve; });
    const runtimeBot: RuntimeBot = {
      api,
      on: (filter, handler) => {
        sequentialBot.on(filter as FilterQuery, (context) => handler(context as unknown as RuntimeContext));
      },
      start: () => polling,
      stop: async () => { finishPolling(); },
    };
    const sequentialRuntime = new InteractionRuntime({
      bot: runtimeBot,
      store: sequentialStore,
      service: new InteractionService(sequentialStore, { defaultDestination: { chatId: -100, threadId: 7 }, defaultAllowedUserId: 42 }),
      lifecycle: new ResultLifecycle(sequentialStore),
      delivery: new TelegramDelivery(sequentialStore, sequentialTransport),
      socketPath: join(sequentialDirectory, 'runtime.sock'),
      deliveryIntervalMs: 60_000,
    });

    try {
      await sequentialRuntime.start();
      sequentialStore.submit('jobsearch', 'alerts', {
        idempotencyKey: 'grammy-sequential-first', type: 'notification', schema,
        destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
      });
      sequentialStore.submit('jobsearch', 'alerts', {
        idempotencyKey: 'grammy-sequential-later', type: 'notification', schema,
        destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
      });
      await sequentialRuntime.deliverPending();
      const selection = sequentialStore.selectPendingForContext(-100, 7, 42);
      if (selection.length !== 2) throw new Error('expected both fixtures to be selected for pending');
      const [firstTurn, laterTurn] = selection;
      if (firstTurn === undefined || laterTurn === undefined) throw new Error('fixtures were not selected for pending');
      const firstBefore = sequentialStore.getInteraction(firstTurn.interaction.interactionId);
      const firstOldBinding = sequentialStore.activeCallbackBindings(firstTurn.interaction.interactionId)[0];
      const laterBefore = sequentialStore.getInteraction(laterTurn.interaction.interactionId);
      const laterOldBinding = sequentialStore.activeCallbackBindings(laterTurn.interaction.interactionId)[0];
      if (firstOldBinding === undefined || laterOldBinding === undefined || laterBefore.messageId === null) {
        throw new Error('fixture original receipts and callback bindings were not persisted');
      }

      const gate = sequentialTransport.pauseNext();
      const updates: Update[] = [
        {
          update_id: 1,
          message: {
            message_id: 8001, date: 1, message_thread_id: 7,
            chat: { id: -100, type: 'supergroup', title: 'Fixture' },
            from: { id: 42, is_bot: false, first_name: 'User' }, text: '/pending',
          },
        },
        {
          update_id: 2,
          callback_query: {
            id: 'grammy-sequential-answer', from: { id: 42, is_bot: false, first_name: 'User' },
            chat_instance: 'fixture', data: laterOldBinding.token,
            message: {
              message_id: laterBefore.messageId, date: 1, message_thread_id: 7,
              chat: { id: -100, type: 'supergroup', title: 'Fixture' },
              from: { id: 1, is_bot: true, first_name: 'Fixture', username: 'fixturebot' }, text: 'Interaction',
            },
          },
        },
      ];
      const dispatch = (sequentialBot as unknown as { handleUpdates(updates: Update[]): Promise<void> }).handleUpdates(updates);

      try {
        await gate.started;
        expect(sequentialTransport.calls).toBe(3);
        expect(sequentialTransport.active).toBe(1);
        expect(sequentialTransport.maxActive).toBe(1);
        await expect.poll(
          () => botCalls.filter((call) => call.method === 'answerCallbackQuery').map((call) => call.args[0]),
          { timeout: 1_000, interval: 10 },
        ).toContain('grammy-sequential-answer');
        expect(sequentialStore.getInteraction(firstTurn.interaction.interactionId)).toMatchObject({ state: 'delivery_uncertain' });
        expect(sequentialStore.activeCallbackBindings(firstTurn.interaction.interactionId)).toEqual([firstOldBinding]);
        expect(sequentialStore.getInteraction(laterTurn.interaction.interactionId)).toMatchObject({ state: 'answered', messageId: laterBefore.messageId });
        expect(sequentialStore.pollResults('jobsearch', 'alerts')).toMatchObject([
          { interactionId: laterTurn.interaction.interactionId, result: { acknowledged: true } },
        ]);
      } finally {
        gate.release();
        await dispatch;
      }
      await sequentialRuntime.deliverPending();

      const firstAfter = sequentialStore.getInteraction(firstTurn.interaction.interactionId);
      const replacementBinding = sequentialStore.activeCallbackBindings(firstTurn.interaction.interactionId)[0];
      expect(firstAfter).toMatchObject({ state: 'delivered', chatId: -100, threadId: 7 });
      expect(firstAfter.messageId).not.toBe(firstBefore.messageId);
      expect(replacementBinding?.token).not.toBe(firstOldBinding.token);
      expect(sequentialStore.callbackContext(firstOldBinding.token).binding.active).toBe(false);
      expect(sequentialStore.getInteraction(laterTurn.interaction.interactionId)).toMatchObject({ state: 'answered', messageId: laterBefore.messageId });
      expect(sequentialStore.activeCallbackBindings(laterTurn.interaction.interactionId)).toEqual([]);
      expect(sequentialStore.pollResults('jobsearch', 'alerts')).toHaveLength(1);
      expect(sequentialTransport.calls).toBe(3);
      expect(sequentialTransport.maxActive).toBe(1);
      expect(sequentialTransport.active).toBe(0);
    } finally {
      await sequentialRuntime.stop();
      sequentialStore.close();
      await rm(sequentialDirectory, { recursive: true, force: true });
    }
  });

  it('settles completion on an unexpected poller exit and on explicit stop', async () => {
    const failure = new Error('poller failed');
    bot.fail(failure);
    await expect(runtime.finished).rejects.toBe(failure);
    await runtime.stop();

    const unexpectedDirectory = await mkdtemp(join(tmpdir(), 'telegram-runtime-exit-'));
    const unexpectedStore = new InteractionStore(join(unexpectedDirectory, 'interactions.db'));
    const unexpectedBot = new FakeBot();
    const unexpectedRuntime = new InteractionRuntime({
      bot: unexpectedBot,
      store: unexpectedStore,
      service: new InteractionService(unexpectedStore, { defaultDestination: { chatId: -100, threadId: 7 }, defaultAllowedUserId: 42 }),
      lifecycle: new ResultLifecycle(unexpectedStore),
      delivery: new TelegramDelivery(unexpectedStore, new FakeTransport()),
      socketPath: join(unexpectedDirectory, 'runtime.sock'),
      deliveryIntervalMs: 60_000,
    });
    await unexpectedRuntime.start();
    unexpectedBot.finishUnexpectedly();
    await expect(unexpectedRuntime.finished).rejects.toThrow('stopped unexpectedly');
    await unexpectedRuntime.stop();
    unexpectedStore.close();
    await rm(unexpectedDirectory, { recursive: true, force: true });

    const directory2 = await mkdtemp(join(tmpdir(), 'telegram-runtime-stop-'));
    const secondStore = new InteractionStore(join(directory2, 'interactions.db'));
    const secondBot = new FakeBot();
    const secondRuntime = new InteractionRuntime({
      bot: secondBot,
      store: secondStore,
      service: new InteractionService(secondStore, { defaultDestination: { chatId: -100, threadId: 7 }, defaultAllowedUserId: 42 }),
      lifecycle: new ResultLifecycle(secondStore),
      delivery: new TelegramDelivery(secondStore, new FakeTransport()),
      socketPath: join(directory2, 'runtime.sock'),
      deliveryIntervalMs: 60_000,
    });
    await secondRuntime.start();
    await Promise.all([secondRuntime.stop(), secondRuntime.stop()]);
    await expect(secondRuntime.finished).resolves.toBeUndefined();
    secondStore.close();
    await rm(directory2, { recursive: true, force: true });
  });

  it('maps callback context, edits wizard cards, and answers callback queries', async () => {
    const interaction = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-callback',
      type: 'notification',
      schema,
      destination: { chatId: -100, threadId: 7 },
      allowedUserId: 42,
    });
    await runtime.deliverPending();
    const token = store.activeCallbackBindings(interaction.interactionId)[0]?.token;
    if (token === undefined) throw new Error('fixture callback token was not persisted');

    await bot.emit('callback_query:data', {
      callbackQuery: { id: 'callback-1', data: token, message: { chat: { id: -100 }, message_id: 9001, message_thread_id: 7 }, from: { id: 42 } },
    });

    expect(bot.calls.map((call) => call.method)).toEqual(['editMessageReplyMarkup', 'answerCallbackQuery']);
    expect(store.getInteraction(interaction.interactionId).state).toBe('answered');
  });

  it('commits one exact callback result when Telegram ACK and keyboard removal fail', async () => {
    const interaction = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-callback-presentation-failure', type: 'notification', schema,
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    await runtime.deliverPending();
    const token = store.activeCallbackBindings(interaction.interactionId)[0]?.token;
    if (token === undefined) throw new Error('fixture callback token was not persisted');

    bot.failNext('answerCallbackQuery', telegramApiFailure('answerCallbackQuery'));
    await expect(bot.emit('callback_query:data', {
      callbackQuery: { id: 'valid-ack-fails', data: token, message: { chat: { id: -100 }, message_id: 9001, message_thread_id: 7 }, from: { id: 42 } },
    })).resolves.toBeUndefined();
    expect(store.getInteraction(interaction.interactionId).state).toBe('answered');
    expect(store.pollResults('jobsearch', 'alerts').map((record) => record.result)).toEqual([{ acknowledged: true }]);
    expect(bot.calls.filter((call) => call.method === 'answerCallbackQuery')).toEqual([
      { method: 'answerCallbackQuery', args: ['valid-ack-fails', undefined] },
    ]);
    expect(bot.calls.some((call) => call.method === 'sendMessage' && call.args[1] === 'This interaction is no longer active.')).toBe(false);

    const next = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-callback-keyboard-failure', type: 'notification', schema,
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    await runtime.deliverPending();
    const nextToken = store.activeCallbackBindings(next.interactionId)[0]?.token;
    if (nextToken === undefined) throw new Error('fixture callback token was not persisted');
    bot.failNext('editMessageReplyMarkup', telegramNetworkFailure());
    bot.failNext('answerCallbackQuery', telegramNetworkFailure());
    await expect(bot.emit('callback_query:data', {
      callbackQuery: { id: 'valid-keyboard-fails', data: nextToken, message: { chat: { id: -100 }, message_id: 9002, message_thread_id: 7 }, from: { id: 42 } },
    })).resolves.toBeUndefined();
    expect(store.getInteraction(next.interactionId).state).toBe('answered');
    expect(store.pollResults('jobsearch', 'alerts').map((record) => record.result)).toEqual([
      { acknowledged: true },
      { acknowledged: true },
    ]);
    expect(bot.calls.filter((call) => call.method === 'answerCallbackQuery' && call.args[0] === 'valid-keyboard-fails')).toHaveLength(1);
    expect(bot.calls.filter((call) => call.method === 'editMessageReplyMarkup' && call.args[1] === 9002)).toHaveLength(1);

    bot.failNext('answerCallbackQuery', telegramApiFailure('answerCallbackQuery'));
    await expect(bot.emit('callback_query:data', {
      callbackQuery: { id: 'stale-replay-ack-fails', data: token, message: { chat: { id: -100 }, message_id: 9001, message_thread_id: 7 }, from: { id: 42 } },
    })).resolves.toBeUndefined();
    expect(store.pollResults('jobsearch', 'alerts').map((record) => record.result)).toEqual([
      { acknowledged: true },
      { acknowledged: true },
    ]);
    expect(bot.calls.filter((call) => call.method === 'answerCallbackQuery' && call.args[0] === 'stale-replay-ack-fails')).toHaveLength(1);

    const healthy = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-after-presentation-failure', type: 'notification', schema,
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    await runtime.deliverPending();
    const healthyToken = store.activeCallbackBindings(healthy.interactionId)[0]?.token;
    if (healthyToken === undefined) throw new Error('fixture callback token was not persisted');
    await bot.emit('callback_query:data', {
      callbackQuery: { id: 'healthy-after-presentation-failure', data: healthyToken, message: { chat: { id: -100 }, message_id: 9003, message_thread_id: 7 }, from: { id: 42 } },
    });
    expect(store.pollResults('jobsearch', 'alerts').map((record) => record.result)).toEqual([
      { acknowledged: true },
      { acknowledged: true },
      { acknowledged: true },
    ]);
  });

  it('keeps optional-reply progress and replacement bindings when Telegram card edit fails', async () => {
    const interaction = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-optional-reply-presentation-failure',
      type: 'choice_with_optional_reply',
      schema: {
        schemaVersion: 1,
        revision: 1,
        title: 'Guidance',
        body: 'Choose guidance',
        effect: 'Records guidance',
        options: [
          { value: 'continue', label: 'Continue', effect: 'Continue.' },
          { value: 'custom_guidance', label: 'Custom guidance', effect: 'Provide guidance.' },
        ],
        replyOption: 'custom_guidance',
        reply: { minLength: 3, maxLength: 40, pattern: '^[A-Za-z ]+$', submitLabel: 'Send guidance' },
      },
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    await runtime.deliverPending();
    const initialBinding = store.activeCallbackBindings(interaction.interactionId).find((binding) => binding.value === 'custom_guidance');
    if (initialBinding === undefined) throw new Error('fixture optional-reply choice was not persisted');

    bot.failNext('editMessageText', telegramApiFailure('editMessageText'));
    await expect(bot.emit('callback_query:data', {
      callbackQuery: { id: 'optional-reply-advance', data: initialBinding.token, message: { chat: { id: -100 }, message_id: 9001, message_thread_id: 7 }, from: { id: 42 } },
    })).resolves.toBeUndefined();

    expect(store.getInteraction(interaction.interactionId)).toMatchObject({
      state: 'delivered',
      progress: { phase: 'awaiting_reply', selectedValue: 'custom_guidance' },
    });
    expect(store.callbackContext(initialBinding.token).binding.active).toBe(false);
    expect(store.activeCallbackBindings(interaction.interactionId)).toHaveLength(0);
    expect(store.pollResults('jobsearch', 'alerts')).toEqual([]);
    expect(bot.calls.filter((call) => call.method === 'editMessageText')).toHaveLength(1);
    expect(bot.calls.filter((call) => call.method === 'answerCallbackQuery')).toEqual([
      { method: 'answerCallbackQuery', args: ['optional-reply-advance', undefined] },
    ]);

    await bot.emit('message:text', {
      message: { text: 'Provide help', message_id: 9002, message_thread_id: 7, chat: { id: -100 }, from: { id: 42 }, reply_to_message: { message_id: 9001 } },
    });
    expect(store.getInteraction(interaction.interactionId).state).toBe('answered');
    expect(store.pollResults('jobsearch', 'alerts').map((record) => record.result)).toEqual([
      { value: 'custom_guidance', text: 'Provide help' },
    ]);
  });

  it('keeps wizard progress and new callback bindings when Telegram card edit fails', async () => {
    const interaction = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-wizard-presentation-failure',
      type: 'multi_enum_object',
      schema: {
        schemaVersion: 1, revision: 1, title: 'Preferences', body: 'Choose preferences', effect: 'Records preferences',
        fields: [
          { name: 'location', label: 'Location', options: [{ value: 'remote', label: 'Remote', effect: 'Remote.' }] },
          { name: 'cadence', label: 'Cadence', options: [{ value: 'weekly', label: 'Weekly', effect: 'Weekly.' }] },
        ],
        reviewLabel: 'Review', confirmLabel: 'Confirm',
      },
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    await runtime.deliverPending();
    const oldBinding = store.activeCallbackBindings(interaction.interactionId)[0];
    if (oldBinding === undefined) throw new Error('fixture wizard callback was not persisted');

    bot.failNext('editMessageText', telegramNetworkFailure());
    await expect(bot.emit('callback_query:data', {
      callbackQuery: { id: 'wizard-advance', data: oldBinding.token, message: { chat: { id: -100 }, message_id: 9001, message_thread_id: 7 }, from: { id: 42 } },
    })).resolves.toBeUndefined();

    expect(store.getInteraction(interaction.interactionId)).toMatchObject({ state: 'delivered', progress: { location: 'remote' } });
    expect(store.callbackContext(oldBinding.token).binding.active).toBe(false);
    const newBindings = store.activeCallbackBindings(interaction.interactionId);
    expect(newBindings).toHaveLength(1);
    expect(newBindings[0]?.token).not.toBe(oldBinding.token);
    expect(newBindings[0]).toMatchObject({ action: 'wizard_select', active: true });
    expect(store.pollResults('jobsearch', 'alerts')).toEqual([]);
    expect(bot.calls.filter((call) => call.method === 'answerCallbackQuery')).toEqual([
      { method: 'answerCallbackQuery', args: ['wizard-advance', undefined] },
    ]);
  });

  it('leaves the existing pump receipt intact when the /pending acknowledgement fails', async () => {
    const interaction = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-pending-ack-failure', type: 'notification', schema,
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    await runtime.deliverPending();
    const initialReceipt = store.getInteraction(interaction.interactionId);
    const initialBinding = store.activeCallbackBindings(interaction.interactionId)[0];
    if (initialBinding === undefined) throw new Error('fixture callback binding was not persisted');

    let receiptBeforeFailedAck: ReturnType<InteractionStore['getInteraction']> | undefined;
    let bindingBeforeFailedAck: ReturnType<InteractionStore['activeCallbackBindings']>[number] | undefined;
    let activeResendStarted!: () => void;
    const resendStarted = new Promise<void>((resolve) => { activeResendStarted = resolve; });
    const resendGate = transport.pauseNext();
    bot.beforeFailure.set('sendMessage', () => {
      receiptBeforeFailedAck = store.getInteraction(interaction.interactionId);
      bindingBeforeFailedAck = store.activeCallbackBindings(interaction.interactionId)[0];
      activeResendStarted();
    });
    bot.failNext('sendMessage', telegramApiFailure('sendMessage'));
    await expect(bot.emit('message:text', {
      message: { text: '/pending', message_id: 8001, message_thread_id: 7, chat: { id: -100 }, from: { id: 42 } },
    })).resolves.toBeUndefined();
    await resendStarted;
    expect(transport.active).toBe(1);
    expect(receiptBeforeFailedAck).toMatchObject({ state: 'delivery_uncertain', messageId: initialReceipt.messageId });
    expect(bindingBeforeFailedAck?.token).toBe(initialBinding.token);
    resendGate.release();
    await runtime.deliverPending();

    const receiptAfterAckFailure = store.getInteraction(interaction.interactionId);
    const bindingAfterAckFailure = store.activeCallbackBindings(interaction.interactionId)[0];
    expect(initialReceipt.state).toBe('delivered');
    expect(receiptAfterAckFailure).toMatchObject({ state: 'delivered', messageId: 9002 });
    expect(bindingAfterAckFailure?.token).not.toBe(initialBinding.token);
    expect(store.pollResults('jobsearch', 'alerts')).toEqual([]);

    const activeBindingAfterAck = bindingAfterAckFailure;
    if (activeBindingAfterAck === undefined || receiptAfterAckFailure.messageId === null) throw new Error('fixture pending receipt was not preserved');
    await bot.emit('callback_query:data', {
      callbackQuery: { id: 'after-pending-ack-failure', data: activeBindingAfterAck.token, message: { chat: { id: -100 }, message_id: receiptAfterAckFailure.messageId, message_thread_id: 7 }, from: { id: 42 } },
    });
    expect(store.getInteraction(interaction.interactionId).state).toBe('answered');
    expect(store.pollResults('jobsearch', 'alerts').map((record) => record.result)).toEqual([{ acknowledged: true }]);
  });

  it('maps direct replies to the persisted parent message', async () => {
    const interaction = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-reply',
      type: 'reply_text',
      schema: { schemaVersion: 1, revision: 1, title: 'Fixture', body: 'Body', effect: 'Effect', minLength: 1, maxLength: 20, submitLabel: 'Reply' }, 
      destination: { chatId: -100, threadId: 7 },
      allowedUserId: 42,
    });
    await runtime.deliverPending();

    await bot.emit('message:text', {
      message: { text: 'hello', message_id: 9002, message_thread_id: 7, chat: { id: -100 }, from: { id: 42 }, reply_to_message: { message_id: 9001 } },
    });

    expect(store.getInteraction(interaction.interactionId).state).toBe('answered');
    expect(store.pollResults('jobsearch', 'alerts')[0]?.result).toEqual({ text: 'hello' });
  });

  it('ignores invalid or unauthorized replies but keeps database failures visible', async () => {
    const interaction = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-invalid-reply',
      type: 'reply_text',
      schema: { schemaVersion: 1, revision: 1, title: 'Reply', body: 'Reply', effect: 'Records reply', minLength: 3, maxLength: 20, pattern: '^[A-Za-z ]+$', submitLabel: 'Reply' },
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    await runtime.deliverPending();

    await bot.emit('message:text', {
      message: { text: 'bad!', message_id: 9002, message_thread_id: 7, chat: { id: -100 }, from: { id: 42 }, reply_to_message: { message_id: 9001 } },
    });
    await bot.emit('message:text', {
      message: { text: 'valid reply', message_id: 9003, message_thread_id: 7, chat: { id: -100 }, from: { id: 43 }, reply_to_message: { message_id: 9001 } },
    });
    expect(store.getInteraction(interaction.interactionId).state).toBe('delivered');
    expect(store.pollResults('jobsearch', 'alerts')).toEqual([]);

    await bot.emit('message:text', {
      message: { text: 'valid reply', message_id: 9004, message_thread_id: 7, chat: { id: -100 }, from: { id: 42 }, reply_to_message: { message_id: 9001 } },
    });
    expect(store.getInteraction(interaction.interactionId).state).toBe('answered');
    expect(store.pollResults('jobsearch', 'alerts').map((record) => record.result)).toEqual([{ text: 'valid reply' }]);

    const failed = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-reply-insert-failure',
      type: 'reply_text',
      schema: { schemaVersion: 1, revision: 1, title: 'Reply', body: 'Reply', effect: 'Records reply', minLength: 3, maxLength: 20, submitLabel: 'Reply' },
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    await runtime.deliverPending();
    const failure = new Database(join(directory, 'interactions.db'));
    failure.exec("CREATE TRIGGER reject_reply_result BEFORE INSERT ON results WHEN NEW.interaction_id = '" + failed.interactionId + "' BEGIN SELECT RAISE(ABORT, 'reply result trigger fault'); END");
    failure.close();

    const triggerFailure = await bot.emit('message:text', {
      message: { text: 'valid reply', message_id: 9005, message_thread_id: 7, chat: { id: -100 }, from: { id: 42 }, reply_to_message: { message_id: 9002 } },
    }).then(() => undefined, (error: unknown) => error);
    expect(triggerFailure).toBeInstanceOf(Error);
    expect((triggerFailure as Error).message).toContain('reply result trigger fault');
    await expect(runtime.finished).rejects.toBe(triggerFailure);
    expect(store.getInteraction(failed.interactionId).state).toBe('delivered');
    expect(store.pollResults('jobsearch', 'alerts').map((record) => record.result)).toEqual([{ text: 'valid reply' }]);

    const repair = new Database(join(directory, 'interactions.db'));
    repair.exec('DROP TRIGGER reject_reply_result');
    repair.close();
  });

  it('treats an incomplete callback context as stale without creating an internal failure', async () => {
    await bot.emit('callback_query:data', {
      callbackQuery: { id: 'incomplete-context', data: 'token', message: { chat: {} as { id: number }, message_id: 10 }, from: { id: 42 } },
    });
    expect(bot.calls.filter((call) => call.method === 'answerCallbackQuery')).toEqual([
      { method: 'answerCallbackQuery', args: ['incomplete-context', { text: 'This interaction is no longer active.' }] },
    ]);
    expect(store.healthEvents()).toEqual([]);
  });


  it('keeps serious delivery persistence failures visible to poller lifetime', async () => {
    const interaction = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-visible-storage-failure',
      type: 'notification', schema,
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    const failure = new Database(join(directory, 'interactions.db'));
    failure.exec("CREATE TRIGGER reject_admission BEFORE UPDATE OF state ON interactions WHEN NEW.state = 'delivery_uncertain' BEGIN SELECT RAISE(ABORT, 'unrelated admission failure'); END");
    failure.close();

    await expect(runtime.deliverPending()).rejects.toThrow('unrelated admission failure');
    await expect(runtime.finished).rejects.toThrow('unrelated admission failure');
    expect(store.getInteraction(interaction.interactionId).state).toBe('queued');
    expect(transport.calls).toBe(0);
  });

  it('rejects callback persistence failures without stale ACK or fabricated results', async () => {
    const interaction = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-callback-insert-failure', type: 'notification', schema,
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    await runtime.deliverPending();
    const binding = store.activeCallbackBindings(interaction.interactionId)[0];
    if (binding === undefined) throw new Error('fixture callback binding was not persisted');
    const failure = new Database(join(directory, 'interactions.db'));
    failure.exec("CREATE TRIGGER reject_callback_result BEFORE INSERT ON results BEGIN SELECT RAISE(ABORT, 'callback result trigger fault'); END");
    failure.close();

    const triggerFailure = await bot.emit('callback_query:data', {
      callbackQuery: { id: 'callback-db-failure', data: binding.token, message: { chat: { id: -100 }, message_id: 9001, message_thread_id: 7 }, from: { id: 42 } },
    }).then(() => undefined, (error: unknown) => error);
    expect(triggerFailure).toBeInstanceOf(Error);
    expect((triggerFailure as Error).message).toContain('callback result trigger fault');
    await expect(runtime.finished).rejects.toBe(triggerFailure);
    expect(store.getInteraction(interaction.interactionId).state).toBe('delivered');
    expect(store.activeCallbackBindings(interaction.interactionId)[0]).toMatchObject({ token: binding.token, active: true });
    expect(store.pollResults('jobsearch', 'alerts')).toEqual([]);
    expect(bot.calls.filter((call) => call.method === 'answerCallbackQuery')).toEqual([]);
    expect(bot.calls.filter((call) => call.method === 'sendMessage')).toEqual([]);

    const repair = new Database(join(directory, 'interactions.db'));
    repair.exec('DROP TRIGGER reject_callback_result');
    repair.close();
  });

  it('preserves a committed result but surfaces arbitrary Telegram presentation errors', async () => {
    const interaction = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-arbitrary-presentation-error', type: 'notification', schema,
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    await runtime.deliverPending();
    const binding = store.activeCallbackBindings(interaction.interactionId)[0];
    if (binding === undefined) throw new Error('fixture callback binding was not persisted');
    const failure = new Error('unexpected callback API failure');
    bot.failNext('editMessageReplyMarkup', failure);

    const presentationFailure = await bot.emit('callback_query:data', {
      callbackQuery: { id: 'callback-presentation-error', data: binding.token, message: { chat: { id: -100 }, message_id: 9001, message_thread_id: 7 }, from: { id: 42 } },
    }).then(() => undefined, (error: unknown) => error);
    expect(presentationFailure).toBe(failure);
    await expect(runtime.finished).rejects.toBe(failure);
    expect(store.getInteraction(interaction.interactionId).state).toBe('answered');
    expect(store.pollResults('jobsearch', 'alerts').map((record) => record.result)).toEqual([{ acknowledged: true }]);
    expect(bot.calls.filter((call) => call.method === 'answerCallbackQuery')).toEqual([
      { method: 'answerCallbackQuery', args: ['callback-presentation-error', undefined] },
    ]);
  });

  it('keeps queued submissions made during a paused send in the pump drain', async () => {
    const first = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'pump-first', type: 'notification', schema,
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    const gate = transport.pauseNext();
    const delivery = runtime.deliverPending();
    await gate.started;
    const second = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'pump-second', type: 'notification', schema,
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    const joined = runtime.deliverPending();
    gate.release();
    await Promise.all([delivery, joined]);

    expect(transport.calls).toBe(2);
    expect(transport.maxActive).toBe(1);
    expect(store.getInteraction(first.interactionId).state).toBe('delivered');
    expect(store.getInteraction(second.interactionId).state).toBe('delivered');
  });

  it('recovers a retained confirmed receipt on a later pump without another send', async () => {
    const interaction = store.submit('jobsearch', 'alerts', {
      idempotencyKey: 'runtime-receipt-recovery',
      type: 'notification', schema,
      destination: { chatId: -100, threadId: 7 }, allowedUserId: 42,
    });
    const databasePath = join(directory, 'interactions.db');
    const fault = new Database(databasePath);
    fault.exec("CREATE TRIGGER reject_finalization BEFORE UPDATE OF state ON interactions WHEN NEW.state = 'delivered' BEGIN SELECT RAISE(ABORT, 'receipt trigger fault'); END");
    fault.close();

    await expect(runtime.deliverPending()).resolves.toBeUndefined();
    expect(transport.calls).toBe(1);
    expect(store.getInteraction(interaction.interactionId).state).toBe('delivery_uncertain');
    expect(store.listPendingDelivery().map((item) => item.interactionId)).not.toContain(interaction.interactionId);

    const repair = new Database(databasePath);
    repair.exec('DROP TRIGGER reject_finalization');
    repair.close();
    await runtime.deliverPending();

    expect(transport.calls).toBe(1);
    expect(transport.maxActive).toBe(1);
    expect(store.getInteraction(interaction.interactionId)).toMatchObject({
      state: 'delivered', messageId: 9001, chatId: -100, threadId: 7,
    });
    expect(store.activeCallbackBindings(interaction.interactionId)).toHaveLength(1);
    expect(store.pollResults('jobsearch', 'alerts')).toEqual([]);
    console.info('receipt recovery pump proof', JSON.stringify({ sends: transport.calls, maxActive: transport.maxActive, state: store.getInteraction(interaction.interactionId).state, messageId: store.getInteraction(interaction.interactionId).messageId, bindingCount: store.activeCallbackBindings(interaction.interactionId).length, resultCount: store.pollResults('jobsearch', 'alerts').length }));
  });
});

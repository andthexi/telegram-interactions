import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { createInteractionApplication } from '../src/application.js';
import type { RuntimeBot, RuntimeContext } from '../src/runtime.js';
import type { RuntimeConfig } from '../src/config.js';
import { TelegramDeliveryError } from '../src/telegram.js';
import type { RenderedMessage, SentMessage, TelegramTransport } from '../src/telegram.js';

const roots: string[] = [];

class FakeBot implements RuntimeBot {
  readonly handlers = new Map<string, (context: RuntimeContext) => Promise<void>>();
  started = false;
  private finishPolling!: () => void;
  private failPolling!: (error: unknown) => void;
  private readonly polling = new Promise<void>((resolve, reject) => {
    this.finishPolling = resolve;
    this.failPolling = reject;
  });
  readonly api = {
    answerCallbackQuery: async (): Promise<void> => undefined,
    editMessageText: async (): Promise<void> => undefined,
    editMessageReplyMarkup: async (): Promise<void> => undefined,
    sendMessage: async (): Promise<void> => undefined,
  };
  on(filter: string, handler: (context: RuntimeContext) => Promise<void>): void { this.handlers.set(filter, handler); }
  async start(): Promise<void> { this.started = true; return this.polling; }
  async stop(): Promise<void> { this.started = false; this.finishPolling(); }
  fail(error: unknown): void { this.failPolling(error); }
  finishUnexpectedly(): void { this.finishPolling(); }
}

const socketRequestWithBytes = (
  path: string,
  message: Record<string, unknown>,
): Promise<{ response: Record<string, unknown>; responseBytes: number }> =>
  new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let response = Buffer.alloc(0);
    socket.once('error', reject);
    socket.on('data', (chunk: Buffer) => {
      response = Buffer.concat([response, chunk]);
      const newline = response.indexOf(0x0a);
      if (newline >= 0) {
        socket.end();
        resolve({
          response: JSON.parse(response.subarray(0, newline).toString('utf8')) as Record<string, unknown>,
          responseBytes: newline + 1,
        });
      }
    });
    socket.once('connect', () => socket.write(`${JSON.stringify(message)}\n`));
  });

const socketRequest = async (path: string, message: Record<string, unknown>): Promise<Record<string, unknown>> =>
  (await socketRequestWithBytes(path, message)).response;

class FakeTransport implements TelegramTransport {
  readonly calls: Array<{ chatId: number; text: string }> = [];

  async sendMessage(input: { chatId: number; threadId: number | null; text: string; buttons: RenderedMessage['buttons'] }): Promise<SentMessage> {
    this.calls.push({ chatId: input.chatId, text: input.text });
    return { messageId: 1, chatId: input.chatId, threadId: input.threadId };
  }
}

async function fixture(): Promise<{ root: string; config: RuntimeConfig }> {
  const root = await mkdtemp(join(tmpdir(), 'telegram-application-'));
  roots.push(root);
  return {
    root,
    config: {
      databasePath: join(root, 'interactions.db'),
      socketPath: join(root, 'service.sock'),
      deliveryIntervalMs: 60_000,
      token: 'fixture-token',
      defaultDestination: { chatId: -100_123, threadId: 42 },
      defaultAllowedUserId: 777,
    },
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('standalone interaction application composition', () => {
  it('composes and starts the service with injected bot/transport dependencies', async () => {
    const { root, config } = await fixture();
    const bot = new FakeBot();
    const application = createInteractionApplication(config, { bot, transport: new FakeTransport() });

    await application.runtime.start();
    expect(bot.started).toBe(true);
    expect((await stat(config.socketPath)).mode & 0o777).toBe(0o600);
    expect((await readdir(root)).filter((entry) => entry.endsWith('.sock'))).toEqual(['service.sock']);
    await Promise.all([application.shutdown(), application.shutdown()]);
    await expect(application.finished).resolves.toBeUndefined();
    expect(bot.started).toBe(false);
    await expect(stat(config.socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(root, 'interactions.db'))).resolves.toBeTruthy();
  });

  it('delivers a queued submission through the injected transport', async () => {
    const { config } = await fixture();
    const bot = new FakeBot();
    const transport = new FakeTransport();
    const application = createInteractionApplication(config, { bot, transport });

    await application.runtime.start();
    const interaction = application.store.submit('jobsearch', 'job-search', {
      idempotencyKey: 'application-delivery-test',
      type: 'notification',
      schema: {
        schemaVersion: 1,
        revision: 1,
        title: 'Delivery test',
        body: 'Fixture body',
        effect: 'Record delivery',
        acknowledgeLabel: 'Acknowledge',
      },
      destination: { chatId: -100_123, threadId: 42 },
      allowedUserId: 777,
    });

    await application.runtime.deliverPending();

    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]).toMatchObject({ chatId: -100_123 });
    expect(application.store.getInteraction(interaction.interactionId).state).toBe('delivered');
    expect(application.store.findByIdempotency('jobsearch', 'job-search', 'application-delivery-test')).toMatchObject({
      interactionId: interaction.interactionId,
      state: 'delivered',
    });
    await application.shutdown();
  });

  it('completes socket submit, Telegram callback, bounded result poll, client commit, and scoped ACK', async () => {
    const { root, config } = await fixture();
    const bot = new FakeBot();
    const transport = new FakeTransport();
    const application = createInteractionApplication(config, { bot, transport });
    await application.runtime.start();

    try {
      expect((await readdir(root)).filter((entry) => entry.endsWith('.sock'))).toEqual(['service.sock']);
      const submission = await socketRequest(config.socketPath, {
        op: 'submit',
        namespace: 'jobsearch',
        workflow: 'job-search',
        request: {
          idempotencyKey: 'full-client-workflow',
          type: 'notification',
          schema: {
            schemaVersion: 1,
            revision: 1,
            title: 'Workflow proof',
            body: 'Socket to client ACK',
            effect: 'Commit the result before ACK',
            acknowledgeLabel: 'Acknowledge',
          },
        },
      });
      expect(submission).toMatchObject({ ok: true, state: 'queued', revision: 1 });
      expect(typeof submission.interactionId).toBe('string');
      const interactionId = submission.interactionId as string;
      const accepted = application.store.findByIdempotency('jobsearch', 'job-search', 'full-client-workflow');
      expect(accepted).toMatchObject({ interactionId, state: 'queued', messageId: null });
      expect(transport.calls).toEqual([]);

      await application.runtime.deliverPending();
      const delivered = application.store.getInteraction(interactionId);
      const sent = transport.calls[0];
      const binding = application.store.activeCallbackBindings(interactionId)[0];
      expect(transport.calls).toHaveLength(1);
      expect(sent).toMatchObject({ chatId: -100_123, text: 'Workflow proof\n\nSocket to client ACK\n\nEffect: Commit the result before ACK' });
      expect(binding).toMatchObject({ interactionId, active: true, action: 'acknowledge', value: true });
      expect(delivered).toMatchObject({ state: 'delivered', messageId: 1, chatId: -100_123, threadId: 42 });

      const handler = bot.handlers.get('callback_query:data');
      expect(handler).toBeDefined();
      if (handler === undefined || binding === undefined) throw new Error('runtime callback handler or active binding missing');
      await handler({
        callbackQuery: {
          id: 'full-workflow-callback',
          data: binding.token,
          from: { id: delivered.allowedUserId },
          message: {
            chat: { id: delivered.chatId as number },
            message_id: delivered.messageId as number,
            message_thread_id: delivered.threadId as number,
          },
        },
      });
      expect(application.store.getInteraction(interactionId).state).toBe('answered');
      expect(application.store.pollResults('jobsearch', 'job-search')).toMatchObject([
        { interactionId, revision: 1, result: { acknowledged: true }, acknowledgedAt: null },
      ]);
      expect(application.store.pollResults('other-client', 'job-search')).toEqual([]);

      const polled = await socketRequestWithBytes(config.socketPath, {
        op: 'poll-results', namespace: 'jobsearch', workflow: 'job-search', limit: 1,
      });
      expect(polled.responseBytes).toBe(Buffer.byteLength(JSON.stringify(polled.response), 'utf8') + 1);
      expect(polled.responseBytes).toBeLessThanOrEqual(65_536);
      expect(polled.response).toMatchObject({
        ok: true,
        results: [{ interactionId, revision: 1, result: { acknowledged: true } }],
      });
      const polledResult = (polled.response.results as Array<Record<string, unknown>>)[0];
      if (polledResult === undefined) throw new Error('client poll did not return the committed result');

      const clientDatabase = new Database(join(root, 'fixture-client.db'));
      try {
        clientDatabase.exec('CREATE TABLE committed_effects (interaction_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, result_json TEXT NOT NULL)');
        clientDatabase.transaction(() => {
          clientDatabase.prepare('INSERT INTO committed_effects(interaction_id, revision, result_json) VALUES (?, ?, ?)')
            .run(polledResult.interactionId, polledResult.revision, JSON.stringify(polledResult.result));
        }).immediate();
        expect(clientDatabase.prepare('SELECT * FROM committed_effects').get()).toEqual({
          interaction_id: interactionId,
          revision: 1,
          result_json: '{"acknowledged":true}',
        });
      } finally {
        clientDatabase.close();
      }

      expect(await socketRequest(config.socketPath, {
        op: 'ack-result', namespace: 'jobsearch', workflow: 'job-search', interactionId, revision: 1,
      })).toEqual({ ok: true, interactionId, acknowledged: true });
      expect(application.store.pollResults('jobsearch', 'job-search')).toEqual([]);
      expect((await socketRequest(config.socketPath, {
        op: 'poll-results', namespace: 'jobsearch', workflow: 'job-search', limit: 1,
      })).results).toEqual([]);
      console.info('socket-to-client-ACK workflow readback', JSON.stringify({
        sockets: ['service.sock'], acceptedState: accepted?.state, deliveryState: delivered.state,
        receipt: { chatId: delivered.chatId, threadId: delivered.threadId, messageId: delivered.messageId },
        result: polledResult.result, clientEffectCommitted: true, ackReadbackEmpty: true,
      }));
    } finally {
      await application.shutdown();
    }
  });

  it('stops admission after settling the active send and preserves queued snapshot rows', async () => {
    const { config } = await fixture();
    const bot = new FakeBot();
    let releaseDelivery!: () => void;
    let markDeliveryStarted!: () => void;
    const deliveryGate = new Promise<void>((resolve) => { releaseDelivery = resolve; });
    const deliveryStarted = new Promise<void>((resolve) => { markDeliveryStarted = resolve; });
    let sends = 0;
    let active = 0;
    let maxActive = 0;
    const transport: TelegramTransport = {
      async sendMessage(input) {
        sends += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        markDeliveryStarted();
        try {
          await deliveryGate;
          return { messageId: 9100 + sends, chatId: input.chatId, threadId: input.threadId };
        } finally {
          active -= 1;
        }
      },
    };
    const application = createInteractionApplication(config, { bot, transport });
    await application.runtime.start();
    application.store.submit('jobsearch', 'job-search', {
      idempotencyKey: 'shutdown-active-snapshot', type: 'notification',
      schema: {
        schemaVersion: 1, revision: 1, title: 'First', body: 'Active',
        effect: 'Settle active receipt', acknowledgeLabel: 'Acknowledge',
      },
      destination: { chatId: -100_123, threadId: 42 }, allowedUserId: 777,
    });
    application.store.submit('jobsearch', 'job-search', {
      idempotencyKey: 'shutdown-unstarted-snapshot', type: 'notification',
      schema: {
        schemaVersion: 1, revision: 1, title: 'Second', body: 'Queued',
        effect: 'Preserve unstarted record', acknowledgeLabel: 'Acknowledge',
      },
      destination: { chatId: -100_123, threadId: 42 }, allowedUserId: 777,
    });

    const delivery = application.runtime.deliverPending();
    await deliveryStarted;
    const selected = application.store.listInteractions('jobsearch', 'job-search', { states: ['delivery_uncertain', 'queued'] });
    const activeRecord = selected.find((interaction) => interaction.state === 'delivery_uncertain');
    const queued = selected.find((interaction) => interaction.state === 'queued');
    if (activeRecord === undefined || queued === undefined) throw new Error('expected an active and a queued interaction');
    expect(activeRecord.state).toBe('delivery_uncertain');
    expect(queued.state).toBe('queued');
    const shutdown = application.shutdown();
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseDelivery();
    await Promise.all([delivery, shutdown]);
    await expect(application.finished).resolves.toBeUndefined();

    expect(sends).toBe(1);
    expect(maxActive).toBe(1);
    expect(active).toBe(0);
    expect(bot.started).toBe(false);
    await expect(stat(config.socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const readback = new Database(config.databasePath, { readonly: true });
    try {
      expect(readback.prepare('SELECT id, state, message_id FROM interactions WHERE id IN (?, ?) ORDER BY id').all(
        activeRecord.interactionId,
        queued.interactionId,
      )).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: activeRecord.interactionId, state: 'delivered', message_id: 9101 }),
        expect.objectContaining({ id: queued.interactionId, state: 'queued', message_id: null }),
      ]));
    } finally {
      readback.close();
    }
  });

  it('cleans sockets, store, and active delivery after a delayed poller failure', async () => {
    const { config } = await fixture();
    const bot = new FakeBot();
    let releaseDelivery!: () => void;
    let deliveryStarted!: () => void;
    const deliveryGate = new Promise<void>((resolve) => { releaseDelivery = resolve; });
    const deliveryStartedPromise = new Promise<void>((resolve) => { deliveryStarted = resolve; });
    const transport: TelegramTransport = {
      async sendMessage(input) {
        deliveryStarted();
        await deliveryGate;
        return { messageId: 9002, chatId: input.chatId, threadId: input.threadId };
      },
    };
    const application = createInteractionApplication(config, { bot, transport });
    await application.runtime.start();

    expect((await stat(config.socketPath)).mode & 0o777).toBe(0o600);
    await expect(socketRequest(config.socketPath, { op: 'heartbeat' })).resolves.toMatchObject({ ok: true });
    application.store.submit('jobsearch', 'job-search', {
      idempotencyKey: 'shutdown-waits-delivery',
      type: 'notification',
      schema: {
        schemaVersion: 1,
        revision: 1,
        title: 'Delivery',
        body: 'Fixture',
        effect: 'Verify shutdown waits',
        acknowledgeLabel: 'Acknowledge',
      },
      destination: { chatId: -100_123, threadId: 42 },
      allowedUserId: 777,
    });
    const delivery = application.runtime.deliverPending();
    await deliveryStartedPromise;
    const failure = new Error('delayed poller failure');
    bot.fail(failure);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(application.store.health().integrity).toBe('ok');
    await expect(stat(config.socketPath)).resolves.toBeTruthy();
    releaseDelivery();
    await delivery;
    await expect(application.finished).rejects.toBe(failure);
    await expect(stat(config.socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(bot.started).toBe(false);
    expect(() => application.store.health()).toThrow(/database connection is not open/u);
  });

  it('keeps the receiver healthy when startup delivery records a definite failure outcome', async () => {
    const { config } = await fixture();
    const bot = new FakeBot();
    let attempts = 0;
    const transport: TelegramTransport = {
      async sendMessage() {
        attempts += 1;
        throw new TelegramDeliveryError('startup delivery failed');
      },
    };
    const application = createInteractionApplication(config, { bot, transport });
    application.store.submit('jobsearch', 'job-search', {
      idempotencyKey: 'startup-delivery-failure',
      type: 'notification',
      schema: {
        schemaVersion: 1,
        revision: 1,
        title: 'Delivery',
        body: 'Fixture',
        effect: 'Exercise startup cleanup',
        acknowledgeLabel: 'Acknowledge',
      },
      destination: { chatId: -100_123, threadId: 42 },
      allowedUserId: 777,
    });

    await application.runtime.start();
    await expect.poll(() => application.store.findByIdempotency('jobsearch', 'job-search', 'startup-delivery-failure')?.state, {
      timeout: 2_000,
    }).toBe('failed');
    expect(application.store.findByIdempotency('jobsearch', 'job-search', 'startup-delivery-failure')).toMatchObject({ state: 'failed' });
    expect(attempts).toBe(3);
    expect(await socketRequest(config.socketPath, { op: 'heartbeat' })).toMatchObject({ ok: true });
    expect(bot.started).toBe(true);
    expect(application.store.health().integrity).toBe('ok');
    await application.shutdown();
    await expect(application.finished).resolves.toBeUndefined();
  });

  it('keeps the receiver healthy when startup delivery records an unknown hold', async () => {
    const { config } = await fixture();
    const bot = new FakeBot();
    let attempts = 0;
    const transport: TelegramTransport = {
      async sendMessage() {
        attempts += 1;
        throw new Error('unknown startup outcome');
      },
    };
    const application = createInteractionApplication(config, { bot, transport });
    const interaction = application.store.submit('jobsearch', 'job-search', {
      idempotencyKey: 'startup-unknown-delivery', type: 'notification',
      schema: {
        schemaVersion: 1, revision: 1, title: 'Delivery', body: 'Fixture',
        effect: 'Exercise unknown startup hold', acknowledgeLabel: 'Acknowledge',
      },
      destination: { chatId: -100_123, threadId: 42 }, allowedUserId: 777,
    });

    await expect(application.runtime.start()).resolves.toBeUndefined();
    expect(application.store.getInteraction(interaction.interactionId).state).toBe('delivery_uncertain');
    expect(application.store.listPendingDelivery().map((item) => item.interactionId)).not.toContain(interaction.interactionId);
    expect(attempts).toBe(1);
    expect(await socketRequest(config.socketPath, { op: 'heartbeat' })).toMatchObject({ ok: true });
    expect(bot.started).toBe(true);
    await application.shutdown();
    await expect(application.finished).resolves.toBeUndefined();
  });

  it('surfaces startup admission storage failures and closes the control socket and SQLite', async () => {
    const { config } = await fixture();
    const bot = new FakeBot();
    const transport = new FakeTransport();
    const application = createInteractionApplication(config, { bot, transport });
    const interaction = application.store.submit('jobsearch', 'job-search', {
      idempotencyKey: 'startup-admission-trigger', type: 'notification',
      schema: {
        schemaVersion: 1, revision: 1, title: 'Delivery', body: 'Fixture',
        effect: 'Exercise internal startup failure', acknowledgeLabel: 'Acknowledge',
      },
      destination: { chatId: -100_123, threadId: 42 }, allowedUserId: 777,
    });
    const trigger = new Database(config.databasePath);
    trigger.exec("CREATE TRIGGER reject_admission BEFORE UPDATE OF state ON interactions WHEN NEW.state = 'delivery_uncertain' BEGIN SELECT RAISE(ABORT, 'startup admission trigger fault'); END");
    trigger.close();

    await expect(application.runtime.start()).rejects.toThrow('startup admission trigger fault');
    await expect(application.finished).rejects.toThrow('startup admission trigger fault');
    const receipt = new Database(config.databasePath, { readonly: true });
    expect(receipt.prepare('SELECT state FROM interactions WHERE id = ?').get(interaction.interactionId)).toEqual({ state: 'queued' });
    receipt.close();
    expect(transport.calls).toEqual([]);
    expect(bot.started).toBe(false);
    await expect(stat(config.socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(() => application.store.health()).toThrow(/database connection is not open/u);
  });

  it('keeps application lifetime healthy after scheduled delivery exhausts recorded retries', async () => {
    const { config } = await fixture();
    const bot = new FakeBot();
    let attempts = 0;
    const transport: TelegramTransport = {
      async sendMessage() {
        attempts += 1;
        throw new TelegramDeliveryError('timer attempt failed');
      },
    };
    const application = createInteractionApplication({ ...config, deliveryIntervalMs: 100 }, { bot, transport });
    await application.runtime.start();
    application.store.submit('jobsearch', 'job-search', {
      idempotencyKey: 'timer-delivery-failure',
      type: 'notification',
      schema: {
        schemaVersion: 1,
        revision: 1,
        title: 'Delivery',
        body: 'Fixture',
        effect: 'Exercise timer failure',
        acknowledgeLabel: 'Acknowledge',
      },
      destination: { chatId: -100_123, threadId: 42 },
      allowedUserId: 777,
    });

    await expect.poll(() => application.store.findByIdempotency('jobsearch', 'job-search', 'timer-delivery-failure')?.state, {
      timeout: 2_000,
    }).toBe('failed');
    expect(attempts).toBe(3);
    expect(application.store.findByIdempotency('jobsearch', 'job-search', 'timer-delivery-failure')).toMatchObject({ state: 'failed' });
    expect(await socketRequest(config.socketPath, { op: 'heartbeat' })).toMatchObject({ ok: true });
    expect(bot.started).toBe(true);
    await application.shutdown();
    await expect(application.finished).resolves.toBeUndefined();
    expect(bot.started).toBe(false);
    await expect(stat(config.socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

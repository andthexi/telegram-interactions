import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GrammyError } from 'grammy';

import { ResultLifecycle } from '../src/lifecycle.js';
import { InteractionStore } from '../src/store.js';
import type { SubmissionRequest } from '../src/store.js';
import {
  DeliveryFailed,
  PendingReceiptPersistenceError,
  RecordedDeliveryOutcome,
  TelegramDelivery,
  TelegramDeliveryError,
  TelegramRenderer,
  GrammyTransport,
  interactionActions,
} from '../src/telegram.js';
import type { InlineButton, SentMessage, TelegramTransport } from '../src/telegram.js';

const common = {
  schemaVersion: 1 as const,
  revision: 1,
  title: 'Fixture title',
  body: 'Fixture body',
  effect: 'Fixture effect',
};
const option = (value: string, label: string) => ({ value, label, effect: `Records ${label}.` });

const submission = (type: SubmissionRequest['type'], schema: SubmissionRequest['schema']): SubmissionRequest => ({
  idempotencyKey: `packet-${type}`,
  type,
  schema,
  destination: { chatId: -100_123, threadId: 42 },
  allowedUserId: 777,
});

const storedDeliveryAttemptStatuses = (path: string, interactionId: string): string[] => {
  const database = new Database(path);
  try {
    return (database
      .prepare('SELECT status FROM delivery_attempts WHERE interaction_id = ? ORDER BY attempt_number')
      .all(interactionId) as Array<{ status: string }>).map(({ status }) => status);
  } finally {
    database.close();
  }
};

const lifecycleReadbacks: Record<string, unknown>[] = [];

class FakeTransport implements TelegramTransport {
  calls = 0;
  lastButtons: InlineButton[][] = [];

  constructor(
    private failuresBeforeSuccess = 0,
    private readonly uncertain = false,
    private readonly onSend?: () => void,
    private readonly failureFactory?: () => Error,
  ) {}

  async sendMessage(input: {
    chatId: number;
    threadId: number | null;
    text: string;
    buttons: InlineButton[][];
  }): Promise<SentMessage> {
    this.calls += 1;
    this.lastButtons = input.buttons;
    this.onSend?.();
    if (this.calls <= this.failuresBeforeSuccess) {
      throw this.failureFactory?.() ?? new TelegramDeliveryError('fixture_failure', { uncertain: this.uncertain });
    }
    return { messageId: 9_001, chatId: input.chatId, threadId: input.threadId };
  }
}

describe('Telegram rendering and delivery', () => {
  let directory: string;
  let store: InteractionStore;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'telegram-render-'));
    store = new InteractionStore(join(directory, 'interactions.db'));
  });

  afterEach(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
    const readbackPath = process.env.TELEGRAM_U5_READBACK_PATH;
    if (readbackPath !== undefined) {
      await writeFile(readbackPath, `${JSON.stringify(lifecycleReadbacks, null, 2)}\n`, { mode: 0o600 });
    }
  });

  it.each([
    ['notice', common, 0],
    ['notification', { ...common, acknowledgeLabel: 'Acknowledge' }, 1],
    ['single_enum', { ...common, options: [option('remote', 'Remote'), option('hybrid', 'Hybrid')] }, 2],
    ['reply_text', { ...common, minLength: 1, maxLength: 40, submitLabel: 'Reply directly' }, 0],
    ['choice_with_optional_reply', { ...common, options: [option('drop_lead', 'Drop lead'), option('custom_guidance', 'Custom guidance')], replyOption: 'custom_guidance', reply: { minLength: 1, maxLength: 40, submitLabel: 'Send instructions' } }, 2],
  ] as const)('renders one %s card using only opaque callbacks', (kind, schema, expectedRows) => {
    const actions = interactionActions(kind, schema, {});
    const tokens = Object.fromEntries(Object.keys(actions).map((key, index) => [key, `cb_${String(index + 1).padStart(24, '0')}`]));
    const card = new TelegramRenderer().render(kind, schema, {}, tokens);

    expect(card.text).toMatch(/^Fixture title\n\nFixture body/);
    expect(card.buttons).toHaveLength(expectedRows);
    const callbacks = card.buttons.flat().map((button) => button.callbackData);
    expect(callbacks).toEqual(Object.values(tokens));
    expect(callbacks.every((value) => !value.includes('remote') && !value.includes('hybrid'))).toBe(true);
    if (kind === 'reply_text') expect(card.text.toLowerCase()).toContain('direct reply');
  });

  it('keeps the persisted acknowledgement callback compatible with its custom label', async () => {
    const schema = { ...common, acknowledgeLabel: 'Mark as reviewed' };
    const interaction = store.submit('jobsearch', 'job-search', submission('notification', schema));
    const transport = new FakeTransport();
    const delivery = new TelegramDelivery(store, transport, { sleep: async () => undefined });

    await delivery.deliver(interaction.interactionId);

    expect(interactionActions('notification', schema, {})).toEqual({
      ack: { action: 'acknowledge', value: true },
    });
    const button = transport.lastButtons[0]?.[0];
    expect(button?.label).toBe('Mark as reviewed');
    expect(button?.callbackData).toMatch(/^cb_[A-Za-z0-9_-]{16,60}$/);
    const binding = store.activeCallbackBindings(interaction.interactionId).find(({ token }) => token === button?.callbackData);
    expect(binding).toMatchObject({ action: 'acknowledge', value: true, active: true, revision: 1 });
    if (binding === undefined) throw new Error('persisted acknowledgement callback is missing');

    const outcome = new ResultLifecycle(store).handleCallback({
      token: binding.token,
      userId: interaction.allowedUserId,
      chatId: interaction.destination.chatId,
      threadId: interaction.destination.threadId ?? null,
    });

    expect(outcome.result).toEqual({ acknowledged: true });
    expect(store.getInteraction(interaction.interactionId).state).toBe('answered');
    expect(store.pollResults('jobsearch', 'job-search').map(({ result }) => result)).toEqual([
      { acknowledged: true },
    ]);
    lifecycleReadbacks.push({
      kind: 'notification',
      binding: { action: binding.action, value: binding.value, active: binding.active, revision: binding.revision },
      interactionState: store.getInteraction(interaction.interactionId).state,
      result: outcome.result,
      persistedResults: store.pollResults('jobsearch', 'job-search').map(({ result }) => result),
    });
  });

  it('binds and resolves the nonfirst single-enum choice using its declared value', async () => {
    const schema = { ...common, options: [option('remote', 'Remote'), option('hybrid', 'Hybrid')] };
    const interaction = store.submit('jobsearch', 'job-search', submission('single_enum', schema));
    const transport = new FakeTransport();
    const delivery = new TelegramDelivery(store, transport, { sleep: async () => undefined });

    await delivery.deliver(interaction.interactionId);

    expect(interactionActions('single_enum', schema, {})).toEqual({
      'choose:remote': { action: 'choose', value: 'remote' },
      'choose:hybrid': { action: 'choose', value: 'hybrid' },
    });
    const button = transport.lastButtons[1]?.[0];
    expect(button?.label).toBe('Hybrid');
    expect(button?.callbackData).toMatch(/^cb_[A-Za-z0-9_-]{16,60}$/);
    const binding = store.activeCallbackBindings(interaction.interactionId).find(({ token }) => token === button?.callbackData);
    expect(binding).toMatchObject({ action: 'choose', value: 'hybrid', active: true, revision: 1 });
    if (binding === undefined) throw new Error('persisted hybrid callback is missing');

    const outcome = new ResultLifecycle(store).handleCallback({
      token: binding.token,
      userId: interaction.allowedUserId,
      chatId: interaction.destination.chatId,
      threadId: interaction.destination.threadId ?? null,
    });

    expect(outcome.result).toEqual({ value: 'hybrid' });
    expect(store.getInteraction(interaction.interactionId).state).toBe('answered');
    expect(store.pollResults('jobsearch', 'job-search').map(({ result }) => result)).toEqual([
      { value: 'hybrid' },
    ]);
    lifecycleReadbacks.push({
      kind: 'single_enum',
      button: { label: button?.label },
      callbackTokenBound: binding.token === button?.callbackData,
      binding: { action: binding.action, value: binding.value, active: binding.active, revision: binding.revision },
      interactionState: store.getInteraction(interaction.interactionId).state,
      result: outcome.result,
      persistedResults: store.pollResults('jobsearch', 'job-search').map(({ result }) => result),
    });
  });

  it('persists the optional-reply choice before validating and recording its reply', async () => {
    const schema = {
      ...common,
      options: [option('drop_lead', 'Drop lead'), option('custom_guidance', 'Custom guidance')],
      replyOption: 'custom_guidance',
      reply: { minLength: 1, maxLength: 40, submitLabel: 'Send instructions' },
    };
    const interaction = store.submit(
      'jobsearch',
      'job-search',
      submission('choice_with_optional_reply', schema),
    );
    const transport = new FakeTransport();
    const delivery = new TelegramDelivery(store, transport, { sleep: async () => undefined });

    await delivery.deliver(interaction.interactionId);

    const button = transport.lastButtons[1]?.[0];
    expect(button?.label).toBe('Custom guidance');
    expect(button?.callbackData).toMatch(/^cb_[A-Za-z0-9_-]{16,60}$/);
    const binding = store.activeCallbackBindings(interaction.interactionId).find(({ token }) => token === button?.callbackData);
    expect(binding).toMatchObject({ action: 'choose', value: 'custom_guidance', active: true, revision: 1 });
    if (binding === undefined) throw new Error('persisted optional-reply choice callback is missing');

    const advance = new ResultLifecycle(store).handleCallback({
      token: binding.token,
      userId: interaction.allowedUserId,
      chatId: interaction.destination.chatId,
      threadId: interaction.destination.threadId ?? null,
    });
    expect(advance).toMatchObject({ resolved: false, result: null });
    expect(advance.card?.text).toContain('Send instructions: send a direct reply');
    expect(advance.card?.buttons).toEqual([]);
    const awaitingReply = store.getInteraction(interaction.interactionId);
    expect(awaitingReply).toMatchObject({
      state: 'delivered',
      progress: { phase: 'awaiting_reply', selectedValue: 'custom_guidance' },
    });
    expect(store.activeCallbackBindings(interaction.interactionId)).toEqual([]);
    expect(store.pollResults('jobsearch', 'job-search')).toEqual([]);

    const progressed = store.getInteraction(interaction.interactionId);
    if (progressed.messageId === null) throw new Error('optional-reply message id is missing');
    const reply = new ResultLifecycle(store).handleReply({
      userId: interaction.allowedUserId,
      chatId: interaction.destination.chatId,
      threadId: interaction.destination.threadId ?? null,
      replyToMessageId: progressed.messageId,
      text: 'Provide help',
    });

    expect(reply?.result).toEqual({ value: 'custom_guidance', text: 'Provide help' });
    expect(store.getInteraction(interaction.interactionId).state).toBe('answered');
    expect(store.pollResults('jobsearch', 'job-search').map(({ result }) => result)).toEqual([
      { value: 'custom_guidance', text: 'Provide help' },
    ]);
    lifecycleReadbacks.push({
      kind: 'choice_with_optional_reply',
      button: { label: button?.label },
      callbackTokenBound: binding.token === button?.callbackData,
      binding: { action: binding.action, value: binding.value, active: binding.active, revision: binding.revision },
      progressAfterCallback: awaitingReply.progress,
      callbackResult: advance.result,
      replyResult: reply?.result,
      interactionState: store.getInteraction(interaction.interactionId).state,
      persistedResults: store.pollResults('jobsearch', 'job-search').map(({ result }) => result),
    });
  });

  it('advances a multi-field wizard to review and confirmation', () => {
    const schema = {
      ...common,
      fields: [
        { name: 'location', label: 'Location', options: [option('remote', 'Remote'), option('hybrid', 'Hybrid')] },
        { name: 'cadence', label: 'Cadence', options: [option('daily', 'Daily'), option('weekly', 'Weekly')] },
      ],
      reviewLabel: 'Review',
      confirmLabel: 'Confirm',
    };
    const renderer = new TelegramRenderer();
    const render = (progress: Record<string, unknown>) => {
      const actions = interactionActions('multi_enum_object', schema, progress);
      return renderer.render(
        'multi_enum_object',
        schema,
        progress,
        Object.fromEntries(Object.keys(actions).map((key, index) => [key, `cb_${String(index + 1).padStart(24, '0')}`])),
      );
    };

    expect(render({}).text).toContain('Location');
    expect(render({ location: 'remote' }).text).toContain('Cadence');
    const review = render({ location: 'remote', cadence: 'weekly' });
    expect(review.text).toContain('Location: Remote');
    expect(review.text).toContain('Cadence: Weekly');
    expect(review.buttons.flat().map((button) => button.label)).toEqual(['Confirm', 'Start over']);
  });

  it('retries twice then atomically persists the sent-message and callback bindings', async () => {
    const interaction = store.submit(
      'jobsearch',
      'job-search',
      submission('single_enum', {
        ...common,
        options: [option('remote', 'Remote'), option('hybrid', 'Hybrid')],
      }),
    );
    const transport = new FakeTransport(2, false, () => {
      expect(store.getInteraction(interaction.interactionId).state).toBe('delivery_uncertain');
    });
    const delivery = new TelegramDelivery(store, transport, { sleep: async () => undefined });

    const sent = await delivery.deliver(interaction.interactionId);

    expect(sent.messageId).toBe(9_001);
    expect(transport.calls).toBe(3);
    expect(store.getInteraction(interaction.interactionId)).toMatchObject({
      state: 'delivered',
      messageId: 9_001,
      chatId: -100_123,
      threadId: 42,
    });
    const bindings = store.activeCallbackBindings(interaction.interactionId);
    expect(bindings).toHaveLength(2);
    expect(new Set(bindings.map((binding) => binding.action))).toEqual(new Set(['choose']));
    expect(bindings.every((binding) => /^cb_[A-Za-z0-9_-]{16,60}$/.test(binding.token))).toBe(true);

    store.close();
    store = new InteractionStore(join(directory, 'interactions.db'));
    const reopened = store.getInteraction(interaction.interactionId);
    const reopenedBindings = store.activeCallbackBindings(interaction.interactionId);
    expect(reopened).toMatchObject({ state: 'delivered', messageId: sent.messageId });
    expect(reopenedBindings).toEqual(bindings);
    expect(storedDeliveryAttemptStatuses(join(directory, 'interactions.db'), interaction.interactionId)).toEqual([
      'failed',
      'failed',
      'succeeded',
    ]);
    const readbackPath = process.env.TELEGRAM_U2_READBACK_PATH;
    if (readbackPath !== undefined) {
      await writeFile(readbackPath, `${JSON.stringify({ interaction: reopened, bindings: reopenedBindings }, null, 2)}\n`, {
        mode: 0o600,
      });
    }
  });

  it('stops after three confirmed failures and marks exhausted work failed', async () => {
    const interaction = store.submit(
      'jobsearch',
      'job-search',
      submission('notification', { ...common, acknowledgeLabel: 'Acknowledge' }),
    );
    const transport = new FakeTransport(3);
    const delivery = new TelegramDelivery(store, transport, { sleep: async () => undefined });

    await expect(delivery.deliver(interaction.interactionId)).rejects.toThrowError(DeliveryFailed);
    expect(transport.calls).toBe(3);
    expect(store.getInteraction(interaction.interactionId).state).toBe('failed');
    expect(store.activeCallbackBindings(interaction.interactionId)).toEqual([]);
    expect(store.listPendingDelivery().map((item) => item.interactionId)).not.toContain(interaction.interactionId);
    expect(storedDeliveryAttemptStatuses(join(directory, 'interactions.db'), interaction.interactionId)).toEqual([
      'failed',
      'failed',
      'failed',
    ]);
  });

  it('does not retry an unknown transport outcome and reopened holds cannot be resent', async () => {
    const interaction = store.submit(
      'jobsearch',
      'job-search',
      submission('notification', { ...common, acknowledgeLabel: 'Acknowledge' }),
    );
    const transport = new FakeTransport(1, true);
    const delivery = new TelegramDelivery(store, transport, { sleep: async () => undefined });

    await expect(delivery.deliver(interaction.interactionId)).rejects.toBeInstanceOf(RecordedDeliveryOutcome);
    expect(transport.calls).toBe(1);
    expect(store.getInteraction(interaction.interactionId).state).toBe('delivery_uncertain');
    expect(store.listPendingDelivery().map((item) => item.interactionId)).not.toContain(interaction.interactionId);

    store.close();
    store = new InteractionStore(join(directory, 'interactions.db'));
    const restartedTransport = new FakeTransport();
    const restartedDelivery = new TelegramDelivery(store, restartedTransport, { sleep: async () => undefined });
    await expect(restartedDelivery.deliver(interaction.interactionId)).rejects.toThrowError(DeliveryFailed);
    expect(restartedTransport.calls).toBe(0);
  });

  it('does not infer a definite rejection from arbitrary transport error text', async () => {
    const interaction = store.submit(
      'jobsearch',
      'job-search',
      submission('notification', { ...common, acknowledgeLabel: 'Acknowledge' }),
    );
    const transport = new FakeTransport(1, false, undefined, () => new Error('HTTP 400 rejected'));
    const delivery = new TelegramDelivery(store, transport, { sleep: async () => undefined });

    await expect(delivery.deliver(interaction.interactionId)).rejects.toThrowError(DeliveryFailed);
    expect(transport.calls).toBe(1);
    expect(store.getInteraction(interaction.interactionId).state).toBe('delivery_uncertain');
  });

  it('retries a definite passive-notice rejection within the shared three-attempt bound', async () => {
    const interaction = store.submit('jobsearch', 'job-search', submission('notice', common));
    const transport = new FakeTransport(2);
    const delivery = new TelegramDelivery(store, transport, { sleep: async () => undefined });

    const sent = await delivery.deliver(interaction.interactionId);
    expect(transport.calls).toBe(3);
    expect(transport.lastButtons).toEqual([]);
    expect(store.getInteraction(interaction.interactionId)).toMatchObject({ state: 'delivered', messageId: sent.messageId });
    expect(store.activeCallbackBindings(interaction.interactionId)).toEqual([]);
    expect(store.pollResults('jobsearch', 'job-search')).toEqual([]);
    expect(store.listInteractions('jobsearch', 'job-search', { states: ['delivered'] })).toContainEqual(
      expect.objectContaining({ interactionId: interaction.interactionId }),
    );
    expect(storedDeliveryAttemptStatuses(join(directory, 'interactions.db'), interaction.interactionId)).toEqual([
      'failed',
      'failed',
      'succeeded',
    ]);
  });

  it('marks a passive notice failed after three definite rejections', async () => {
    const interaction = store.submit('jobsearch', 'job-search', submission('notice', common));
    const transport = new FakeTransport(3);
    const delivery = new TelegramDelivery(store, transport, { sleep: async () => undefined });

    await expect(delivery.deliver(interaction.interactionId)).rejects.toBeInstanceOf(RecordedDeliveryOutcome);
    expect(transport.calls).toBe(3);
    expect(store.getInteraction(interaction.interactionId).state).toBe('failed');
    expect(store.listPendingDelivery().map((item) => item.interactionId)).not.toContain(interaction.interactionId);
    expect(store.pollResults('jobsearch', 'job-search')).toEqual([]);
    expect(storedDeliveryAttemptStatuses(join(directory, 'interactions.db'), interaction.interactionId)).toEqual([
      'failed',
      'failed',
      'failed',
    ]);
  });

  it('does not call transport when the real SQLite admission write fails', async () => {
    const interaction = store.submit(
      'jobsearch',
      'job-search',
      submission('notification', { ...common, acknowledgeLabel: 'Acknowledge' }),
    );
    const database = new Database(join(directory, 'interactions.db'));
    database.exec("CREATE TRIGGER reject_admission BEFORE UPDATE OF state ON interactions WHEN NEW.state = 'delivery_uncertain' BEGIN SELECT RAISE(ABORT, 'fixture admission interruption'); END");
    database.close();
    const transport = new FakeTransport();
    const delivery = new TelegramDelivery(store, transport, { sleep: async () => undefined });

    await expect(delivery.deliver(interaction.interactionId)).rejects.toThrow('fixture admission interruption');
    expect(transport.calls).toBe(0);
    expect(store.getInteraction(interaction.interactionId).state).toBe('queued');

    const repair = new Database(join(directory, 'interactions.db'));
    repair.exec('DROP TRIGGER reject_admission');
    repair.close();
  });


  it('persists the exact confirmed receipt on retry without another transport send', async () => {
    const interaction = store.submit(
      'jobsearch',
      'job-search',
      submission('notification', { ...common, acknowledgeLabel: 'Acknowledge' }),
    );
    const database = new Database(join(directory, 'interactions.db'));
    database.exec("CREATE TRIGGER reject_finalization BEFORE UPDATE OF state ON interactions WHEN NEW.state = 'delivered' BEGIN SELECT RAISE(ABORT, 'fixture receipt persistence interruption'); END");
    database.close();
    const tokens: string[] = [];
    const transport = new FakeTransport();
    const delivery = new TelegramDelivery(store, transport, {
      sleep: async () => undefined,
      tokenFactory: () => {
        const token = `cb_${String(tokens.length + 1).padStart(24, '0')}`;
        tokens.push(token);
        return token;
      },
    });

    await expect(delivery.deliver(interaction.interactionId)).rejects.toBeInstanceOf(PendingReceiptPersistenceError);
    expect(transport.calls).toBe(1);
    expect(store.getInteraction(interaction.interactionId).state).toBe('delivery_uncertain');
    const sentButtons = structuredClone(transport.lastButtons);
    expect(sentButtons.flat().map((button) => button.callbackData)).toEqual(tokens);

    expect(() => delivery.retryPendingReceiptPersistence()).toThrow(PendingReceiptPersistenceError);
    expect(store.getInteraction(interaction.interactionId).state).toBe('delivery_uncertain');
    const repair = new Database(join(directory, 'interactions.db'));
    repair.exec('DROP TRIGGER reject_finalization');
    repair.close();
    delivery.retryPendingReceiptPersistence();
    expect(store.getInteraction(interaction.interactionId)).toMatchObject({
      state: 'delivered', messageId: 9_001, chatId: -100_123, threadId: 42,
    });
    expect(store.activeCallbackBindings(interaction.interactionId).map((binding) => binding.token)).toEqual(tokens);
    expect(transport.calls).toBe(1);
    expect(tokens).toHaveLength(1);
    expect(store.getInteraction(interaction.interactionId)).toMatchObject({
      state: 'delivered', messageId: 9_001, chatId: -100_123, threadId: 42,
    });
    expect(store.activeCallbackBindings(interaction.interactionId).map((binding) => binding.token)).toEqual(tokens);

    store.close();
    store = new InteractionStore(join(directory, 'interactions.db'));
    const restartedTransport = new FakeTransport();
    const restartedDelivery = new TelegramDelivery(store, restartedTransport, { sleep: async () => undefined });
    await expect(restartedDelivery.deliver(interaction.interactionId)).rejects.toThrowError(DeliveryFailed);
    expect(restartedTransport.calls).toBe(0);
  });

  it('does not resend a receipt lost from memory when the held row is reopened in a new delivery object', async () => {
    const interaction = store.submit(
      'jobsearch',
      'job-search',
      submission('notification', { ...common, acknowledgeLabel: 'Acknowledge' }),
    );
    const database = new Database(join(directory, 'interactions.db'));
    database.exec("CREATE TRIGGER reject_finalization BEFORE UPDATE OF state ON interactions WHEN NEW.state = 'delivered' BEGIN SELECT RAISE(ABORT, 'fixture receipt persistence interruption'); END");
    database.close();
    const transport = new FakeTransport();
    const delivery = new TelegramDelivery(store, transport, { sleep: async () => undefined });

    await expect(delivery.deliver(interaction.interactionId)).rejects.toBeInstanceOf(PendingReceiptPersistenceError);
    expect(transport.calls).toBe(1);
    store.close();
    store = new InteractionStore(join(directory, 'interactions.db'));
    const restartedTransport = new FakeTransport();
    const restartedDelivery = new TelegramDelivery(store, restartedTransport, { sleep: async () => undefined });

    await expect(restartedDelivery.deliver(interaction.interactionId)).rejects.toThrowError(DeliveryFailed);
    expect(restartedTransport.calls).toBe(0);
    expect(store.getInteraction(interaction.interactionId).state).toBe('delivery_uncertain');
  });

  it('serializes concurrent calls for the same interaction in one delivery object', async () => {
    const interaction = store.submit(
      'jobsearch',
      'job-search',
      submission('notification', { ...common, acknowledgeLabel: 'Acknowledge' }),
    );
    let unblock: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const transport: TelegramTransport = {
      async sendMessage(input) {
        await blocked;
        return { messageId: 9_001, chatId: input.chatId, threadId: input.threadId };
      },
    };
    const delivery = new TelegramDelivery(store, transport);
    const first = delivery.deliver(interaction.interactionId);
    await expect(delivery.deliver(interaction.interactionId)).rejects.toThrowError(DeliveryFailed);
    unblock?.();
    await expect(first).resolves.toMatchObject({ messageId: 9_001 });
  });

  it('does not send when a prior call exhausted the definite-failure limit', async () => {
    const interaction = store.submit(
      'jobsearch',
      'job-search',
      submission('notification', { ...common, acknowledgeLabel: 'Acknowledge' }),
    );
    const transport = new FakeTransport(3);
    const delivery = new TelegramDelivery(store, transport, { sleep: async () => undefined });

    await expect(delivery.deliver(interaction.interactionId)).rejects.toThrowError(DeliveryFailed);
    expect(transport.calls).toBe(3);
    await expect(delivery.deliver(interaction.interactionId)).rejects.toThrowError(DeliveryFailed);
    expect(transport.calls).toBe(3);
    expect(store.getInteraction(interaction.interactionId).state).toBe('failed');
  });

  it('classifies only genuine grammY 4xx API errors as definite rejections', async () => {
    const input = { chatId: -100_123, threadId: null, text: 'text', buttons: [] };
    const apiError = new GrammyError(
      'Bad Request',
      { ok: false, error_code: 400, description: 'Bad Request' },
      'sendMessage',
      {},
    );
    const definite = new GrammyTransport({ sendMessage: async () => { throw apiError; } });
    await expect(definite.sendMessage(input)).rejects.toMatchObject({ uncertain: false, code: 'telegram_api_rejected' });

    const serverError = new GrammyError(
      'Internal Server Error',
      { ok: false, error_code: 500, description: 'Internal Server Error' },
      'sendMessage',
      {},
    );
    const uncertain = new GrammyTransport({ sendMessage: async () => { throw serverError; } });
    await expect(uncertain.sendMessage(input)).rejects.toMatchObject({ uncertain: true, code: 'telegram_transport_uncertain' });

    const httpRejected = new GrammyTransport({
      sendMessage: async () => { throw new Error('HTTP 400 Bad Request'); },
    });
    await expect(httpRejected.sendMessage(input)).rejects.toMatchObject({
      uncertain: true,
      code: 'telegram_transport_uncertain',
    });
  });
});

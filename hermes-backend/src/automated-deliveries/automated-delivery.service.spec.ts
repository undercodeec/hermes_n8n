/* eslint-disable
  @typescript-eslint/no-unsafe-argument,
  @typescript-eslint/no-unsafe-assignment,
  @typescript-eslint/no-unsafe-call,
  @typescript-eslint/no-unsafe-member-access,
  @typescript-eslint/no-unsafe-return,
  @typescript-eslint/require-await
  -- This test uses a deliberately dynamic in-memory Prisma transaction double. */
import { MetaSendError, MetaService } from '../meta/meta.service';
import { ConfigService } from '@nestjs/config';
import { AutomatedDeliveryService } from './automated-delivery.service';
import { PrismaService } from '../prisma/prisma.service';
import { PrepareAutomatedDeliveryBatch } from './automated-delivery.types';

type Row = Record<string, any>;

class DeliveryStore {
  rows: Row[] = [];
  messages: Row[] = [];
  failNextClaimTransaction = false;
  failConfirmationTransaction = false;
  conversation = { id: 'conversation-1', status: 'ACTIVE' };
  contact = {
    id: 'contact-1',
    waId: '593991234567',
    marketingConsentStatus: 'OPTED_IN',
  };
  handoff: Row | null = null;
  source = inbound('inbound-1', new Date());
  latestInbound = this.source;

  private matches(row: Row, where: Row): boolean {
    return Object.entries(where).every(([key, expected]) => {
      if (key === 'OR')
        return expected.some((part: Row) => this.matches(row, part));
      if (expected && typeof expected === 'object' && 'lt' in expected) {
        return row[key] != null && row[key] < expected.lt;
      }
      if (expected && typeof expected === 'object' && 'gt' in expected) {
        return row[key] != null && row[key] > expected.gt;
      }
      if (expected && typeof expected === 'object' && 'in' in expected) {
        return expected.in.includes(row[key]);
      }
      if (expected && typeof expected === 'object' && 'path' in expected) {
        return row[key]?.[expected.path[0]] === expected.equals;
      }
      return expected instanceof Date && row[key] instanceof Date
        ? row[key].getTime() === expected.getTime()
        : row[key] === expected;
    });
  }

  private apply(row: Row, data: Row) {
    for (const [key, value] of Object.entries(data)) {
      row[key] =
        value && typeof value === 'object' && 'increment' in value
          ? (row[key] || 0) + value.increment
          : value;
    }
    row.updatedAt = new Date();
  }

  readonly prisma = {
    automatedDelivery: {
      upsert: jest.fn(async ({ where, create }: Row) => {
        const existing = this.rows.find(
          (row) => row.operationKey === where.operationKey,
        );
        if (existing) return existing;
        const row = {
          id: `delivery-${this.rows.length + 1}`,
          status: 'PREPARED',
          attempts: 0,
          claimToken: null,
          claimExpiresAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...create,
        };
        this.rows.push(row);
        return row;
      }),
      findMany: jest.fn(async ({ where, take, orderBy }: Row) =>
        this.rows
          .filter((row) => this.matches(row, where || {}))
          .sort((a, b) =>
            Array.isArray(orderBy)
              ? a.updatedAt.getTime() - b.updatedAt.getTime() ||
                a.id.localeCompare(b.id)
              : a.partIndex - b.partIndex,
          )
          .slice(0, take),
      ),
      findUnique: jest.fn(async ({ where }: Row) =>
        this.rows.find((row) =>
          where.id
            ? row.id === where.id
            : row.operationKey === where.operationKey,
        ),
      ),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const matching = this.rows.filter((row) => this.matches(row, where));
        matching.forEach((row) => this.apply(row, data));
        return { count: matching.length };
      }),
      update: jest.fn(async ({ where, data }: Row) => {
        const row = this.rows.find((candidate) => candidate.id === where.id);
        if (!row) throw new Error('delivery missing');
        this.apply(row, data);
        return row;
      }),
    },
    conversation: {
      findUnique: jest.fn(async () => this.conversation),
    },
    contact: {
      findUnique: jest.fn(async () => this.contact),
    },
    humanHandoff: {
      findFirst: jest.fn(async () => this.handoff),
    },
    message: {
      findUnique: jest.fn(async () => this.source),
      findFirst: jest.fn(async () => this.latestInbound),
      create: jest.fn(async ({ data }: Row) => {
        const message = { id: `outbound-${this.messages.length + 1}`, ...data };
        this.messages.push(message);
        return message;
      }),
    },
    $executeRaw: jest.fn(async () => undefined),
    $queryRaw: jest.fn(async () => [{ acquired: true }]),
    $transaction: jest.fn(
      async (callback: (tx: Row) => unknown): Promise<unknown> => {
        if (this.failNextClaimTransaction && this.rows.length > 0) {
          this.failNextClaimTransaction = false;
          throw new Error('claim transaction failed');
        }
        if (
          this.failConfirmationTransaction &&
          this.rows.some((row) => row.status === 'DISPATCHING')
        ) {
          this.failConfirmationTransaction = false;
          throw new Error('confirmation transaction failed');
        }
        return callback(this.prisma);
      },
    ),
  };
}

function inbound(id: string, receivedAt: Date): Row {
  return {
    id,
    conversationId: 'conversation-1',
    direction: 'INBOUND',
    createdAt: receivedAt,
    rawPayload: { timestamp: String(Math.floor(receivedAt.getTime() / 1000)) },
  };
}

function batch(...contents: string[]): PrepareAutomatedDeliveryBatch {
  return {
    deliveryKind: 'HERMES_REPLY',
    conversationId: 'conversation-1',
    contactId: 'contact-1',
    sourceMessageId: 'inbound-1',
    sender: 'HERMES',
    allowHandedOff: false,
    parts: contents.map((content, partIndex) => ({ partIndex, content })),
  };
}

function confirmedMetaResponse(wamid: string) {
  return {
    messaging_product: 'whatsapp',
    contacts: [{ input: '593991234567', wa_id: '593991234567' }],
    messages: [{ id: wamid }],
  };
}

function preparedRow(overrides: Row = {}): Row {
  return {
    id: 'delivery-1',
    operationKey: 'inbound-1:HERMES_REPLY:0',
    deliveryKind: 'HERMES_REPLY',
    partIndex: 0,
    conversationId: 'conversation-1',
    contactId: 'contact-1',
    sourceMessageId: 'inbound-1',
    sender: 'HERMES',
    content: 'respuesta',
    allowHandedOff: false,
    status: 'PREPARED',
    attempts: 0,
    claimToken: null,
    claimExpiresAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function expiredDispatchingRow(): Row {
  return preparedRow({
    status: 'DISPATCHING',
    claimToken: 'expired-claim',
    claimExpiresAt: new Date(Date.now() - 1_000),
  });
}

describe('AutomatedDeliveryService', () => {
  let store: DeliveryStore;
  let meta: { sendTextMessage: jest.Mock; sendVoiceNote: jest.Mock };
  let service: AutomatedDeliveryService;

  it('reports persisted confirmations by part, including recovery and previously confirmed sends', async () => {
    const input = batch('Presentación general.', 'Precio autorizado.');
    input.parts[0].metadata = {
      commercialResolution: { pendingQuestions: ['price'] },
    };
    await service.prepareBatch(input);
    expect(await service.getBatchProgress('inbound-1')).toEqual({
      metadata: input.parts[0].metadata,
      confirmedPartIndexes: [],
    });
    store.rows[0].status = 'CONFIRMED';
    store.rows[0].wamid = 'wamid.first';
    expect(
      (await service.getBatchProgress('inbound-1'))?.confirmedPartIndexes,
    ).toEqual([0]);
    await service.recoverBatch('inbound-1');
    expect(
      (await service.getBatchProgress('inbound-1'))?.confirmedPartIndexes,
    ).toEqual([0, 1]);
    await service.recoverBatch('inbound-1');
    expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  beforeEach(() => {
    store = new DeliveryStore();
    meta = {
      sendTextMessage: jest
        .fn()
        .mockResolvedValue(confirmedMetaResponse('wamid.1')),
      sendVoiceNote: jest
        .fn()
        .mockResolvedValue(confirmedMetaResponse('wamid.voice')),
    };
    service = new AutomatedDeliveryService(
      store.prisma as unknown as PrismaService,
      meta as unknown as MetaService,
    );
  });

  afterEach(() => service.onModuleDestroy());

  it.each([
    'TRANSFER_INSTRUCTIONS',
    'TRANSFER_STATUS',
    'TRANSFER_PROOF_RECEIVED',
    'TRANSFER_DECISION',
  ])(
    'blocks prepared and recovered %s outside the active pilot, then permits recovery',
    async (action) => {
      let allowlist: string | undefined;
      const config = {
        get: (key: string) =>
          key === 'PAYMENTS_TRANSFER_PILOT_MODE'
            ? 'true'
            : key === 'PAYMENTS_TRANSFER_PILOT_ALLOWLIST'
              ? allowlist
              : undefined,
      };
      service = new AutomatedDeliveryService(
        store.prisma as unknown as PrismaService,
        meta as unknown as MetaService,
        config as unknown as ConfigService,
      );
      store.rows.push(
        preparedRow({
          deliveryKind: 'SYSTEM_NOTICE',
          sender: 'SYSTEM',
          metadata: { action },
        }),
      );
      expect((await service.deliverPreparedBatch('inbound-1')).reasonCode).toBe(
        'PAYMENT_PILOT_BLOCKED',
      );
      expect((await service.recoverBatch('inbound-1'))?.reasonCode).toBe(
        'PAYMENT_PILOT_BLOCKED',
      );
      expect(meta.sendTextMessage).not.toHaveBeenCalled();
      expect(store.rows[0].status).toBe('PREPARED');
      allowlist = JSON.stringify([
        { conversationId: 'conversation-1', contactId: 'contact-1' },
      ]);
      await service.recoverBatch('inbound-1');
      expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
    },
  );

  it('does not block ordinary messages in active pilot mode', async () => {
    const config = {
      get: (key: string) =>
        key === 'PAYMENTS_TRANSFER_PILOT_MODE' ? 'true' : undefined,
    };
    service = new AutomatedDeliveryService(
      store.prisma as unknown as PrismaService,
      meta as unknown as MetaService,
      config as unknown as ConfigService,
    );
    store.rows.push(preparedRow());
    await service.deliverPreparedBatch('inbound-1');
    expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('rechecks after claiming and releases the claim before any Meta call', async () => {
    let reads = 0;
    const config = {
      get: (key: string) => {
        if (key === 'PAYMENTS_TRANSFER_PILOT_MODE') return 'true';
        if (key === 'PAYMENTS_TRANSFER_PILOT_ALLOWLIST')
          return ++reads === 1
            ? JSON.stringify([
                { conversationId: 'conversation-1', contactId: 'contact-1' },
              ])
            : undefined;
        return undefined;
      },
    };
    service = new AutomatedDeliveryService(
      store.prisma as unknown as PrismaService,
      meta as unknown as MetaService,
      config as unknown as ConfigService,
    );
    store.rows.push(
      preparedRow({
        deliveryKind: 'SYSTEM_NOTICE',
        sender: 'SYSTEM',
        metadata: { action: 'TRANSFER_DECISION' },
      }),
    );
    expect((await service.deliverPreparedBatch('inbound-1')).reasonCode).toBe(
      'PAYMENT_PILOT_BLOCKED',
    );
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
    expect(store.rows[0].status).toBe('PREPARED');
    expect(store.rows[0].claimToken).toBeNull();
  });

  it('recovers only aged prepared decisions, without dispatching the proof ack or ambiguous rows', async () => {
    const old = new Date(Date.now() - 120_000);
    const decision = (id: string, overrides: Row = {}) =>
      preparedRow({
        id,
        operationKey: id,
        deliveryKind: 'SYSTEM_NOTICE',
        sender: 'SYSTEM',
        partIndex: 1,
        metadata: { action: 'TRANSFER_DECISION' },
        updatedAt: old,
        ...overrides,
      });
    store.rows.push(
      preparedRow({
        id: 'ack',
        deliveryKind: 'SYSTEM_NOTICE',
        sender: 'SYSTEM',
        updatedAt: old,
      }),
    );
    store.rows.push(decision('decision'));
    store.rows.push(decision('ambiguous', { status: 'AMBIGUOUS' }));
    store.rows.push(decision('fresh', { updatedAt: new Date() }));
    store.rows.push(decision('other', { metadata: { action: 'OTHER' } }));
    store.rows.push(decision('exhausted', { attempts: 3 }));
    await service.recoverPreparedTransferDecisions();
    await service.recoverPreparedTransferDecisions();
    expect(store.rows.map((row) => row.status)).toEqual([
      'PREPARED',
      'CONFIRMED',
      'AMBIGUOUS',
      'PREPARED',
      'PREPARED',
      'REJECTED',
    ]);
    expect(store.rows[5].reasonCode).toBe('TRANSFER_DECISION_RETRY_EXHAUSTED');
    expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('advances past a full page of busy locks and wraps to retry them', async () => {
    const old = new Date(Date.now() - 120_000);
    for (let i = 0; i < 11; i++) {
      store.rows.push(
        preparedRow({
          id: `decision-${String(i).padStart(2, '0')}`,
          operationKey: `decision-${i}`,
          deliveryKind: 'SYSTEM_NOTICE',
          sender: 'SYSTEM',
          partIndex: 1,
          metadata: { action: 'TRANSFER_DECISION' },
          updatedAt: old,
        }),
      );
    }
    for (let i = 0; i < 10; i++)
      store.prisma.$queryRaw.mockResolvedValueOnce([{ acquired: false }]);
    await service.recoverPreparedTransferDecisions();
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
    await service.recoverPreparedTransferDecisions();
    expect(store.rows[10].status).toBe('CONFIRMED');
    await service.recoverPreparedTransferDecisions();
    expect(store.rows[0].status).toBe('CONFIRMED');
  });

  it('rechecks eligibility during recovery and skips busy conversations', async () => {
    store.rows.push(
      preparedRow({
        id: 'decision',
        deliveryKind: 'SYSTEM_NOTICE',
        sender: 'SYSTEM',
        partIndex: 1,
        metadata: { action: 'TRANSFER_DECISION' },
        updatedAt: new Date(Date.now() - 120_000),
      }),
    );
    store.prisma.$queryRaw.mockResolvedValueOnce([{ acquired: false }]);
    await service.recoverPreparedTransferDecisions();
    expect(store.rows[0].status).toBe('PREPARED');
    store.contact.marketingConsentStatus = 'OPTED_OUT';
    await service.recoverPreparedTransferDecisions();
    expect(store.rows[0].reasonCode).toBe('CONTACT_OPTED_OUT');
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
  });

  it('permits a separate decision after a suppressed proof ack, but rechecks handoff and opt-out', async () => {
    const notice = {
      ...batch('Comprobante recibido'),
      deliveryKind: 'SYSTEM_NOTICE' as const,
      sender: 'SYSTEM' as const,
    };
    store.handoff = { id: 'handoff-1' };
    await service.prepareBatch(notice);
    await service.deliverPreparedBatch('inbound-1');
    expect(store.rows[0].status).toBe('SUPPRESSED');
    store.handoff = null;
    store.contact.marketingConsentStatus = 'OPTED_OUT';
    await service.prepareBatch({
      ...notice,
      parts: [
        {
          partIndex: 1,
          content: 'Decisión humana',
          metadata: {
            action: 'TRANSFER_DECISION',
            transferPaymentId: 'transfer-1',
          },
        },
      ],
    });
    await service.deliverPreparedBatch('inbound-1');
    expect(store.rows[1].status).toBe('SUPPRESSED');
    expect(store.rows[1].reasonCode).toBe('CONTACT_OPTED_OUT');
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
  });

  it('dispatches a distinct decision after a terminal proof ack when still eligible', async () => {
    const notice = {
      ...batch('Comprobante recibido'),
      deliveryKind: 'SYSTEM_NOTICE' as const,
      sender: 'SYSTEM' as const,
    };
    await service.prepareBatch(notice);
    store.rows[0].status = 'SUPPRESSED';
    await service.prepareBatch({
      ...notice,
      parts: [
        {
          partIndex: 1,
          content: 'Decisión humana',
          metadata: {
            action: 'TRANSFER_DECISION',
            transferPaymentId: 'transfer-1',
          },
        },
      ],
    });
    await service.deliverPreparedBatch('inbound-1');
    expect(store.rows[1].status).toBe('CONFIRMED');
    await service.deliverPreparedBatch('inbound-1');
    expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('notifies a human decision even after a later customer question, without reviving the old receipt', async () => {
    const notice = {
      ...batch('Comprobante recibido'),
      deliveryKind: 'SYSTEM_NOTICE' as const,
      sender: 'SYSTEM' as const,
    };
    await service.prepareBatch(notice);
    store.rows[0].status = 'SUPPRESSED';
    store.latestInbound = {
      ...store.source,
      id: 'later-question',
      createdAt: new Date(store.source.createdAt.getTime() + 1000),
    };
    await service.prepareBatch({
      ...notice,
      parts: [
        {
          partIndex: 1,
          content: 'Pago aprobado por el equipo',
          metadata: {
            action: 'TRANSFER_DECISION',
            transferPaymentId: 'transfer-1',
          },
        },
      ],
    });
    await service.deliverPreparedBatch('inbound-1');
    expect(store.rows[0].status).toBe('SUPPRESSED');
    expect(store.rows[1].status).toBe('CONFIRMED');
    expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('prepares every multipart operation before the first Meta call', async () => {
    const pendingAtFirstSend: number[] = [];
    meta.sendTextMessage.mockImplementation(async () => {
      pendingAtFirstSend.push(store.rows.length);
      return confirmedMetaResponse(`wamid.${pendingAtFirstSend.length}`);
    });
    await service.prepareBatch(batch('uno', 'dos'));
    await service.deliverPreparedBatch('inbound-1');
    expect(pendingAtFirstSend[0]).toBe(2);
  });

  it('sends confirmed OGG media as a voice note while retaining canonical text', async () => {
    store.source.inboundTurnId = 'turn-1';
    store.latestInbound = store.source;
    await service.prepareBatch({
      ...batch('Precio autorizado: USD 360'),
      parts: [
        {
          partIndex: 0,
          content: 'Precio autorizado: USD 360',
          metadata: {
            conversationTurnId: 'turn-1',
            voiceMediaId: 'media-voice-1',
          },
        },
      ],
    });
    await service.deliverPreparedBatch('inbound-1');
    expect(meta.sendVoiceNote).toHaveBeenCalledWith(
      '593991234567',
      'media-voice-1',
    );
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
    expect(store.messages[0]).toEqual(
      expect.objectContaining({
        type: 'AUDIO',
        content: 'Precio autorizado: USD 360',
        wamid: 'wamid.voice',
      }),
    );
  });

  it('lets only one concurrent worker claim an operation', async () => {
    await service.prepareBatch(batch('respuesta'));
    await Promise.all([
      service.deliverPreparedBatch('inbound-1'),
      service.deliverPreparedBatch('inbound-1'),
    ]);
    expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('retries safely when failure is provably before DISPATCHING', async () => {
    store.failNextClaimTransaction = true;
    await service.prepareBatch(batch('respuesta'));
    await expect(service.deliverPreparedBatch('inbound-1')).rejects.toThrow(
      'claim transaction failed',
    );
    expect(store.rows[0].status).toBe('PREPARED');
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
    await service.deliverPreparedBatch('inbound-1');
    expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('treats an unexpected throw after claim as ambiguous', async () => {
    meta.sendTextMessage.mockRejectedValueOnce(
      new Error('process interrupted'),
    );
    await service.prepareBatch(batch('respuesta'));
    await service.deliverPreparedBatch('inbound-1');
    await service.deliverPreparedBatch('inbound-1');
    expect(store.rows[0].status).toBe('AMBIGUOUS');
    expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['NEWER_INBOUND'],
    ['CONTACT_OPTED_OUT'],
    ['HANDOFF_ACTIVE'],
    ['CONVERSATION_NOT_ACTIVE'],
    ['WHATSAPP_TEMPLATE_REQUIRED'],
  ])('suppresses at the final boundary: %s', async (reasonCode) => {
    arrangeEligibilityFailure(store, reasonCode);
    await service.prepareBatch(batch('respuesta'));
    const result = await service.deliverPreparedBatch('inbound-1');
    expect(result).toEqual(
      expect.objectContaining({ terminal: true, reasonCode }),
    );
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
  });

  it('suppresses a prepared commercial reply after a complaint handoff', async () => {
    await service.prepareBatch(batch('respuesta comercial pendiente'));
    store.handoff = { id: 'complaint-handoff', status: 'PENDING' };
    store.conversation.status = 'HANDED_OFF';
    const result = await service.deliverPreparedBatch('inbound-1');
    expect(result.reasonCode).toBe('HANDOFF_ACTIVE');
    expect(store.rows[0].status).toBe('SUPPRESSED');
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
  });

  it('stops a persisted Nous batch at the final Meta claim without resending confirmed parts', async () => {
    const input = batch('parte confirmada', 'parte pendiente');
    input.parts[0].metadata = { conversationEngine: 'nous_hermes' };
    await service.prepareBatch(input);
    store.rows[0].status = 'CONFIRMED';
    store.rows[0].wamid = 'wamid.confirmed';
    service = new AutomatedDeliveryService(
      store.prisma as unknown as PrismaService,
      meta as unknown as MetaService,
      {
        get: jest.fn((key: string, fallback: unknown) =>
          key === 'NOUS_PILOT_OPERATIONS_ENABLED' ? 'false' : fallback,
        ),
      } as unknown as ConfigService,
    );

    const result = await service.deliverPreparedBatch('inbound-1');
    expect(result.reasonCode).toBe('NOUS_PILOT_STOPPED');
    expect(store.rows[0].status).toBe('CONFIRMED');
    expect(store.rows[1].status).toBe('SUPPRESSED');
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
    await service.recoverBatch('inbound-1');
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
  });

  it.each(['0', 'FALSE', ''])(
    'fails closed for a prepared Nous batch when the stop value is %j',
    async (flag) => {
      const input = batch('respuesta pendiente');
      input.parts[0].metadata = { conversationEngine: 'nous_hermes' };
      await service.prepareBatch(input);
      service = new AutomatedDeliveryService(
        store.prisma as unknown as PrismaService,
        meta as unknown as MetaService,
        {
          get: jest.fn((key: string, fallback: unknown) =>
            key === 'NOUS_PILOT_OPERATIONS_ENABLED' ? flag : fallback,
          ),
        } as unknown as ConfigService,
      );

      const result = await service.deliverPreparedBatch('inbound-1');
      expect(result.reasonCode).toBe('NOUS_PILOT_STOPPED');
      expect(store.rows[0].status).toBe('SUPPRESSED');
      expect(meta.sendTextMessage).not.toHaveBeenCalled();
    },
  );

  it('keeps a prepared Gemini reply deliverable while Nous operations are stopped', async () => {
    const input = batch('respuesta Gemini');
    input.parts[0].metadata = { conversationEngine: 'gemini_direct' };
    await service.prepareBatch(input);
    service = new AutomatedDeliveryService(
      store.prisma as unknown as PrismaService,
      meta as unknown as MetaService,
      {
        get: jest.fn((key: string, fallback: unknown) =>
          key === 'NOUS_PILOT_OPERATIONS_ENABLED' ? 'false' : fallback,
        ),
      } as unknown as ConfigService,
    );

    await service.deliverPreparedBatch('inbound-1');
    expect(store.rows[0].status).toBe('CONFIRMED');
    expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    [new MetaSendError('AMBIGUOUS', false, null, 'META_TRANSPORT_ERROR')],
    [new MetaSendError('AMBIGUOUS', false, 500, '500')],
    [new MetaSendError('AMBIGUOUS', false, 200, 'META_WAMID_MISSING')],
  ])(
    'marks an uncertain result ambiguous and never resends it',
    async (error) => {
      meta.sendTextMessage.mockRejectedValueOnce(error);
      await service.prepareBatch(batch('respuesta'));
      await service.deliverPreparedBatch('inbound-1');
      await service.deliverPreparedBatch('inbound-1');
      expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
      expect(store.rows[0].status).toBe('AMBIGUOUS');
    },
  );

  it('returns an explicit 429 to PREPARED for a bounded queue retry', async () => {
    meta.sendTextMessage.mockRejectedValueOnce(
      new MetaSendError('DEFINITIVE_REJECTION', true, 429, '429'),
    );
    await service.prepareBatch(batch('respuesta'));
    await expect(
      service.deliverPreparedBatch('inbound-1'),
    ).rejects.toMatchObject({
      retryable: true,
    });
    expect(store.rows[0].status).toBe('PREPARED');
  });

  it('never retries a canary part after Meta 429', async () => {
    meta.sendTextMessage.mockRejectedValueOnce(
      new MetaSendError('DEFINITIVE_REJECTION', true, 429, '429'),
    );
    const input = batch('respuesta');
    input.parts[0].metadata = {
      f3CapsBudget: {
        maxParts: 1,
        upperBoundUsd: 0.2,
        validUntil: new Date(Date.now() + 60_000).toISOString(),
        serviceWindowExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    await service.prepareBatch(input);
    await service.deliverPreparedBatch('inbound-1');
    await service.recoverBatch('inbound-1');
    expect(store.rows[0].status).toBe('AMBIGUOUS');
    expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('blocks recovery of an expired canary budget before Meta', async () => {
    store.rows.push(
      preparedRow({
        metadata: {
          f3CapsBudget: {
            maxParts: 1,
            upperBoundUsd: 0.2,
            validUntil: new Date(Date.now() - 1_000).toISOString(),
            serviceWindowExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        },
      }),
    );
    await service.recoverBatch('inbound-1');
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
  });

  it('allows one estimated F3 part and blocks it after the activation window', async () => {
    const caps = {
      mode: 'ESTIMATED',
      model: 'gemini-3.8-flash',
      targetConversationId: 'conversation-1',
      maxParts: 1,
      upperBoundUsd: null,
      validUntil: new Date(Date.now() + 60_000).toISOString(),
      serviceWindowExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    store.rows.push(preparedRow({ metadata: { f3CapsBudget: caps } }));
    await service.recoverBatch('inbound-1', true);
    expect(meta.sendTextMessage).toHaveBeenCalledTimes(1);
    expect(store.rows[0].status).toBe('CONFIRMED');

    meta.sendTextMessage.mockClear();
    store.rows = [
      preparedRow({
        metadata: {
          f3CapsBudget: {
            ...caps,
            validUntil: new Date(Date.now() - 1_000).toISOString(),
          },
        },
      }),
    ];
    await service.recoverBatch('inbound-1', true);
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
    expect(store.rows[0].status).toBe('SUPPRESSED');
  });

  it('does not dispatch a canary PREPARED part with an earlier attempt', async () => {
    store.rows.push(
      preparedRow({
        attempts: 1,
        metadata: {
          f3CapsBudget: {
            maxParts: 1,
            upperBoundUsd: 0.2,
            validUntil: new Date(Date.now() + 60_000).toISOString(),
            serviceWindowExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        },
      }),
    );
    await service.recoverBatch('inbound-1');
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
  });

  it('does not recover a F3 batch missing its persisted budget', async () => {
    store.rows.push(preparedRow());
    const result = await service.recoverBatch('inbound-1', true);
    expect(result?.reasonCode).toBe('COST_CAP_NOT_ENFORCEABLE');
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
  });

  it('marks an expired DISPATCHING claim ambiguous on restart', async () => {
    store.rows.push(expiredDispatchingRow());
    await service.onApplicationBootstrap();
    expect(store.rows[0].status).toBe('AMBIGUOUS');
    expect(meta.sendTextMessage).not.toHaveBeenCalled();
  });

  it('resumes a PREPARED batch after worker restart without regenerating it', async () => {
    store.rows.push(preparedRow({ content: 'contenido original' }));
    const result = await service.recoverBatch('inbound-1');
    expect(result).toEqual(
      expect.objectContaining({ handled: true, confirmed: 1 }),
    );
    expect(meta.sendTextMessage).toHaveBeenCalledWith(
      '593991234567',
      'contenido original',
    );
  });

  it('marks persistence failure after a confirmed Meta call ambiguous', async () => {
    meta.sendTextMessage.mockResolvedValue(confirmedMetaResponse('wamid.1'));
    store.failConfirmationTransaction = true;
    await service.prepareBatch(batch('respuesta'));
    await service.deliverPreparedBatch('inbound-1');
    expect(store.rows[0].status).toBe('AMBIGUOUS');
  });
});

function arrangeEligibilityFailure(store: DeliveryStore, reasonCode: string) {
  if (reasonCode === 'NEWER_INBOUND') {
    store.latestInbound = inbound('inbound-2', new Date(Date.now() + 1_000));
  } else if (reasonCode === 'CONTACT_OPTED_OUT') {
    store.contact.marketingConsentStatus = 'OPTED_OUT';
  } else if (reasonCode === 'HANDOFF_ACTIVE') {
    store.handoff = { id: 'handoff-1', status: 'PENDING' };
  } else if (reasonCode === 'CONVERSATION_NOT_ACTIVE') {
    store.conversation.status = 'PAUSED';
  } else if (reasonCode === 'WHATSAPP_TEMPLATE_REQUIRED') {
    const stale = new Date(Date.now() - 24 * 60 * 60 * 1000);
    store.source = inbound('inbound-1', stale);
    store.latestInbound = store.source;
  }
}

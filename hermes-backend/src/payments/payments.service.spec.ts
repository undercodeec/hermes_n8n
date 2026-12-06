/* eslint-disable
  @typescript-eslint/no-unsafe-argument,
  @typescript-eslint/no-unsafe-assignment,
  @typescript-eslint/no-unsafe-call,
  @typescript-eslint/no-unsafe-member-access,
  @typescript-eslint/no-unsafe-return,
  @typescript-eslint/unbound-method
  -- The local lifecycle test uses stateful Prisma transaction doubles. */
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createCipheriv, createHmac } from 'node:crypto';
import {
  AdvertisingConsentChoice,
  AdvertisingEventType,
  ConversationStatus,
  LeadStage,
  MessageDirection,
  MessageSender,
  MessageType,
  TransferPaymentStatus,
} from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import { AdvertisingService } from '../advertising/advertising.service';
import { WebhookService } from '../webhook/webhook.service';
import { MetaService } from '../meta/meta.service';
import { HermesService } from '../hermes/hermes.service';
import { HandoffService } from '../handoff/handoff.service';
import { CampaignsService } from '../campaigns/campaigns.service';
import { AutoReplyService } from '../auto-replies/auto-reply.service';
import { ConversationGuardService } from '../conversation-guard/conversation-guard.service';
import { ConversationEventsService } from '../conversations/conversation-events.service';
import { PrismaService } from '../prisma/prisma.service';
import { LeadsService } from '../leads/leads.service';
import { AutomatedDeliveryService } from '../automated-deliveries/automated-delivery.service';
import { PaymentsService } from './payments.service';
import { TransferIntentPolicy } from './transfer-intent.policy';
import { CommercialPolicyService } from '../hermes/commercial-policy.service';

describe('PaymentsService', () => {
  const message = {
    id: 'proof-1',
    conversationId: 'conversation-1',
    contactId: 'contact-1',
    type: MessageType.IMAGE,
    direction: MessageDirection.INBOUND,
    sender: MessageSender.CONTACT,
    rawPayload: { image: { id: 'media-1', mime_type: 'image/jpeg' } },
  };
  const transfer = {
    id: 'transfer-1',
    conversationId: 'conversation-1',
    contactId: 'contact-1',
    leadId: 'lead-1',
    status: TransferPaymentStatus.INSTRUCTIONS_SENT,
    amountExpected: 1200,
    currency: 'USD',
    sourceMessageId: 'request-1',
  };
  const tx = {
    $executeRaw: jest.fn(),
    transferPayment: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    transferPaymentProofMessage: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn(),
    },
    lead: { findUnique: jest.fn(), update: jest.fn() },
    task: {
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    auditLog: { create: jest.fn() },
    automatedDelivery: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
  const prisma = {
    message: { findUnique: jest.fn() },
    transferPayment: { findUnique: jest.fn(), findFirst: jest.fn() },
    transferPaymentProofMessage: { findUnique: jest.fn() },
    automatedDelivery: { findFirst: jest.fn(), findUnique: jest.fn() },
    $transaction: jest.fn((callback: (client: typeof tx) => unknown) =>
      callback(tx),
    ),
  } as unknown as PrismaService;
  const config = {
    get: jest.fn((key: string) =>
      key === 'PAYMENTS_TRANSFER_ENABLED' ? 'true' : undefined,
    ),
  } as unknown as ConfigService;
  const deliveries = {
    prepareBatch: jest.fn(),
    prepareBatchInTransaction: jest.fn(),
    deliverPreparedBatch: jest.fn().mockResolvedValue({ confirmed: 1 }),
  } as unknown as AutomatedDeliveryService;
  const leads = { recordWonMilestone: jest.fn() } as unknown as LeadsService;
  const events = {
    publishPaymentReviewNeeded: jest.fn().mockResolvedValue(undefined),
  } as unknown as ConversationEventsService;
  const service = new PaymentsService(
    prisma,
    config,
    new TransferIntentPolicy(),
    deliveries,
    leads,
    events,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.message.findUnique as jest.Mock).mockResolvedValue(message);
    tx.transferPayment.findFirst.mockResolvedValue(transfer);
    tx.transferPaymentProofMessage.findUnique.mockResolvedValue(null);
    (
      prisma.transferPaymentProofMessage.findUnique as jest.Mock
    ).mockResolvedValue(null);
    tx.task.findFirst.mockResolvedValue(null);
    tx.transferPaymentProofMessage.upsert.mockResolvedValue({
      messageId: message.id,
    });
  });

  it('asocia una imagen de la conversación y crea una sola tarea sin acceder a media', async () => {
    expect(await service.detectProof(message.id)).toBe(true);
    expect(tx.transferPaymentProofMessage.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: message.id },
        create: { messageId: message.id, transferPaymentId: transfer.id },
      }),
    );
    expect(tx.task.create).toHaveBeenCalledTimes(1);
    expect(tx.lead.update).toHaveBeenCalledWith({
      where: { id: transfer.leadId },
      data: { stage: LeadStage.PAYMENT_REVIEW },
    });
    expect(deliveries.prepareBatchInTransaction).toHaveBeenCalledTimes(1);
    expect(events.publishPaymentReviewNeeded).toHaveBeenCalledWith({
      transferPaymentId: transfer.id,
      conversationId: message.conversationId,
      contactId: message.contactId,
      proofMessageId: message.id,
    });
  });

  it('no duplica tarea ni auditoría al repetir el webhook', async () => {
    tx.transferPaymentProofMessage.findUnique.mockResolvedValue({
      messageId: message.id,
      transferPaymentId: transfer.id,
    });
    expect(await service.detectProof(message.id)).toBe(true);
    expect(tx.transferPaymentProofMessage.upsert).not.toHaveBeenCalled();
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(events.publishPaymentReviewNeeded).not.toHaveBeenCalled();
  });

  it('no pierde el comprobante ni bloquea su acuse si falla Redis', async () => {
    (events.publishPaymentReviewNeeded as jest.Mock).mockRejectedValueOnce(
      new Error('redis unavailable'),
    );
    await expect(service.detectProof(message.id)).resolves.toBe(true);
    expect(deliveries.deliverPreparedBatch).toHaveBeenCalledWith(message.id);
  });

  it('responde a pregunta breve de aprobación sin prometer aprobación antes de revisión humana', async () => {
    (prisma.transferPayment.findFirst as jest.Mock).mockResolvedValue({
      ...transfer,
      status: TransferPaymentStatus.PROOF_RECEIVED,
    });
    const input = {
      conversationId: transfer.conversationId,
      contactId: transfer.contactId,
      sourceMessageId: 'question-1',
      text: '¿ya aprobaron?',
    };
    await expect(service.maybeReplyWithStatus(input)).resolves.toBe(true);
    expect(deliveries.prepareBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [
          expect.objectContaining({
            content: expect.stringContaining('sigue en validación'),
          }),
        ],
      }),
    );
    await expect(
      service.maybeReplyWithStatus({
        ...input,
        text: 'confirmame una cita de pago mañana',
      }),
    ).resolves.toBe(false);
    expect(prisma.transferPayment.findFirst).toHaveBeenCalledTimes(1);
  });

  it('responde aprobado únicamente después de la decisión humana guardada', async () => {
    const input = {
      conversationId: transfer.conversationId,
      contactId: transfer.contactId,
      sourceMessageId: 'question-2',
      text: '¿lo validaron?',
    };
    (prisma.transferPayment.findFirst as jest.Mock).mockResolvedValueOnce({
      ...transfer,
      status: TransferPaymentStatus.UNDER_REVIEW,
    });
    expect(await service.maybeReplyWithStatus(input)).toBe(true);
    expect(deliveries.prepareBatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        parts: [
          expect.objectContaining({
            content: expect.stringContaining('sigue en validación'),
          }),
        ],
      }),
    );
    (prisma.transferPayment.findFirst as jest.Mock).mockResolvedValueOnce({
      ...transfer,
      status: TransferPaymentStatus.APPROVED,
    });
    expect(await service.maybeReplyWithStatus(input)).toBe(true);
    expect(deliveries.prepareBatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        parts: [
          expect.objectContaining({
            content: 'Tu transferencia fue confirmada por nuestro equipo.',
          }),
        ],
      }),
    );
    (prisma.transferPayment.findFirst as jest.Mock).mockResolvedValueOnce(null);
    expect(await service.maybeReplyWithStatus(input)).toBe(false);
  });

  it('lee estado de entrega de decisión sin exponer metadata ni el snapshot', async () => {
    (prisma.transferPayment.findUnique as jest.Mock).mockResolvedValue({
      ...transfer,
      bankAccountSnapshot: { secret: 'private' },
      proofMessages: [{ messageId: message.id }],
    });
    (prisma.automatedDelivery.findUnique as jest.Mock).mockResolvedValue({
      status: 'SUPPRESSED',
      reasonCode: 'CONTACT_OPTED_OUT',
      confirmedAt: null,
      outboundMessageId: null,
      metadata: {
        action: 'TRANSFER_DECISION',
        transferPaymentId: transfer.id,
        secret: 'hidden',
      },
    });
    const result = await service.getTransfer(transfer.id);
    expect(result).toMatchObject({
      decisionNotice: { status: 'SUPPRESSED', reasonCode: 'CONTACT_OPTED_OUT' },
    });
    expect(result).not.toHaveProperty('bankAccountSnapshot');
    expect(JSON.stringify(result)).not.toContain('hidden');
    expect(prisma.automatedDelivery.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { operationKey: `${message.id}:SYSTEM_NOTICE:1` },
      }),
    );
  });

  it('desempata comprobantes con igual fecha consistentemente al leer el aviso', async () => {
    const receivedAt = new Date('2026-01-01T00:00:00Z');
    const payment = {
      ...transfer,
      proofMessages: [
        { messageId: 'proof-a', receivedAt },
        { messageId: 'proof-z', receivedAt },
      ],
    };
    (prisma.transferPayment.findUnique as jest.Mock).mockResolvedValue(payment);
    (prisma.transferPayment.findFirst as jest.Mock).mockResolvedValue(payment);
    (prisma.automatedDelivery.findUnique as jest.Mock).mockResolvedValue(null);

    await service.getTransfer(transfer.id);
    await service.byConversation(transfer.conversationId);
    const proofQuery = {
      orderBy: [{ receivedAt: 'asc' }, { messageId: 'asc' }],
      select: { messageId: true, receivedAt: true },
    };
    expect(prisma.transferPayment.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ include: { proofMessages: proofQuery } }),
    );
    expect(prisma.transferPayment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ include: { proofMessages: proofQuery } }),
    );
    expect(prisma.automatedDelivery.findUnique).toHaveBeenCalledTimes(2);
    expect(prisma.automatedDelivery.findUnique).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { operationKey: 'proof-z:SYSTEM_NOTICE:1' },
      }),
    );
  });

  it('recognizes a previously recorded proof after the transfer leaves open statuses', async () => {
    tx.transferPayment.findFirst.mockResolvedValue(null);
    (
      prisma.transferPaymentProofMessage.findUnique as jest.Mock
    ).mockResolvedValue({
      messageId: message.id,
    });
    expect(await service.detectProof(message.id)).toBe(true);
    expect(deliveries.prepareBatchInTransaction).not.toHaveBeenCalled();
    expect(deliveries.deliverPreparedBatch).not.toHaveBeenCalled();
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it('no asocia documentos que no sean PDF', async () => {
    (prisma.message.findUnique as jest.Mock).mockResolvedValue({
      ...message,
      type: MessageType.DOCUMENT,
      rawPayload: { document: { mime_type: 'application/msword' } },
    });
    expect(await service.detectProof(message.id)).toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('confirma instrucciones recuperadas sin retroceder un pago ya en revisión', async () => {
    (prisma.transferPayment.findUnique as jest.Mock).mockResolvedValue({
      ...transfer,
      status: TransferPaymentStatus.PROOF_RECEIVED,
      instructionsMessageId: null,
    });
    (prisma.automatedDelivery.findFirst as jest.Mock).mockResolvedValue({
      outboundMessageId: 'outbound-1',
    });
    tx.transferPayment.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    await service.reconcileInstruction(transfer.sourceMessageId);
    expect(tx.transferPayment.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: { instructionsMessageId: 'outbound-1' },
      }),
    );
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it('rechaza aprobación con comprobante de otra conversación', async () => {
    tx.transferPayment.findUnique.mockResolvedValue({
      ...transfer,
      status: TransferPaymentStatus.PROOF_RECEIVED,
    });
    tx.transferPaymentProofMessage.findFirst.mockResolvedValue({
      message: { conversationId: 'other-conversation' },
    });
    await expect(
      service.approve(
        transfer.id,
        {
          expectedStatus: TransferPaymentStatus.PROOF_RECEIVED,
          reviewedProofMessageId: message.id,
          contractReference: 'contract-1',
        },
        'admin-1',
      ),
    ).rejects.toThrow('Comprobante ajeno');
    expect(tx.lead.update).not.toHaveBeenCalled();
  });

  it('serializa comprobante por contacto antes de consultar el pago abierto', async () => {
    await service.detectProof(message.id);
    expect(tx.$executeRaw.mock.calls[0][1]).toBe(message.contactId);
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.transferPayment.findFirst.mock.invocationCallOrder[0],
    );
  });

  it('prepara la decisión y suprime acuses pendientes dentro de la transacción antes de entregar', async () => {
    const payment = {
      ...transfer,
      status: TransferPaymentStatus.PROOF_RECEIVED,
    };
    tx.transferPayment.findUnique.mockResolvedValue(payment);
    tx.transferPayment.update.mockResolvedValue({
      ...payment,
      status: TransferPaymentStatus.REJECTED,
    });
    tx.transferPaymentProofMessage.findFirst.mockResolvedValue({
      messageId: message.id,
    });
    tx.transferPaymentProofMessage.findMany.mockResolvedValue([
      { messageId: message.id },
    ]);
    (prisma.transferPayment.findUnique as jest.Mock).mockResolvedValue({
      ...payment,
      proofs: [],
    });
    await service.reject(
      transfer.id,
      { expectedStatus: payment.status, reviewNote: 'motivo' },
      'admin',
    );
    expect(tx.transferPaymentProofMessage.findFirst).toHaveBeenCalledWith({
      where: { transferPaymentId: transfer.id },
      orderBy: [{ receivedAt: 'desc' }, { messageId: 'desc' }],
      select: { messageId: true },
    });
    expect(tx.automatedDelivery.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          sourceMessageId: { in: [message.id] },
          status: 'PREPARED',
        }),
        data: expect.objectContaining({
          status: 'SUPPRESSED',
          reasonCode: 'TRANSFER_DECIDED',
        }),
      }),
    );
    expect(deliveries.prepareBatchInTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        sourceMessageId: message.id,
        allowHandedOff: false,
        parts: [
          expect.objectContaining({
            partIndex: 1,
            metadata: expect.objectContaining({ action: 'TRANSFER_DECISION' }),
          }),
        ],
      }),
    );
    expect(
      tx.automatedDelivery.updateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(
      (deliveries.prepareBatchInTransaction as jest.Mock).mock
        .invocationCallOrder[0],
    );
    expect(
      (deliveries.prepareBatchInTransaction as jest.Mock).mock
        .invocationCallOrder[0],
    ).toBeLessThan(
      (deliveries.deliverPreparedBatch as jest.Mock).mock
        .invocationCallOrder[0],
    );
  });

  it('propaga fallo de preparación de decisión sin intentar entrega', async () => {
    const payment = {
      ...transfer,
      status: TransferPaymentStatus.PROOF_RECEIVED,
    };
    tx.transferPayment.findUnique.mockResolvedValue(payment);
    tx.transferPayment.update.mockResolvedValue({
      ...payment,
      status: TransferPaymentStatus.REJECTED,
    });
    tx.transferPaymentProofMessage.findFirst.mockResolvedValue({
      messageId: message.id,
    });
    (deliveries.prepareBatchInTransaction as jest.Mock).mockRejectedValueOnce(
      new Error('db unavailable'),
    );
    await expect(
      service.reject(
        transfer.id,
        { expectedStatus: payment.status, reviewNote: 'motivo' },
        'admin',
      ),
    ).rejects.toThrow('db unavailable');
    expect(deliveries.deliverPreparedBatch).not.toHaveBeenCalled();
  });

  it.each(['approve', 'reject', 'startReview'] as const)(
    '%s relee el estado después de tomar el mismo bloqueo de contacto',
    async (operation) => {
      tx.transferPayment.findUnique
        .mockResolvedValueOnce({
          ...transfer,
          status: TransferPaymentStatus.PROOF_RECEIVED,
        })
        .mockResolvedValueOnce({
          ...transfer,
          status: TransferPaymentStatus.APPROVED,
        });
      const request =
        operation === 'approve'
          ? service.approve(
              transfer.id,
              {
                expectedStatus: TransferPaymentStatus.PROOF_RECEIVED,
                reviewedProofMessageId: message.id,
                contractReference: 'contract',
              },
              'admin',
            )
          : operation === 'reject'
            ? service.reject(
                transfer.id,
                {
                  expectedStatus: TransferPaymentStatus.PROOF_RECEIVED,
                  reviewNote: 'motivo',
                },
                'admin',
              )
            : service.startReview(transfer.id, 'admin');
      await expect(request).rejects.toThrow();
      const lockIndex = operation === 'startReview' ? 0 : 1;
      if (lockIndex)
        expect(tx.$executeRaw.mock.calls[0][1]).toBe(transfer.conversationId);
      expect(tx.$executeRaw.mock.calls[lockIndex][1]).toBe(transfer.contactId);
      expect(tx.transferPayment.findUnique).toHaveBeenCalledTimes(2);
      expect(
        tx.transferPayment.findUnique.mock.invocationCallOrder[0],
      ).toBeLessThan(tx.$executeRaw.mock.invocationCallOrder[0]);
      expect(tx.$executeRaw.mock.invocationCallOrder[lockIndex]).toBeLessThan(
        tx.transferPayment.findUnique.mock.invocationCallOrder[1],
      );
      expect(tx.lead.update).not.toHaveBeenCalled();
    },
  );
});

describe('transfer approval with attributed CONTRACT_WON', () => {
  it('keeps one correlated touch, proof, task, conversion and sync job through human approval', async () => {
    const reference = 'UC-AAAAAAAAAAAAAAAAAAAAAA';
    const pepper = 'synthetic-reference-pepper-at-least-32-characters';
    const key = Buffer.alloc(32, 7);
    const iv = Buffer.alloc(12, 8);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const accountNumber = Buffer.concat([
      cipher.update('1234567890', 'utf8'),
      cipher.final(),
    ]);
    const accountNumberEncrypted = `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${accountNumber.toString('base64')}`;
    const lead: Record<string, any> = {
      id: 'lead-1',
      contactId: 'contact-1',
      conversationId: 'conversation-1',
      stage: LeadStage.QUALIFIED,
      proposalValue: 1200,
      commercialCurrency: 'USD',
      serviceRequested: 'Software a medida',
    };
    const touch: Record<string, any> = {
      id: 'touch-1',
      referenceHash: createHmac('sha256', pepper)
        .update(reference)
        .digest('hex'),
      expiresAt: new Date(Date.now() + 60_000),
      useCount: 0,
      maxUses: 1,
      gclid: 'Exact_Gclid-123',
      adUserData: AdvertisingConsentChoice.GRANTED,
    };
    const attributions = new Map<string, Record<string, any>>();
    const proofs = new Map<string, Record<string, any>>();
    const conversions = new Map<string, Record<string, any>>();
    const jobs = new Map<string, Record<string, any>>();
    const messages = new Map<string, Record<string, any>>();
    const decisionNotices = new Map<string, Record<string, any>>();
    const tasks: Record<string, any>[] = [];
    let transfer: Record<string, any> | null = null;
    const proofMessage = {
      id: 'wamid.proof',
      from: '593990000001',
      timestamp: '1',
      type: 'image',
      image: {
        id: 'media-1',
        mime_type: 'image/jpeg',
        sha256: 'synthetic',
        caption: `Comprobante. Referencia: ${reference}`,
      },
    };
    const config = {
      get: jest.fn(
        (name: string, fallback?: string) =>
          ({
            PAYMENTS_TRANSFER_ENABLED: 'true',
            PAYMENTS_ACCOUNT_ENCRYPTION_KEY: key.toString('hex'),
            AD_ATTRIBUTION_REFERENCE_PEPPER: pepper,
            ADVERTISING_GOOGLE_SEND_ENABLED: 'false',
            ADVERTISING_GOOGLE_SYNC_ENABLED: 'false',
          })[name] ?? fallback,
      ),
    } as unknown as ConfigService;
    const db: any = {
      $executeRaw: jest.fn(),
      $transaction: jest.fn((callback: (tx: any) => Promise<unknown>) =>
        callback(db),
      ),
      lead: {
        findFirst: jest.fn().mockImplementation(() => Promise.resolve(lead)),
        findUnique: jest.fn().mockImplementation(() => Promise.resolve(lead)),
        update: jest.fn(({ data }) => {
          Object.assign(lead, data);
          return Promise.resolve({ ...lead });
        }),
      },
      bankAccount: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'account-1',
          bankName: 'Banco de prueba',
          accountHolder: 'Empresa de prueba',
          accountType: 'CHECKING',
          accountNumberEncrypted,
          currency: 'USD',
        }),
      },
      message: {
        findUnique: jest.fn(({ where }) =>
          Promise.resolve(messages.get(where.wamid || where.id) || null),
        ),
        create: jest.fn(({ data }) => {
          const row = {
            ...data,
            id: data.wamid === proofMessage.id ? 'proof-1' : 'text-1',
            createdAt: new Date(),
          };
          messages.set(data.wamid, row);
          messages.set(row.id, row);
          return Promise.resolve(row);
        }),
      },
      contact: {
        upsert: jest.fn().mockResolvedValue({
          id: 'contact-1',
          waId: proofMessage.from,
          name: 'Prueba',
        }),
      },
      conversation: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'conversation-1',
          contactId: 'contact-1',
          status: ConversationStatus.ACTIVE,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      transferPayment: {
        count: jest
          .fn()
          .mockImplementation(() =>
            Promise.resolve(
              transfer?.status === TransferPaymentStatus.APPROVED ? 1 : 0,
            ),
          ),
        findFirst: jest
          .fn()
          .mockImplementation(() =>
            Promise.resolve(
              transfer &&
                ![
                  TransferPaymentStatus.APPROVED,
                  TransferPaymentStatus.REJECTED,
                ].includes(transfer.status)
                ? transfer
                : null,
            ),
          ),
        findUnique: jest
          .fn()
          .mockImplementation(() => Promise.resolve(transfer)),
        create: jest.fn(({ data }) => {
          transfer = {
            id: 'transfer-1',
            ...data,
            status: TransferPaymentStatus.INSTRUCTIONS_PREPARED,
          };
          return Promise.resolve(transfer);
        }),
        update: jest.fn(({ data }) => {
          Object.assign(transfer!, data);
          return Promise.resolve({ ...transfer! });
        }),
        updateMany: jest.fn(({ where, data }) => {
          if (
            !transfer ||
            transfer.status !== where.status ||
            transfer.instructionsMessageId !== where.instructionsMessageId
          )
            return Promise.resolve({ count: 0 });
          Object.assign(transfer, data);
          return Promise.resolve({ count: 1 });
        }),
      },
      automatedDelivery: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findFirst: jest
          .fn()
          .mockResolvedValue({ outboundMessageId: 'instructions-1' }),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      transferPaymentProofMessage: {
        findMany: jest.fn(() => Promise.resolve([...proofs.values()])),
        findUnique: jest.fn(({ where }) =>
          Promise.resolve(proofs.get(where.messageId) || null),
        ),
        findFirst: jest.fn(({ where }) => {
          const proof = where.messageId
            ? proofs.get(where.messageId)
            : [...proofs.values()].at(-1);
          return Promise.resolve(
            proof
              ? {
                  ...proof,
                  message: { conversationId: 'conversation-1' },
                }
              : null,
          );
        }),
        upsert: jest.fn(({ create }) => {
          const proof = { ...create, receivedAt: new Date() };
          proofs.set(create.messageId, proof);
          return Promise.resolve(proof);
        }),
      },
      task: {
        findFirst: jest
          .fn()
          .mockImplementation(() =>
            Promise.resolve(
              tasks.find((task) => task.status === 'PENDING') || null,
            ),
          ),
        create: jest.fn(({ data }) => {
          const task = {
            id: `task-${tasks.length + 1}`,
            status: 'PENDING',
            ...data,
          };
          tasks.push(task);
          return Promise.resolve(task);
        }),
        update: jest.fn(({ data }) => {
          Object.assign(tasks[0], data);
          return Promise.resolve(tasks[0]);
        }),
        updateMany: jest.fn(({ data }) => {
          tasks.forEach((task) => Object.assign(task, data));
          return Promise.resolve({ count: tasks.length });
        }),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      advertisingTouch: {
        findUnique: jest.fn(({ where }) =>
          Promise.resolve(
            where.referenceHash === touch.referenceHash ? touch : null,
          ),
        ),
        update: jest.fn(({ data }) => {
          touch.useCount += data.useCount.increment;
          touch.consumedAt = data.consumedAt;
          return Promise.resolve(touch);
        }),
      },
      advertisingAttribution: {
        findUnique: jest.fn(({ where }) =>
          Promise.resolve(attributions.get(where.inboundMessageId) || null),
        ),
        findFirst: jest
          .fn()
          .mockImplementation(() =>
            Promise.resolve([...attributions.values()][0] || null),
          ),
        create: jest.fn(({ data }) => {
          const attribution = { id: 'attribution-1', ...data };
          attributions.set(data.inboundMessageId, attribution);
          return Promise.resolve(attribution);
        }),
      },
      advertisingConversion: {
        findUnique: jest.fn(({ where }) => {
          const conversion = where.id
            ? [...conversions.values()].find((item) => item.id === where.id)
            : conversions.get(
                `${where.leadId_eventType.leadId}:${where.leadId_eventType.eventType}`,
              );
          return Promise.resolve(
            conversion
              ? { ...conversion, touch: conversion.touchId ? touch : null }
              : null,
          );
        }),
        create: jest.fn(({ data }) => {
          const conversion = {
            id: `conversion-${conversions.size + 1}`,
            ...data,
          };
          conversions.set(`${data.leadId}:${data.eventType}`, conversion);
          return Promise.resolve(conversion);
        }),
        upsert: jest.fn(({ where, create }) => {
          const key = `${where.leadId_eventType_qualificationCycle.leadId}:${where.leadId_eventType_qualificationCycle.eventType}`;
          const existing = conversions.get(key);
          if (existing) return Promise.resolve(existing);
          const conversion = {
            id: `conversion-${conversions.size + 1}`,
            ...create,
          };
          conversions.set(key, conversion);
          return Promise.resolve(conversion);
        }),
        updateMany: jest.fn(({ where, data }) => {
          const conversion = [...conversions.values()].find(
            (item) => item.id === where.id,
          );
          if (!conversion || conversion.touchId)
            return Promise.resolve({ count: 0 });
          Object.assign(conversion, data);
          return Promise.resolve({ count: 1 });
        }),
      },
      advertisingSyncJob: {
        create: jest.fn(({ data }) => {
          const job = { id: `job-${jobs.size + 1}`, ...data };
          jobs.set(data.conversionId, job);
          return Promise.resolve(job);
        }),
        upsert: jest.fn(({ where, create }) => {
          const existing = jobs.get(where.conversionId);
          if (existing) return Promise.resolve(existing);
          const job = { id: `job-${jobs.size + 1}`, ...create };
          jobs.set(where.conversionId, job);
          return Promise.resolve(job);
        }),
      },
      advertisingConversionMapping: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };
    const prisma = db as PrismaService;
    const advertising = new AdvertisingService(prisma, config, {} as never);
    const leads = new LeadsService(
      prisma,
      {} as EventEmitter2,
      { isActive: jest.fn().mockReturnValue(false) } as unknown as ClsService,
      config,
    );
    const deliveries = {
      prepareBatch: jest.fn().mockResolvedValue(undefined),
      prepareBatchInTransaction: jest.fn(async (_tx, batch) => {
        const part = batch.parts.find(
          (item: any) => item.metadata?.action === 'TRANSFER_DECISION',
        );
        if (part)
          decisionNotices.set(batch.sourceMessageId, {
            ...part,
            status: 'PREPARED',
          });
      }),
      deliverPreparedBatch: jest.fn(async (sourceId) => {
        const notice = decisionNotices.get(sourceId);
        if (notice && notice.status === 'PREPARED') {
          notice.status = 'CONFIRMED';
          messages.set('decision-outbound', {
            id: 'decision-outbound',
            conversationId: 'conversation-1',
            contactId: 'contact-1',
            direction: MessageDirection.OUTBOUND,
            sender: MessageSender.SYSTEM,
            content: notice.content,
            metadata: notice.metadata,
            createdAt: new Date(),
            rawPayload: null,
          });
        }
        return { confirmed: 1 };
      }),
    } as unknown as AutomatedDeliveryService;
    const payments = new PaymentsService(
      prisma,
      config,
      new TransferIntentPolicy(),
      deliveries,
      leads,
      {
        publishPaymentReviewNeeded: jest.fn().mockResolvedValue(undefined),
      } as unknown as ConversationEventsService,
    );
    const webhook = new WebhookService(
      config,
      prisma,
      {} as MetaService,
      {} as HermesService,
      {} as HandoffService,
      {
        findOrCreateForConversation: jest.fn().mockResolvedValue(lead),
      } as unknown as LeadsService,
      {
        markReplied: jest.fn().mockResolvedValue(undefined),
        findHumanManagedRecipient: jest.fn().mockResolvedValue(null),
      } as unknown as CampaignsService,
      {} as AutoReplyService,
      {} as ConversationGuardService,
      advertising,
      {
        publishCustomerMessage: jest.fn().mockResolvedValue(undefined),
      } as unknown as ConversationEventsService,
      deliveries,
      payments,
    );
    jest.spyOn(webhook as any, 'routeInbound').mockResolvedValue('routed');
    const metaContact = {
      wa_id: proofMessage.from,
      profile: { name: 'Prueba' },
    };
    await (webhook as any).processIncomingMessage(
      {
        id: 'wamid.text',
        from: proofMessage.from,
        timestamp: '1',
        type: 'text',
        text: { body: `Referencia: ${reference}` },
      },
      metaContact,
    );
    expect(attributions.size).toBe(1);
    expect(touch.useCount).toBe(1);
    expect(
      await payments.maybeSendInstructions({
        conversationId: 'conversation-1',
        contactId: 'contact-1',
        sourceMessageId: 'request-1',
        text: 'Pásame los datos de transferencia para pagar hoy',
      }),
    ).toBe(true);
    expect(lead.stage).toBe(LeadStage.PAYMENT_PENDING);
    expect(conversions.has(`lead-1:${AdvertisingEventType.CONTRACT_WON}`)).toBe(
      false,
    );
    await expect(
      (webhook as any).processIncomingMessage(proofMessage, metaContact),
    ).resolves.toBe('payment_proof');
    await expect(
      (webhook as any).processIncomingMessage(proofMessage, metaContact),
    ).resolves.toBe('payment_proof');
    expect(lead.stage).toBe(LeadStage.PAYMENT_REVIEW);
    expect(proofs.size).toBe(1);
    expect(tasks).toHaveLength(1);
    expect(messages.size).toBe(4);
    expect(conversions.has(`lead-1:${AdvertisingEventType.CONTRACT_WON}`)).toBe(
      false,
    );

    const decision = {
      expectedStatus: TransferPaymentStatus.PROOF_RECEIVED,
      reviewedProofMessageId: 'proof-1',
      contractReference: 'contract-1',
    };
    await payments.approve('transfer-1', decision, 'admin-1');
    expect(lead.stage).toBe(LeadStage.WON);
    expect(transfer).toMatchObject({ status: TransferPaymentStatus.APPROVED });
    await expect(
      (webhook as any).processIncomingMessage(proofMessage, metaContact, true),
    ).resolves.toBe('payment_proof');
    expect(proofs.size).toBe(1);
    expect(tasks).toHaveLength(1);
    expect(messages.size).toBe(5);
    const won = conversions.get(`lead-1:${AdvertisingEventType.CONTRACT_WON}`)!;
    expect(won).toMatchObject({
      leadId: lead.id,
      contactId: lead.contactId,
      source: 'TRANSFER_APPROVAL',
      verified: true,
      verifiedByUserId: 'admin-1',
      value: 1200,
      currency: 'USD',
      commercialReference: 'contract-1',
      idempotencyKey: 'lead:lead-1:CONTRACT_WON',
    });
    expect(won.occurredAt).toEqual(lead.wonAt);
    expect(jobs.has(won.id)).toBe(true);
    expect(jobs.get(won.id)?.validateOnly).toBe(true);
    await advertising.prepareSync(won.id);
    expect(won.attributionId).toBe(attributions.get('text-1')?.id);
    expect(won.touchId).toBe(touch.id);
    expect(touch.gclid).toBe('Exact_Gclid-123');
    await expect(
      payments.approve('transfer-1', decision, 'admin-1'),
    ).rejects.toThrow('Estado de transferencia cambió');
    const occurredAt = won.occurredAt;
    await leads.recordWonMilestone(
      db,
      lead as never,
      'admin-1',
      'TRANSFER_APPROVAL',
    );
    expect(conversions.get(`lead-1:${AdvertisingEventType.CONTRACT_WON}`)).toBe(
      won,
    );
    expect(won.occurredAt).toBe(occurredAt);
    expect(
      [...conversions.values()].filter(
        (item) => item.eventType === AdvertisingEventType.CONTRACT_WON,
      ),
    ).toHaveLength(1);
    expect(
      [...jobs.values()].filter((job) => job.conversionId === won.id),
    ).toHaveLength(1);

    // The store is an in-memory transaction double, not PostgreSQL or Meta.
    // Exercise the same history builder used by the next commercial AI turn.
    expect(decisionNotices.get('proof-1')).toMatchObject({
      status: 'CONFIRMED',
      metadata: { action: 'TRANSFER_DECISION' },
    });
    expect(messages.get('decision-outbound')?.content).toContain(
      'transferencia fue confirmada',
    );
    db.message.findMany = jest.fn(async (args) =>
      args.where?.NOT
        ? [...messages.values()].filter(
            (item, index, all) =>
              all.findIndex((other) => other.id === item.id) === index,
          )
        : [],
    );
    db.conversationState = {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({}),
    };
    db.task.findMany = jest.fn(async ({ where }) =>
      tasks.filter((task) =>
        typeof where.status === 'string'
          ? task.status === where.status
          : where.status.in.includes(task.status),
      ),
    );
    const engine = {
      respond: jest
        .fn()
        .mockResolvedValue({
          replyText:
            'Nuestro equipo continuará con los siguientes pasos de su proyecto.',
          proposedActions: [{ type: 'none' }],
          engine: 'gemini_direct',
          providerModel: 'synthetic',
          traceId: 'next-inbound',
          business: {},
        }),
      selectedEngine: jest.fn().mockReturnValue('gemini_direct'),
    };
    Object.assign(deliveries, {
      recoverBatch: jest.fn().mockResolvedValue(null),
      getBatchProgress: jest.fn().mockResolvedValue(undefined),
    });
    db.conversation.findUnique = jest
      .fn()
      .mockResolvedValue({
        id: 'conversation-1',
        status: ConversationStatus.ACTIVE,
        createdAt: new Date(),
        contact: { waId: proofMessage.from, name: 'Prueba', email: null },
      });
    db.message.findFirst = jest.fn().mockResolvedValue(null);
    const autoReply = new AutoReplyService(
      config,
      prisma,
      { showTypingIndicator: jest.fn() } as never,
      engine as never,
      {} as never,
      {
        recordCommercialProfileFromConversation: jest
          .fn()
          .mockResolvedValue({}),
        qualifyFromConversation: jest.fn().mockResolvedValue({}),
      } as never,
      {} as never,
      new CommercialPolicyService(),
      {
        snapshot: jest
          .fn()
          .mockResolvedValue({
            marketSource: 'UNKNOWN',
            relevantServiceCodes: [],
            offers: [],
            needsMarketClarification: false,
          }),
      } as never,
      {
        consumeAiQuota: jest.fn().mockResolvedValue(true),
        inspectGeneratedResponse: jest
          .fn()
          .mockReturnValue({ action: 'ALLOW' }),
      } as never,
      {} as never,
      deliveries,
      undefined,
      undefined,
      undefined,
      payments,
    );
    const context = await (autoReply as any).buildConversationContext(
      'contact-1',
      'conversation-1',
      ['next-inbound'],
    );
    expect(context.leadStage).toBe(LeadStage.WON);
    expect(context.recentMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          content: expect.stringContaining('transferencia fue confirmada'),
        }),
      ]),
    );
    messages.set('next-inbound', {
      id: 'next-inbound',
      conversationId: 'conversation-1',
      contactId: 'contact-1',
      content: '¿Cuáles son los siguientes pasos?',
      direction: MessageDirection.INBOUND,
      createdAt: new Date(),
      rawPayload: null,
      metadata: {},
      wamid: 'wamid.next',
    });
    await autoReply.process({
      conversationId: 'conversation-1',
      contactId: 'contact-1',
      inboundMessageId: 'next-inbound',
    });
    expect(engine.respond).toHaveBeenCalledTimes(1);
    const input = engine.respond.mock.calls[0][0] as any;
    expect(input.customerMessage).toBe('¿Cuáles son los siguientes pasos?');
    expect(input.firstReply).toBe(false);
    expect(input.approvedContext.leadStage).toBe(LeadStage.WON);
    expect(input.approvedContext.recentMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          text: expect.stringContaining('transferencia fue confirmada'),
        }),
      ]),
    );
    expect(input.approvedContext.conversationGuidance).toBeDefined();
    expect(deliveries.prepareBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceMessageId: 'next-inbound',
        deliveryKind: 'HERMES_REPLY',
        parts: expect.arrayContaining([
          expect.objectContaining({
            content: expect.stringContaining('siguientes pasos'),
          }),
        ]),
      }),
    );
    await deliveries.deliverPreparedBatch('proof-1');
    expect(
      [...messages.values()].filter((item) => item.id === 'decision-outbound'),
    ).toHaveLength(1);
  });
});

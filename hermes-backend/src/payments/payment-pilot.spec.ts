import { ConfigService } from '@nestjs/config';
import { MessageDirection, MessageSender, MessageType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentsService } from './payments.service';
import { TransferIntentPolicy } from './transfer-intent.policy';
import { AutomatedDeliveryService } from '../automated-deliveries/automated-delivery.service';
import { LeadsService } from '../leads/leads.service';
import { ConversationEventsService } from '../conversations/conversation-events.service';

describe('payment pilot boundaries', () => {
  const pair = { conversationId: 'conversation-a', contactId: 'contact-a' };
  const params = {
    ...pair,
    sourceMessageId: 'message-a',
    text: 'estado de pago',
  };
  const inbound = {
    ...pair,
    id: 'message-a',
    direction: MessageDirection.INBOUND,
    sender: MessageSender.CONTACT,
    type: MessageType.IMAGE,
    rawPayload: { image: { mime_type: 'image/jpeg' } },
  };
  let allowlist: string | undefined;
  let enabled: string;
  let mode: string | undefined;
  const prisma = {
    message: { findUnique: jest.fn() },
    lead: { findFirst: jest.fn() },
    transferPayment: { findFirst: jest.fn() },
    transferPaymentProofMessage: { findUnique: jest.fn() },
    $transaction: jest.fn(),
  };
  const deliveries = {
    prepareBatch: jest.fn(),
    deliverPreparedBatch: jest.fn(),
  };
  const config = {
    get: (key: string) =>
      key === 'PAYMENTS_TRANSFER_ENABLED'
        ? enabled
        : key === 'PAYMENTS_TRANSFER_PILOT_MODE'
          ? mode
          : allowlist,
  };
  const service = new PaymentsService(
    prisma as unknown as PrismaService,
    config as unknown as ConfigService,
    new TransferIntentPolicy(),
    deliveries as unknown as AutomatedDeliveryService,
    {} as LeadsService,
    {} as ConversationEventsService,
  );

  beforeEach(() => {
    jest.resetAllMocks();
    enabled = 'true';
    mode = undefined;
    allowlist = JSON.stringify([pair]);
    prisma.message.findUnique.mockResolvedValue(inbound);
    prisma.lead.findFirst.mockResolvedValue(null);
    prisma.transferPayment.findFirst.mockResolvedValue(null);
    prisma.$transaction.mockResolvedValue(null);
  });

  it('fails closed when pilot mode is active without an allowlist', async () => {
    mode = 'true';
    allowlist = undefined;
    expect(await service.maybeSendInstructions(params)).toBe(false);
    expect(await service.maybeReplyWithStatus(params)).toBe(false);
    expect(await service.detectProof('message-a')).toBe(false);
    expect(prisma.lead.findFirst).not.toHaveBeenCalled();
  });

  it('retains global behavior when the pilot config is absent and the flag remains authoritative', async () => {
    allowlist = undefined;
    await service.maybeSendInstructions(params);
    expect(prisma.lead.findFirst).toHaveBeenCalled();
    expect(prisma.message.findUnique).not.toHaveBeenCalled();
    enabled = 'false';
    expect(await service.detectProof('message-a')).toBe(false);
    expect(prisma.message.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    '',
    'not-json',
    '[]',
    '{}',
    '[{}]',
    '[{"conversationId":"conversation-a","contactId":"contact-a"},{}]',
  ])('fails closed on invalid or empty configuration', async (raw) => {
    allowlist = raw;
    expect(await service.maybeSendInstructions(params)).toBe(false);
    expect(await service.maybeReplyWithStatus(params)).toBe(false);
    expect(await service.detectProof('message-a')).toBe(false);
    expect(prisma.lead.findFirst).not.toHaveBeenCalled();
    expect(prisma.transferPayment.findFirst).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(deliveries.prepareBatch).not.toHaveBeenCalled();
  });

  it.each([
    { ...pair, contactId: 'contact-b' },
    { ...pair, conversationId: 'conversation-b' },
    { ...pair, direction: MessageDirection.OUTBOUND },
    { ...pair, sender: MessageSender.SYSTEM },
  ])('rejects a mismatched or non-contact source message', async (message) => {
    prisma.message.findUnique.mockResolvedValue({ ...inbound, ...message });
    expect(await service.maybeSendInstructions(params)).toBe(false);
    expect(await service.maybeReplyWithStatus(params)).toBe(false);
    expect(await service.detectProof('message-a')).toBe(false);
    expect(prisma.lead.findFirst).not.toHaveBeenCalled();
    expect(prisma.transferPayment.findFirst).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('allows the exact authorized pair through all three gates', async () => {
    await service.maybeSendInstructions(params);
    await service.maybeReplyWithStatus(params);
    await service.detectProof('message-a');
    expect(prisma.lead.findFirst).toHaveBeenCalled();
    expect(prisma.transferPayment.findFirst).toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('does not combine IDs from separate authorized pairs', async () => {
    allowlist = JSON.stringify([
      pair,
      { conversationId: 'conversation-b', contactId: 'contact-b' },
    ]);
    const crossed = { ...params, contactId: 'contact-b' };
    expect(await service.maybeSendInstructions(crossed)).toBe(false);
    expect(await service.maybeReplyWithStatus(crossed)).toBe(false);
    prisma.message.findUnique.mockResolvedValue({ ...inbound, ...crossed });
    expect(await service.detectProof('message-a')).toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(deliveries.prepareBatch).not.toHaveBeenCalled();
  });
});

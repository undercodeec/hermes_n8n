/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { NotFoundException } from '@nestjs/common';
import { MetaService } from '../meta/meta.service';
import { PrismaService } from '../prisma/prisma.service';
import { ConversationsService } from './conversations.service';

describe('Legacy inbox ID boundary (WhatsApp only)', () => {
  const findUnique = jest.fn();
  const findMany = jest.fn();
  const count = jest.fn();
  const findFirst = jest.fn();
  const update = jest.fn();
  const audit = jest.fn();
  const handoff = jest.fn();
  const fetchInboxMedia = jest.fn();
  const tx = {
    $executeRaw: jest.fn(),
    conversation: { findUnique, update },
    auditLog: { create: audit },
    humanHandoff: { findFirst: handoff },
  };
  const prisma = {
    conversation: { findUnique },
    message: { findFirst, findMany, count },
    $transaction: jest
      .fn()
      .mockImplementation((callback: (client: typeof tx) => unknown) =>
        callback(tx),
      ),
  } as unknown as PrismaService;
  const meta = { fetchInboxMedia } as unknown as MetaService;
  const service = new ConversationsService(prisma, meta);

  beforeEach(() => {
    jest.clearAllMocks();
    findUnique.mockResolvedValue({
      id: 'social-fixture',
      channel: 'facebook_messenger',
    });
    findFirst.mockResolvedValue(null);
  });

  it('does not expose a foreign-channel conversation detail', async () => {
    await expect(service.findOne('social-fixture')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('does not page or count messages for another channel', async () => {
    await expect(
      service.findMessages('social-fixture', { page: 1, limit: 50 }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: 'social-fixture' },
      select: { id: true, channel: true },
    });
    expect(findMany).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });

  it('restricts media lookup to the WhatsApp conversation relation', async () => {
    await expect(
      service.inboxMedia('social-fixture', 'media-fixture'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          conversationId: 'social-fixture',
          conversation: { channel: 'whatsapp' },
        }),
      }),
    );
    expect(fetchInboxMedia).not.toHaveBeenCalled();
  });

  it.each(['close', 'reopen'] as const)(
    'does not %s a foreign-channel conversation or create an audit entry',
    async (operation) => {
      await expect(
        service[operation]('social-fixture', 'operator-fixture'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(update).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
      expect(handoff).not.toHaveBeenCalled();
    },
  );

  it('keeps WhatsApp detail and history available', async () => {
    findUnique.mockResolvedValue({
      id: 'wa-fixture',
      channel: 'whatsapp',
      metadata: null,
      messages: [],
      tasks: [],
    });
    findMany.mockResolvedValue([{ id: 'wa-message' }]);
    count.mockResolvedValue(1);
    await expect(service.findOne('wa-fixture')).resolves.toMatchObject({
      id: 'wa-fixture',
    });
    await expect(
      service.findMessages('wa-fixture', { page: 1, limit: 50 }),
    ).resolves.toMatchObject({ total: 1, data: [{ id: 'wa-message' }] });
  });

  it('allows an inbound WhatsApp attachment through the scoped media query', async () => {
    findFirst.mockResolvedValue({
      type: 'IMAGE',
      rawPayload: { image: { id: 'synthetic-media-id' } },
    });
    fetchInboxMedia.mockResolvedValue({
      bytes: Buffer.from('fixture'),
      mimeType: 'image/png',
    });
    await expect(
      service.inboxMedia('wa-fixture', 'wa-image'),
    ).resolves.toMatchObject({
      mimeType: 'image/png',
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          conversation: { channel: 'whatsapp' },
        }),
      }),
    );
    expect(fetchInboxMedia).toHaveBeenCalledWith('synthetic-media-id');
  });

  it('keeps closing and reopening WhatsApp available', async () => {
    findUnique.mockResolvedValue({
      id: 'wa-fixture',
      channel: 'whatsapp',
      status: 'ACTIVE',
    });
    handoff.mockResolvedValue(null);
    update.mockResolvedValue({ id: 'wa-fixture', channel: 'whatsapp' });
    await expect(
      service.close('wa-fixture', 'operator-fixture'),
    ).resolves.toMatchObject({
      id: 'wa-fixture',
    });
    await expect(
      service.reopen('wa-fixture', 'operator-fixture'),
    ).resolves.toMatchObject({
      id: 'wa-fixture',
    });
    expect(update).toHaveBeenCalledTimes(2);
    expect(audit).toHaveBeenCalledTimes(2);
  });
});

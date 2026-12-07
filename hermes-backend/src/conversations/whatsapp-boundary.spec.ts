/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument */
import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { ConversationStatus } from '@prisma/client';
import { MetaService } from '../meta/meta.service';
import { PrismaService } from '../prisma/prisma.service';
import { ConversationsService } from './conversations.service';
import { CreateConversationDto } from './dto/create-conversation.dto';
import { QueryConversationsDto } from './dto/query-conversations.dto';

describe('WhatsApp boundary before multichannel transport exists', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const findMany = jest.fn();
  const count = jest.fn();
  const create = jest.fn();
  const findUnique = jest.fn();
  const transaction = jest.fn();
  const sendTextMessage = jest.fn();
  const prisma = {
    conversation: { findMany, count, create },
    $transaction: transaction,
  } as unknown as PrismaService;
  const meta = { sendTextMessage } as unknown as MetaService;
  const service = new ConversationsService(prisma, meta);

  beforeEach(() => {
    jest.clearAllMocks();
    findMany.mockResolvedValue([]);
    count.mockResolvedValue(0);
    // Supports both the ordinary list and the pre-existing inbox-order snapshot
    // candidate in this dirty checkout without depending on that other change.
    transaction.mockImplementation((callback: (tx: unknown) => unknown) =>
      callback({
        conversation: { findMany, findUnique },
        message: { groupBy: jest.fn().mockResolvedValue([]) },
        $executeRaw: jest.fn(),
      }),
    );
  });

  it.each([{}, { channel: 'whatsapp' }])(
    'lists only WhatsApp before counting or paginating for %j',
    async (input) => {
      const query = await pipe.transform(input, {
        type: 'query',
        metatype: QueryConversationsDto,
      });
      await service.findAll(query);
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ channel: 'whatsapp' }),
        }),
      );
      // The old query counts directly; the snapshot candidate derives total
      // from the filtered candidate IDs. Both must filter *before* pagination.
      if (count.mock.calls.length) {
        expect(count).toHaveBeenCalledWith({
          where: expect.objectContaining({ channel: 'whatsapp' }),
        });
      }
    },
  );

  it.each(['all', 'facebook_messenger', '', 'WhatsApp', 'instagram'])(
    'rejects unsupported channel %j via HTTP DTO and direct service calls',
    async (channel) => {
      await expect(
        pipe.transform(
          { channel },
          { type: 'query', metatype: QueryConversationsDto },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.findAll({
          page: 1,
          limit: 20,
          channel,
        } as QueryConversationsDto),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(findMany).not.toHaveBeenCalled();
    },
  );

  it('does not create a non-WhatsApp conversation even without DTO validation', async () => {
    await expect(
      pipe.transform(
        { contactId: 'fixture', channel: 'facebook_messenger' },
        { type: 'body', metatype: CreateConversationDto },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.create({
        contactId: 'fixture',
        channel: 'facebook_messenger',
      } as unknown as CreateConversationDto),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(create).not.toHaveBeenCalled();
    create.mockResolvedValue({ id: 'whatsapp-fixture' });
    await service.create({ contactId: 'fixture' });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { contactId: 'fixture', channel: 'whatsapp' },
      }),
    );
  });

  it('rejects reply to another channel before the WhatsApp sender is called', async () => {
    findUnique.mockResolvedValue({
      id: 'social-fixture',
      channel: 'facebook_messenger',
      status: ConversationStatus.HANDED_OFF,
      contact: { waId: 'synthetic-wa-id' },
    });
    await expect(
      service.reply(
        'social-fixture',
        { content: 'synthetic' },
        'operator-fixture',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(sendTextMessage).not.toHaveBeenCalled();
  });
});

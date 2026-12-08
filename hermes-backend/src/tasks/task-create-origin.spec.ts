/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateTaskDto } from './dto/create-task.dto';
import { TasksService } from './tasks.service';

describe('manual CRM task provenance', () => {
  const create = jest
    .fn()
    .mockResolvedValue({ id: 'task-1', originChannel: 'standalone' });
  const txCreate = jest
    .fn()
    .mockResolvedValue({ id: 'task-1', originChannel: 'whatsapp' });
  const query = jest.fn();
  const findUnique = jest.fn();
  const update = jest.fn();
  const transaction = jest.fn(async (work: (tx: unknown) => Promise<unknown>) =>
    work({ $queryRaw: query, task: { create: txCreate } }),
  );
  const service = new TasksService({
    task: { create, findUnique, update },
    $transaction: transaction,
  } as unknown as PrismaService);

  const lead = (contactId: string, conversationId: string | null = null) => ({
    contactId,
    conversationId,
  });
  const conversation = (contactId: string, channel = 'whatsapp') => ({
    contactId,
    channel,
  });
  const dto = (extras: Partial<CreateTaskDto> = {}): CreateTaskDto => ({
    title: 'Llamar al cliente',
    ...extras,
  });

  beforeEach(() => {
    create.mockClear();
    txCreate.mockClear();
    query.mockReset();
    transaction.mockClear();
    findUnique.mockReset();
    update.mockReset();
  });

  it('creates a standalone task directly with explicit unscoped origin, ignoring forged input', async () => {
    const response = await service.create({
      ...dto(),
      originChannel: 'whatsapp',
    } as CreateTaskDto);

    expect(transaction).not.toHaveBeenCalled();
    expect(response).not.toHaveProperty('originChannel');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ originChannel: 'standalone' }),
        include: expect.objectContaining({
          assignedUser: {
            select: { id: true, name: true, email: true, role: true },
          },
        }),
      }),
    );
  });

  it('locks and creates a task for a direct WhatsApp conversation', async () => {
    query.mockResolvedValueOnce([conversation('contact-1')]);
    const response = await service.create(
      dto({ conversationId: 'conversation-1' }),
    );

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(response).not.toHaveProperty('originChannel');
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0].join('?')).toContain(
      'FROM "conversations" WHERE "id" = ? FOR SHARE',
    );
    expect(query.mock.calls[0][1]).toBe('conversation-1');
    expect(txCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          conversationId: 'conversation-1',
          originChannel: 'whatsapp',
        }),
      }),
    );
  });

  it('keeps an unlinked lead unscoped and locks the lead row', async () => {
    query.mockResolvedValueOnce([lead('contact-1')]);
    await service.create(dto({ leadId: 'lead-1' }));

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0].join('?')).toContain(
      'FROM "leads" WHERE "id" = ? FOR SHARE',
    );
    expect(txCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          leadId: 'lead-1',
          originChannel: 'standalone',
        }),
      }),
    );
  });

  it('resolves a lead-linked WhatsApp conversation under both row locks', async () => {
    query.mockResolvedValueOnce([lead('contact-1', 'conversation-1')]);
    query.mockResolvedValueOnce([conversation('contact-1')]);
    await service.create(dto({ leadId: 'lead-1' }));

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][0].join('?')).toContain(
      'FROM "conversations" WHERE "id" = ? FOR SHARE',
    );
    expect(txCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          leadId: 'lead-1',
          originChannel: 'whatsapp',
        }),
      }),
    );
    expect(txCreate.mock.calls[0][0].data).not.toHaveProperty('conversationId');
  });

  it.each([null, 'conversation-1'])(
    'accepts explicit WhatsApp conversation with a matching lead (lead conversation %s)',
    async (leadConversationId) => {
      query.mockResolvedValueOnce([lead('contact-1', leadConversationId)]);
      query.mockResolvedValueOnce([conversation('contact-1')]);
      await service.create(
        dto({ leadId: 'lead-1', conversationId: 'conversation-1' }),
      );

      expect(txCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ originChannel: 'whatsapp' }),
        }),
      );
    },
  );

  it('rejects a lead paired with another conversation before insertion', async () => {
    query.mockResolvedValueOnce([lead('contact-1', 'conversation-2')]);
    await expect(
      service.create(
        dto({ leadId: 'lead-1', conversationId: 'conversation-1' }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(query).toHaveBeenCalledTimes(1);
    expect(txCreate).not.toHaveBeenCalled();
  });

  it('rejects an unlinked lead and conversation with different contacts', async () => {
    query.mockResolvedValueOnce([lead('contact-1')]);
    query.mockResolvedValueOnce([conversation('contact-2')]);
    await expect(
      service.create(
        dto({ leadId: 'lead-1', conversationId: 'conversation-1' }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(txCreate).not.toHaveBeenCalled();
  });

  it('rejects a lead whose own conversation belongs to a different contact', async () => {
    query.mockResolvedValueOnce([lead('contact-1', 'conversation-1')]);
    query.mockResolvedValueOnce([conversation('contact-2')]);
    await expect(
      service.create(dto({ leadId: 'lead-1' })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(txCreate).not.toHaveBeenCalled();
  });

  it.each([
    { leadId: undefined, conversationId: 'conversation-1' },
    { leadId: 'lead-1', conversationId: undefined },
  ])('rejects non-WhatsApp conversations (%p)', async (ids) => {
    if (ids.leadId)
      query.mockResolvedValueOnce([lead('contact-1', 'conversation-1')]);
    query.mockResolvedValueOnce([conversation('contact-1', 'facebook')]);
    await expect(service.create(dto(ids))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(txCreate).not.toHaveBeenCalled();
  });

  it.each([
    { ids: { leadId: 'missing' }, rows: [[]] },
    { ids: { conversationId: 'missing' }, rows: [[]] },
    { ids: { leadId: 'lead-1' }, rows: [[lead('contact-1', 'missing')], []] },
  ])(
    'rejects missing linked identities rather than falling back to unscoped (%p)',
    async ({ ids, rows }) => {
      for (const result of rows) query.mockResolvedValueOnce(result);
      await expect(service.create(dto(ids))).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(txCreate).not.toHaveBeenCalled();
    },
  );

  it.each([
    { field: 'leadId', value: 'lead-1', task: 'standalone' },
    { field: 'conversationId', value: 'conversation-1', task: 'standalone' },
    { field: 'leadId', value: null, task: 'whatsapp' },
    { field: 'conversationId', value: null, task: 'whatsapp' },
    { field: 'leadId', value: undefined, task: 'standalone' },
    { field: 'originChannel', value: 'whatsapp', task: 'standalone' },
  ])(
    'rejects PUT %s=%s on a %s task without any database calls',
    async ({ field, value }) => {
      await expect(
        service.update('task-1', { [field]: value }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(findUnique).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    },
  );

  it('still updates ordinary fields without rewriting origin or relationships', async () => {
    findUnique.mockResolvedValueOnce({
      id: 'task-1',
      originChannel: 'standalone',
    });
    update.mockResolvedValueOnce({ id: 'task-1', title: 'Revisar' });

    await expect(
      service.update('task-1', { title: 'Revisar' }),
    ).resolves.toEqual({
      id: 'task-1',
      title: 'Revisar',
    });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'task-1' },
        data: { title: 'Revisar' },
      }),
    );
  });
});

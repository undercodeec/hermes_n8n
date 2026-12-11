/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TasksService } from './tasks.service';

const requests = [
  {
    name: 'callback',
    run: (
      service: TasksService,
      leadId?: string,
      sourceMessageId = 'inbound-1',
    ) =>
      service.requestCallback({
        conversationId: 'conversation-1',
        contactId: 'contact-1',
        sourceMessageId,
        leadId,
      }),
  },
  {
    name: 'quote',
    run: (
      service: TasksService,
      leadId?: string,
      sourceMessageId = 'inbound-1',
    ) =>
      service.requestQuote({
        conversationId: 'conversation-1',
        contactId: 'contact-1',
        sourceMessageId,
        leadId,
        scopeSummary: 'Servicio solicitado',
      }),
  },
  {
    name: 'Hermes review',
    run: (
      service: TasksService,
      leadId?: string,
      sourceMessageId = 'inbound-1',
    ) =>
      service.requestHermesReview({
        conversationId: 'conversation-1',
        contactId: 'contact-1',
        sourceMessageId,
        leadId,
        category: 'PROVIDER_ERROR',
        code: 'HERMES_PROVIDER_UNAVAILABLE',
        summary: 'HTTP 503',
      }),
  },
];

function fixture(existing: Record<string, unknown> | null = null) {
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn((strings: TemplateStringsArray) =>
      Promise.resolve(
        strings.join('?').includes('FROM "leads"')
          ? [{ contactId: 'contact-1', conversationId: 'conversation-1' }]
          : [{ channel: 'whatsapp', contactId: 'contact-1' }],
      ),
    ),
    task: {
      findFirst: jest.fn().mockResolvedValue(existing),
      create: jest.fn().mockResolvedValue({ id: 'created' }),
      update: jest.fn().mockResolvedValue(existing),
    },
  };
  const prisma = {
    $transaction: jest.fn((callback: (client: typeof tx) => Promise<unknown>) =>
      callback(tx),
    ),
  } as unknown as PrismaService;
  return { tx, service: new TasksService(prisma) };
}

describe.each(requests)('$name conversation provenance', ({ run }) => {
  it.each([undefined, 'lead-1'])(
    'locks a WhatsApp conversation and stamps only a new task (lead %s)',
    async (leadId) => {
      const { tx, service } = fixture();

      await run(service, leadId);

      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(leadId ? 2 : 1);
      expect(tx.$queryRaw.mock.calls[0][0].join('?')).toContain(
        'SELECT "channel", "contactId" FROM "conversations" WHERE "id" = ? FOR SHARE',
      );
      expect(tx.$queryRaw.mock.calls[0][1]).toBe('conversation-1');
      expect(tx.task.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          conversationId: 'conversation-1',
          leadId,
          originChannel: 'whatsapp',
          metadata: expect.objectContaining({
            sourceMessageIds: ['inbound-1'],
          }),
        }),
      });
      expect(tx.task.update).not.toHaveBeenCalled();
      expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.$queryRaw.mock.invocationCallOrder[0],
      );
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.task.create.mock.invocationCallOrder[0],
      );
    },
  );

  it.each([
    {
      channel: 'facebook',
      rows: [{ channel: 'facebook', contactId: 'contact-1' }],
    },
    { channel: 'missing', rows: [] },
  ])('rejects $channel without inserting or updating', async ({ rows }) => {
    const { tx, service } = fixture();
    tx.$queryRaw.mockResolvedValueOnce(rows);

    await expect(run(service, 'lead-1')).rejects.toThrow(
      new NotFoundException('Conversación no encontrada'),
    );
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(tx.task.update).not.toHaveBeenCalled();
    expect(tx.task.findFirst).not.toHaveBeenCalled();
  });

  it('preserves a historical task on retry and on update, without relabeling provenance', async () => {
    const existing = {
      id: 'historical-task',
      leadId: null,
      dueAt: null,
      description: null,
      originChannel: null,
      metadata: { sourceMessageIds: ['inbound-1'] },
    };
    const { tx, service } = fixture(existing);

    const retried = await run(service);
    expect(retried).toBe(existing);
    expect(tx.task.update).not.toHaveBeenCalled();

    await run(service, 'lead-1', 'inbound-2');
    expect(tx.task.update).toHaveBeenCalledTimes(1);
    expect(tx.task.update).toHaveBeenCalledWith({
      where: { id: 'historical-task' },
      data: expect.objectContaining({
        leadId: 'lead-1',
        metadata: expect.objectContaining({
          sourceMessageIds: ['inbound-1', 'inbound-2'],
        }),
      }),
    });
    expect(tx.task.update.mock.calls[0][0].data).not.toHaveProperty(
      'originChannel',
    );
    expect(tx.$queryRaw).toHaveBeenCalledTimes(3);
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(tx.task.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: [
            { OR: [{ originChannel: null }, { originChannel: 'whatsapp' }] },
            expect.objectContaining({
              OR: expect.arrayContaining([
                expect.objectContaining({
                  lead: expect.objectContaining({ contactId: 'contact-1' }),
                }),
              ]),
            }),
          ],
        }),
      }),
    );
  });

  it('accepts the most recent lead of the same contact from an older WhatsApp conversation', async () => {
    const { tx, service } = fixture();
    tx.$queryRaw
      .mockResolvedValueOnce([{ channel: 'whatsapp', contactId: 'contact-1' }])
      .mockResolvedValueOnce([
        { contactId: 'contact-1', conversationId: 'older-wa' },
      ])
      .mockResolvedValueOnce([{ channel: 'whatsapp', contactId: 'contact-1' }]);
    await run(service, 'lead-1');
    expect(tx.$queryRaw.mock.calls[2][1]).toBe('older-wa');
    expect(tx.task.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          originChannel: 'whatsapp',
          leadId: 'lead-1',
        }),
      }),
    );
  });

  it('locks the existing task lead even when no leadId is supplied, before retry or update', async () => {
    const { tx, service } = fixture({
      id: 'existing',
      leadId: 'lead-from-task',
      metadata: { sourceMessageIds: ['inbound-1'] },
    });
    tx.$queryRaw
      .mockResolvedValueOnce([{ channel: 'whatsapp', contactId: 'contact-1' }])
      .mockResolvedValueOnce([{ channel: 'whatsapp', contactId: 'contact-1' }])
      .mockResolvedValueOnce([
        { contactId: 'contact-1', conversationId: 'social-conversation' },
      ])
      .mockResolvedValueOnce([
        { channel: 'facebook_messenger', contactId: 'contact-1' },
      ]);
    await expect(run(service)).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.$queryRaw.mock.calls[1][0].join('?')).toContain(
      'FROM "conversations"',
    );
    expect(tx.$queryRaw.mock.calls[2][0].join('?')).toContain('FROM "leads"');
    expect(tx.$queryRaw.mock.calls[3][1]).toBe('social-conversation');
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(tx.task.update).not.toHaveBeenCalled();
  });

  it.each([
    {
      reason: 'conversation contact mismatch',
      rows: [[{ channel: 'whatsapp', contactId: 'other' }]],
    },
    {
      reason: 'lead contact mismatch',
      rows: [
        [{ channel: 'whatsapp', contactId: 'contact-1' }],
        [{ contactId: 'other', conversationId: 'conversation-1' }],
      ],
    },
    {
      reason: 'lead linked to a social conversation',
      rows: [
        [{ channel: 'whatsapp', contactId: 'contact-1' }],
        [{ contactId: 'contact-1', conversationId: 'other' }],
        [{ channel: 'facebook_messenger', contactId: 'contact-1' }],
      ],
    },
    {
      reason: 'missing lead',
      rows: [[{ channel: 'whatsapp', contactId: 'contact-1' }], []],
    },
  ])(
    'rejects $reason before creating or updating an existing task',
    async ({ rows }) => {
      for (const existing of [
        null,
        { id: 'old', leadId: null, metadata: {} },
      ]) {
        const { tx, service } = fixture(existing);
        for (const row of rows) tx.$queryRaw.mockResolvedValueOnce(row);
        await expect(run(service, 'lead-1')).rejects.toBeInstanceOf(
          NotFoundException,
        );
        expect(tx.task.findFirst).not.toHaveBeenCalled();
        expect(tx.task.update).not.toHaveBeenCalled();
        expect(tx.task.create).not.toHaveBeenCalled();
      }
    },
  );
});

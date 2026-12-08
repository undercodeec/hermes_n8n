/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { HandoffReason, HandoffStatus } from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import { PrismaService } from '../prisma/prisma.service';
import { HandoffResolutionAction } from './dto/handoff-actions.dto';
import { HandoffService } from './handoff.service';

describe('Legacy handoff channel and agent fields boundary', () => {
  const findMany = jest.fn();
  const findFirst = jest.fn();
  const auditFindMany = jest.fn();
  const txFindUnique = jest.fn();
  const conversationFindUnique = jest.fn();
  const update = jest.fn();
  const auditCreate = jest.fn();
  const tx = {
    $executeRaw: jest.fn(),
    humanHandoff: { findUnique: txFindUnique, update },
    conversation: { findUnique: conversationFindUnique, update },
    auditLog: { create: auditCreate },
  };
  const service = new HandoffService(
    {
      humanHandoff: { findMany, findFirst },
      auditLog: { findMany: auditFindMany },
      $transaction: jest.fn((callback: (client: typeof tx) => unknown) =>
        callback(tx),
      ),
    } as unknown as PrismaService,
    { emit: jest.fn() } as unknown as EventEmitter2,
    { isActive: jest.fn().mockReturnValue(false) } as unknown as ClsService,
    { get: jest.fn() } as unknown as ConfigService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    txFindUnique.mockResolvedValue({
      id: 'handoff-fixture',
      status: HandoffStatus.IN_PROGRESS,
      conversationId: 'social-fixture',
      assignedAgentId: 'operator-fixture',
      conversation: { channel: 'facebook_messenger' },
    });
  });

  it('filters list and selects only public assigned-agent fields', async () => {
    findMany.mockResolvedValue([]);
    await service.findAll();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { conversation: { channel: 'whatsapp' } },
        include: expect.objectContaining({
          assignedAgent: {
            select: { id: true, name: true, email: true, role: true },
          },
        }),
      }),
    );
  });

  it('hides another-channel handoff detail and its related records', async () => {
    findFirst.mockResolvedValue(null);
    auditFindMany.mockResolvedValue([]);
    await expect(service.findOne('handoff-fixture')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'handoff-fixture', conversation: { channel: 'whatsapp' } },
      }),
    );
  });

  it.each(['assign', 'resolve'] as const)(
    'blocks %s before modifying a foreign-channel handoff',
    async (operation) => {
      const call =
        operation === 'assign'
          ? service.assign(
              'handoff-fixture',
              'operator-fixture',
              'operator-fixture',
            )
          : service.resolve(
              'handoff-fixture',
              {
                resolution: 'fixture',
                action: HandoffResolutionAction.KEEP_HUMAN,
              },
              'operator-fixture',
            );
      await expect(call).rejects.toBeInstanceOf(NotFoundException);
      expect(update).not.toHaveBeenCalled();
      expect(auditCreate).not.toHaveBeenCalled();
    },
  );

  it('blocks new handoffs for a foreign-channel conversation', async () => {
    conversationFindUnique.mockResolvedValue({
      id: 'social-fixture',
      channel: 'facebook_messenger',
    });
    await expect(
      service.create({
        conversationId: 'social-fixture',
        reason: HandoffReason.SUPPORT,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.humanHandoff.update).not.toHaveBeenCalled();
  });
});

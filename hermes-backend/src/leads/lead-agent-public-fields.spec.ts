/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ClsService } from 'nestjs-cls';
import { PrismaService } from '../prisma/prisma.service';
import { LeadsService } from './leads.service';

describe('CRM lead detail agent projection', () => {
  it('selects public agent fields instead of the full user model', async () => {
    const findUnique = jest.fn().mockResolvedValue({ id: 'lead-fixture' });
    const service = new LeadsService(
      {
        lead: { findUnique },
        auditLog: { findMany: jest.fn().mockResolvedValue([]) },
      } as unknown as PrismaService,
      {} as EventEmitter2,
      {} as ClsService,
      {} as ConfigService,
    );

    await service.findOne('lead-fixture');
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          conversation: expect.objectContaining({
            include: expect.objectContaining({
              handoffs: expect.objectContaining({
                include: {
                  assignedAgent: {
                    select: { id: true, name: true, email: true, role: true },
                  },
                },
              }),
            }),
          }),
        }),
      }),
    );
  });
});

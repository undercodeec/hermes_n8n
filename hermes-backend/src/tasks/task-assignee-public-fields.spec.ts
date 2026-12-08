/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { PrismaService } from '../prisma/prisma.service';
import { TasksService } from './tasks.service';

describe('CRM task assignee projection', () => {
  const create = jest.fn().mockResolvedValue({ id: 'task-fixture' });
  const findMany = jest.fn().mockResolvedValue([]);
  const count = jest.fn().mockResolvedValue(0);
  const findUnique = jest.fn().mockResolvedValue({ id: 'task-fixture' });
  const update = jest.fn().mockResolvedValue({ id: 'task-fixture' });
  const service = new TasksService({
    task: { create, findMany, count, findUnique, update },
  } as unknown as PrismaService);
  const publicAgent = {
    select: { id: true, name: true, email: true, role: true },
  };

  it('selects only public assignee fields for create, list, detail and update', async () => {
    await service.create({ title: 'Fixture' });
    await service.findAll();
    await service.findOne('task-fixture');
    await service.update('task-fixture', {});
    for (const spy of [create, findMany, findUnique, update]) {
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({ assignedUser: publicAgent }),
        }),
      );
    }
  });
});

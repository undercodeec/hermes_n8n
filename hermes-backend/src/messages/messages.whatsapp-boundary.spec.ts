import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { MessagesService } from './messages.service';

describe('Legacy message routes cannot expose other channels', () => {
  const findUnique = jest.fn();
  const findFirst = jest.fn();
  const findMany = jest.fn();
  const count = jest.fn();
  const service = new MessagesService({
    conversation: { findUnique },
    message: { findFirst, findMany, count },
  } as unknown as PrismaService);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects a foreign conversation before paging or counting messages', async () => {
    findUnique.mockResolvedValue({ channel: 'facebook_messenger' });
    await expect(
      service.findByConversation('social-fixture'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(findMany).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });

  it('scopes direct message reads to WhatsApp', async () => {
    findFirst.mockResolvedValue(null);
    await expect(service.findOne('social-message')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'social-message', conversation: { channel: 'whatsapp' } },
    });
  });

  it('preserves WhatsApp conversation and message reads', async () => {
    findUnique.mockResolvedValue({ channel: 'whatsapp' });
    findMany.mockResolvedValue([{ id: 'wa-message' }]);
    count.mockResolvedValue(1);
    findFirst.mockResolvedValue({ id: 'wa-message' });
    await expect(
      service.findByConversation('wa-fixture'),
    ).resolves.toMatchObject({
      total: 1,
      data: [{ id: 'wa-message' }],
    });
    await expect(service.findOne('wa-message')).resolves.toMatchObject({
      id: 'wa-message',
    });
  });
});

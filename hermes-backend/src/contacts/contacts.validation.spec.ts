import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Server } from 'node:http';
import request from 'supertest';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { ContactsController } from './contacts.controller';
import { ContactsService } from './contacts.service';

describe('Contacts HTTP waId boundary', () => {
  let app: INestApplication;
  let httpServer: Server;
  const create = jest.fn().mockResolvedValue({ id: 'fixture-contact' });
  const update = jest.fn().mockResolvedValue({ id: 'fixture-contact' });

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ContactsController],
      providers: [{ provide: ContactsService, useValue: { create, update } }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
    httpServer = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    ['post', '/api/contacts', { waId: ' ' }],
    ['post', '/api/contacts', { waId: {} }],
    ['post', '/api/contacts', {}],
    ['put', '/api/contacts/fixture-contact', { waId: null }],
    ['put', '/api/contacts/fixture-contact', { waId: '  ' }],
  ] as const)('returns 400 for invalid %s %s', async (method, url, body) => {
    await request(httpServer)[method](url).send(body).expect(400);
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('still accepts a valid create and an update that omits waId', async () => {
    await request(httpServer)
      .post('/api/contacts')
      .send({ waId: '593111000001' })
      .expect(201);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ waId: '593111000001' }),
    );
    await request(httpServer)
      .put('/api/contacts/fixture-contact')
      .send({ name: null })
      .expect(200);
    expect(update).toHaveBeenCalledWith(
      'fixture-contact',
      expect.objectContaining({ name: null }),
    );
  });
});

import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { CreateContactDto } from './create-contact.dto';
import { UpdateContactDto } from './update-contact.dto';

describe('Contacts HTTP waId validation', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });

  it.each([{}, { waId: null }, { waId: '' }, { waId: '  ' }, { waId: '\t' }])(
    'rejects missing or blank waId on create (%j)',
    async (body) => {
      await expect(
        pipe.transform(body, { type: 'body', metatype: CreateContactDto }),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  it.each([{ waId: null }, { waId: '' }, { waId: '  ' }, { waId: '\t' }])(
    'rejects explicit null or blank waId on update (%j)',
    async (body) => {
      await expect(
        pipe.transform(body, { type: 'body', metatype: UpdateContactDto }),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  it.each([
    { waId: true },
    { waId: 12345678 },
    { waId: { value: '593111000001' } },
  ])(
    'does not coerce non-string waId to a fake identity (%j)',
    async (body) => {
      for (const metatype of [CreateContactDto, UpdateContactDto]) {
        await expect(
          pipe.transform(body, { type: 'body', metatype }),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
    },
  );

  it('accepts the existing WhatsApp identifier on create or update', async () => {
    await expect(
      pipe.transform(
        { waId: '593111000001' },
        { type: 'body', metatype: CreateContactDto },
      ),
    ).resolves.toMatchObject({ waId: '593111000001' });
    await expect(
      pipe.transform(
        { waId: '593111000002' },
        { type: 'body', metatype: UpdateContactDto },
      ),
    ).resolves.toMatchObject({ waId: '593111000002' });
  });

  it('keeps partial updates and nullable optional fields compatible', async () => {
    await expect(
      pipe.transform({}, { type: 'body', metatype: UpdateContactDto }),
    ).resolves.toMatchObject({});
    await expect(
      pipe.transform(
        { name: null },
        { type: 'body', metatype: UpdateContactDto },
      ),
    ).resolves.toMatchObject({ name: null });
  });
});

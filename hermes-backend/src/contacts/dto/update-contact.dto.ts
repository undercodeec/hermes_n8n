import { ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, Matches, ValidateIf } from 'class-validator';
import { CreateContactDto } from './create-contact.dto';

// Preserve the existing behavior for nullable contact fields while rejecting
// an explicitly null/blank waId; PartialType would skip validation for null.
export class UpdateContactDto extends PartialType(
  OmitType(CreateContactDto, ['waId'] as const),
) {
  @ApiPropertyOptional({ description: 'WhatsApp ID (no puede estar vacío)' })
  @Transform(
    ({ obj }: { obj: unknown }) => (obj as Record<string, unknown>).waId,
    {
      toClassOnly: true,
    },
  )
  @ValidateIf((_dto, value: unknown) => value !== undefined)
  @IsString()
  @Matches(/\S/u, { message: 'waId no puede estar vacío' })
  waId?: string;
}

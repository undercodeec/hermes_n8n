import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, IsOptional, IsEmail, Matches } from 'class-validator';

export class CreateContactDto {
  @ApiProperty({
    description: 'WhatsApp ID (número de teléfono)',
    example: '5491155556666',
  })
  // Preserve the actual request type; global implicit conversion must not
  // turn objects or numbers into a fabricated WhatsApp ID string.
  @Transform(
    ({ obj }: { obj: unknown }) => (obj as Record<string, unknown>).waId,
    {
      toClassOnly: true,
    },
  )
  @IsString()
  @Matches(/\S/u, { message: 'waId no puede estar vacío' })
  waId: string;

  @ApiPropertyOptional({ description: 'Teléfono', example: '+5491155556666' })
  @IsOptional()
  @IsString()
  phone?: string;

  @ApiPropertyOptional({
    description: 'Nombre del contacto',
    example: 'Juan Pérez',
  })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ description: 'Email', example: 'juan@empresa.com' })
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiPropertyOptional({ description: 'Empresa' })
  @IsOptional()
  @IsString()
  company?: string;

  @ApiPropertyOptional({ description: 'Cargo' })
  @IsOptional()
  @IsString()
  position?: string;

  @ApiPropertyOptional({ description: 'Notas' })
  @IsOptional()
  @IsString()
  notes?: string;
}

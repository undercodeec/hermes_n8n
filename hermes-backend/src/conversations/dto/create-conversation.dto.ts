import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsOptional, IsIn } from 'class-validator';

export class CreateConversationDto {
  @ApiProperty({ description: 'ID del contacto' })
  @IsString()
  contactId: string;

  @ApiPropertyOptional({ enum: ['whatsapp'], default: 'whatsapp' })
  @IsOptional()
  @IsIn(['whatsapp'])
  channel?: 'whatsapp';
}

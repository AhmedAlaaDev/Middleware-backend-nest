import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';

export class CreateMasCustomersForBatchDto {
  @ApiPropertyOptional({
    description:
      'Customers created in this call (default 25, max 100). Call again for the rest.',
    example: 25,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  maxCount?: number;

  @ApiPropertyOptional({
    description: 'List what would be created and create nothing.',
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}

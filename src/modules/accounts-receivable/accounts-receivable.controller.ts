import {
  Body,
  Controller,
  Get,
  Post,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
} from '@nestjs/swagger';

import type { Response } from 'express';

import { ExcelFilePipe } from '@/common/pipes';
import {
  PostARBatchToDFOCommand,
  ProcessARFreightCommand,
  ProcessARFreightCreditNoteCommand,
  ProcessARTruckingCommand,
  ProcessARTruckingCreditNoteCommand,
  ProcessARYardCommand,
  ProcessARShippingLinesCommand,
} from '@/modules/accounts-receivable/commands';
import {
  ARFreightDto,
  ARTruckingDto,
  PostToDFODto,
} from '@/modules/accounts-receivable/dtos';
import {
  buildMasInvoicesGuide,
  buildMasInvoicesTemplate,
} from '@/modules/accounts-receivable/mas-yard/mas-invoices-template';
import { MAS_INVOICES_TEMPLATE_VERSION } from '@/modules/accounts-receivable/mas-yard/mas-invoices-template.constants';

/**
 * Data Migration - Account Receivable
 */
@ApiBearerAuth()
@Controller('DataMigration/AccountReceivable')
export class AccountsReceivableController {
  constructor(private readonly commandBus: CommandBus) {}

  /**
   * Freight Document
   */
  @Post('Freight-Document')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description: 'Upload Excel file + metadata',
    type: ARFreightDto,
  })
  @UseInterceptors(FileInterceptor('dataFile'))
  public async freightDocument(
    @UploadedFile(new ExcelFilePipe()) file: MulterFile,
    @Body() body: ARFreightDto,
  ) {
    const result = await this.commandBus.execute(
      new ProcessARFreightCommand(
        file.buffer,
        body.companyId,
        body.billingCodeId,
      ),
    );

    return result;
  }

  /**
   * Freight Credit Note Document
   */
  @Post('Freight-CreditNote-Document')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description: 'Upload Excel file + metadata',
    type: ARFreightDto,
  })
  @UseInterceptors(FileInterceptor('dataFile'))
  public async freightCreditNoteDocument(
    @UploadedFile(new ExcelFilePipe()) file: MulterFile,
    @Body() body: ARFreightDto,
  ) {
    const result = await this.commandBus.execute(
      new ProcessARFreightCreditNoteCommand(file.buffer, body.companyId, ''),
    );

    return result;
  }

  /**
   * Trucking Credit Note Document
   */
  @Post('Trucking-CreditNote-Document')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description: 'Upload Excel file + metadata',
    type: ARTruckingDto,
  })
  @UseInterceptors(FileInterceptor('dataFile'))
  public async truckingCreditNoteDocument(
    @UploadedFile(new ExcelFilePipe()) file: MulterFile,
    @Body() body: ARTruckingDto,
  ) {
    const result = await this.commandBus.execute(
      new ProcessARTruckingCreditNoteCommand(
        file.buffer,
        body.companyId,
        body.billingCodeId,
      ),
    );

    return result;
  }

  /**
   * Trucking Document
   */
  @Post('Trucking-Document')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description: 'Upload Excel file + metadata',
    type: ARTruckingDto,
  })
  @UseInterceptors(FileInterceptor('dataFile'))
  public async truckingDocument(
    @UploadedFile(new ExcelFilePipe()) file: MulterFile,
    @Body() body: ARTruckingDto,
  ) {
    const result = await this.commandBus.execute(
      new ProcessARTruckingCommand(
        file.buffer,
        body.companyId,
        body.billingCodeId,
      ),
    );

    return result;
  }

  /**
   * MAS yard invoices template (Invoices, Charges, Shipping Lines). Upload it to
   * Yard-Document with companyId "mas".
   */
  @Get('MAS-Invoices-Template')
  @ApiOperation({
    summary: 'Download the MAS yard invoices template (.xlsx, version 1)',
  })
  public async downloadMasInvoicesTemplate(
    @Res({ passthrough: true }) res: Response,
  ) {
    const buffer = await buildMasInvoicesTemplate();
    res.setHeader('X-Template-Version', String(MAS_INVOICES_TEMPLATE_VERSION));
    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="MAS-Invoices-Template-v${MAS_INVOICES_TEMPLATE_VERSION}.xlsx"`,
      length: buffer.length,
    });
  }

  @Get('MAS-Invoices-Guide')
  @ApiOperation({ summary: 'Download the MAS yard invoices guide (Markdown)' })
  public downloadMasInvoicesGuide(@Res({ passthrough: true }) res: Response) {
    const text = Buffer.from(buildMasInvoicesGuide(), 'utf8');
    res.setHeader('X-Template-Version', String(MAS_INVOICES_TEMPLATE_VERSION));
    return new StreamableFile(text, {
      type: 'text/markdown; charset=utf-8',
      disposition: `attachment; filename="MAS-Invoices-Guide-v${MAS_INVOICES_TEMPLATE_VERSION}.md"`,
      length: text.length,
    });
  }

  /**
   * Yard Document
   */
  @Post('Yard-Document')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description: 'Upload Excel file + metadata',
    type: ARFreightDto,
  })
  @UseInterceptors(FileInterceptor('dataFile'))
  public async yardDocument(
    @UploadedFile(new ExcelFilePipe()) file: MulterFile,
    @Body() body: ARFreightDto,
  ) {
    const result = await this.commandBus.execute(
      new ProcessARYardCommand(file.buffer, body.companyId),
    );

    return result;
  }

  /**
   * Shipping Lines Document
   */
  @Post('Shipping-Lines-Document')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description: 'Upload Excel file + metadata',
    type: ARFreightDto,
  })
  @UseInterceptors(FileInterceptor('dataFile'))
  public async shippingLinesDocument(
    @UploadedFile(new ExcelFilePipe()) file: MulterFile,
    @Body() body: ARFreightDto,
  ) {
    return this.commandBus.execute(
      new ProcessARShippingLinesCommand(file.buffer, body.companyId),
    );
  }

  /**
   * Post batch to D365FO
   */
  @Post('PostToDFO')
  @ApiBody({
    description: 'Post batch enhanced records to D365FO',
    type: PostToDFODto,
  })
  public async postToDFO(@Body() body: PostToDFODto) {
    const result = await this.commandBus.execute(
      new PostARBatchToDFOCommand(body.batchId),
    );

    return result;
  }
}

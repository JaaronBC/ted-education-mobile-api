import { InternalServerErrorException, Logger } from '@nestjs/common';
import { createCanvas } from '@napi-rs/canvas';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LABS_UPLOAD_MIME_TYPE } from '../../src/health/labs/labs.constants';
import { LabsService } from '../../src/health/labs/labs.service';
import * as ocrModule from '../../src/health/labs/extraction/extraction.ocr';

type PdfObject = {
  id: number;
  body: Buffer;
};

const OCR_CACHE_PATH = join(tmpdir(), 'ted-labs-tesseract-cache');

function makeUploadFile(
  buffer: Buffer,
  originalname = 'synthetic-lab.pdf',
): Express.Multer.File {
  return {
    fieldname: 'file',
    originalname,
    encoding: '7bit',
    mimetype: LABS_UPLOAD_MIME_TYPE,
    size: buffer.byteLength,
    destination: '',
    filename: originalname,
    path: `/tmp/${originalname}`,
    stream: undefined as never,
    buffer,
  } as Express.Multer.File;
}

function escapePdfText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function buildPdf(objects: PdfObject[]): Buffer {
  const sorted = [...objects].sort((left, right) => left.id - right.id);
  const maxId = sorted[sorted.length - 1]?.id ?? 0;

  const chunks: Buffer[] = [];
  const offsets = Array.from<number>({
    length: maxId + 1,
  }).fill(0);

  const header = Buffer.from('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n', 'binary');
  chunks.push(header);

  let runningOffset = header.byteLength;
  for (const object of sorted) {
    offsets[object.id] = runningOffset;

    const objectHeader = Buffer.from(`${object.id} 0 obj\n`, 'utf8');
    const objectFooter = Buffer.from('\nendobj\n', 'utf8');

    chunks.push(objectHeader, object.body, objectFooter);

    runningOffset +=
      objectHeader.byteLength +
      object.body.byteLength +
      objectFooter.byteLength;
  }

  const xrefOffset = runningOffset;
  const xrefLines = [`xref\n0 ${maxId + 1}\n`, '0000000000 65535 f \n'];

  for (let id = 1; id <= maxId; id++) {
    xrefLines.push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  }

  const trailer = `trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  chunks.push(Buffer.from(xrefLines.join(''), 'utf8'));
  chunks.push(Buffer.from(trailer, 'utf8'));

  return Buffer.concat(chunks);
}

function buildDigitalLabPdf(pages: string[][]): Buffer {
  const objects: PdfObject[] = [];
  const pageObjectIds: number[] = [];

  objects.push({
    id: 1,
    body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'utf8'),
  });

  let nextId = 4;
  for (const lines of pages) {
    const pageId = nextId;
    const contentId = nextId + 1;
    nextId += 2;

    pageObjectIds.push(pageId);

    const streamLines = [
      'BT',
      '/F1 14 Tf',
      '72 740 Td',
      ...lines.flatMap((line, index) => {
        const escaped = escapePdfText(line);
        return index === 0
          ? [`(${escaped}) Tj`]
          : ['0 -18 Td', `(${escaped}) Tj`];
      }),
      'ET',
    ];

    const stream = streamLines.join('\n');

    objects.push({
      id: contentId,
      body: Buffer.from(
        `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
        'utf8',
      ),
    });

    objects.push({
      id: pageId,
      body: Buffer.from(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
        'utf8',
      ),
    });
  }

  objects.push({
    id: 2,
    body: Buffer.from(
      `<< /Type /Pages /Count ${pageObjectIds.length} /Kids [${pageObjectIds
        .map((id) => `${id} 0 R`)
        .join(' ')}] >>`,
      'utf8',
    ),
  });

  objects.push({
    id: 3,
    body: Buffer.from(
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      'utf8',
    ),
  });

  return buildPdf(objects);
}

function buildImagePdf(
  imageData: Uint8Array,
  width: number,
  height: number,
): Buffer {
  const imageStream = Buffer.from(imageData);
  const imageObjectBody = Buffer.concat([
    Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${imageStream.byteLength} >>\nstream\n`,
      'utf8',
    ),
    imageStream,
    Buffer.from('\nendstream', 'utf8'),
  ]);

  const contentStream = `q\n${width} 0 0 ${height} 0 0 cm\n/Im0 Do\nQ`;

  return buildPdf([
    {
      id: 1,
      body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'utf8'),
    },
    {
      id: 2,
      body: Buffer.from('<< /Type /Pages /Count 1 /Kids [5 0 R] >>', 'utf8'),
    },
    {
      id: 3,
      body: imageObjectBody,
    },
    {
      id: 4,
      body: Buffer.from(
        `<< /Length ${Buffer.byteLength(contentStream)} >>\nstream\n${contentStream}\nendstream`,
        'utf8',
      ),
    },
    {
      id: 5,
      body: Buffer.from(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /XObject << /Im0 3 0 R >> >> /Contents 4 0 R >>`,
        'utf8',
      ),
    },
  ]);
}

async function buildScannedLabPdf(text: string): Promise<Buffer> {
  const width = 1400;
  const height = 420;

  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');

  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);

  context.fillStyle = '#000000';
  context.font = '56px Arial';
  context.fillText('Collected 2026-02-20', 60, 110);
  context.fillText(text, 60, 220);
  context.fillText('Ref 0.40 - 4.50', 60, 320);

  const jpeg = await canvas.encode('jpeg');
  return buildImagePdf(jpeg, width, height);
}

function hasLocalDeterministicOcrLanguageData(): boolean {
  if (!existsSync(OCR_CACHE_PATH)) {
    return false;
  }

  const queue = [OCR_CACHE_PATH];
  while (queue.length > 0) {
    const current = queue.pop() as string;
    const entries = readdirSync(current, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(full);
        continue;
      }

      if (/\beng(?:\.traineddata)?(?:\.gz)?\b/i.test(entry.name)) {
        return true;
      }
    }
  }

  return false;
}

describe('Labs PDF processing (integration)', () => {
  let service: LabsService;

  beforeEach(() => {
    vi.restoreAllMocks();
    service = new LabsService();
  });

  it('processes a digital PDF with multiple supported measurements and collection date', async () => {
    const pdf = buildDigitalLabPdf([
      [
        'Collected on 2026-01-15',
        'TSH 2.10 uIU/mL Ref 0.40 - 4.50',
        'Free T4 1.20 ng/dL Ref 0.80 - 1.80',
        'TRAb 1.30 IU/L Ref 0.00 - 1.75',
      ],
    ]);

    const response = await service.uploadLabPdf(makeUploadFile(pdf));

    expect(response.collectedAt).toBe('2026-01-15');

    expect(response.measurements.tsh).toEqual({
      value: 2.1,
      unit: 'uIU/mL',
      referenceRange: { low: 0.4, high: 4.5 },
    });

    expect(response.measurements.freeT4).toEqual({
      value: 1.2,
      unit: 'ng/dL',
      referenceRange: { low: 0.8, high: 1.8 },
    });

    expect(response.measurements.trab).toEqual({
      value: 1.3,
      unit: 'IU/L',
      referenceRange: { low: 0, high: 1.75 },
    });
  });

  it('processes multi-page digital reports with partial results and unsupported measurements', async () => {
    const pdf = buildDigitalLabPdf([
      [
        'Collection Date: 2026-03-05',
        'TSH 1.90 mIU/L Ref 0.40 - 4.50',
        'Vitamin D 20 ng/mL',
      ],
      ['TPO Ab 28 IU/mL Ref 0 - 34', 'TSI 145 % Ref 0 - 140'],
    ]);

    const response = await service.uploadLabPdf(
      makeUploadFile(pdf, 'multi-page-lab.pdf'),
    );

    expect(response.filename).toBe('multi-page-lab.pdf');
    expect(response.collectedAt).toBe('2026-03-05');

    expect(response.measurements.tsh).toEqual({
      value: 1.9,
      unit: 'mIU/L',
      referenceRange: { low: 0.4, high: 4.5 },
    });

    expect(response.measurements.tpo).toEqual({
      value: 28,
      unit: 'IU/mL',
      referenceRange: { low: 0, high: 34 },
    });

    expect(response.measurements.tsi).toEqual({
      value: 145,
      unit: '%',
      referenceRange: { low: 0, high: 140 },
    });

    expect(response.measurements.selenium).toBeNull();
  });

  it('does not misclassify Total T3/T4 rows as Free T3/Free T4', async () => {
    const pdf = buildDigitalLabPdf([
      [
        'Collected 2026-02-18',
        'Total T3 120 ng/dL Ref 80 - 200',
        'Total T4 8.1 ug/dL Ref 5.0 - 12.0',
      ],
    ]);

    const response = await service.uploadLabPdf(makeUploadFile(pdf));

    expect(response.measurements.freeT3).toBeNull();
    expect(response.measurements.freeT4).toBeNull();
    expect(response.measurements.tsh).toBeNull();
  });

  it('returns successful output with all-null measurements when no supported labs are recognized', async () => {
    const pdf = buildDigitalLabPdf([
      [
        'Collected on 2026-04-10',
        'Comprehensive metabolic panel',
        'Glucose 95 mg/dL',
        'Creatinine 0.9 mg/dL',
      ],
    ]);

    const response = await service.uploadLabPdf(makeUploadFile(pdf));

    expect(response.collectedAt).toBe('2026-04-10');
    expect(response.measurements).toEqual({
      tsh: null,
      freeT4: null,
      freeT3: null,
      trab: null,
      tsi: null,
      tpo: null,
      selenium: null,
    });
  });

  it('selects OCR fallback for image-based PDFs without embedded text', async () => {
    const pdf = await buildScannedLabPdf('TSH 2.10 uIU/mL');
    const ocrSpy = vi
      .spyOn(ocrModule, 'extractPdfDocumentWithOcr')
      .mockResolvedValue({
        text: 'Collected on 2026-02-20\nTSH 2.10 uIU/mL Ref 0.40 - 4.50',
        tokens: [],
      });

    const response = await service.uploadLabPdf(
      makeUploadFile(pdf, 'scan.pdf'),
    );

    expect(ocrSpy).toHaveBeenCalledTimes(1);
    expect(ocrSpy.mock.calls[0][0]).toBeInstanceOf(Buffer);
    expect(ocrSpy.mock.calls[0][1]).toBeInstanceOf(Logger);
    expect(response.measurements.tsh).toEqual({
      value: 2.1,
      unit: 'uIU/mL',
      referenceRange: { low: 0.4, high: 4.5 },
    });
  });

  it('runs real OCR extraction on scanned synthetic PDFs when local eng resources are already present', async () => {
    expect(hasLocalDeterministicOcrLanguageData()).toBe(true);

    const pdf = await buildScannedLabPdf('TSH 2.10 mIU/L');

    const response = await service.uploadLabPdf(
      makeUploadFile(pdf, 'scan-real-ocr.pdf'),
    );

    expect(response.collectedAt).toBe('2026-02-20');
    expect(response.measurements.tsh).toEqual({
      value: 2.1,
      unit: 'mIU/L',
      referenceRange: { low: 0.4, high: 4.5 },
    });
    expect(response.measurements.freeT4).toBeNull();
    expect(response.measurements.freeT3).toBeNull();
    expect(response.measurements.trab).toBeNull();
    expect(response.measurements.tsi).toBeNull();
    expect(response.measurements.tpo).toBeNull();
    expect(response.measurements.selenium).toBeNull();
  });

  it('maps empty PDF content to BadRequestException', async () => {
    const file = makeUploadFile(Buffer.alloc(0), 'empty.pdf');
    const rejection = expect(service.uploadLabPdf(file)).rejects;

    await rejection.toThrow('Invalid PDF file');
  });

  it('maps corrupted PDF content to BadRequestException', async () => {
    const corrupted = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>',
      'utf8',
    );

    await expect(
      service.uploadLabPdf(makeUploadFile(corrupted)),
    ).rejects.toThrow('Invalid PDF file');
  });

  it('propagates OCR component failures as InternalServerErrorException', async () => {
    const pdf = await buildScannedLabPdf('TSH 2.10 uIU/mL');

    vi.spyOn(ocrModule, 'extractPdfDocumentWithOcr').mockRejectedValue(
      new Error('forced-ocr-failure'),
    );

    const rejection = expect(service.uploadLabPdf(makeUploadFile(pdf))).rejects;

    await rejection.toThrow(InternalServerErrorException);
    await rejection.toThrow('Failed to process PDF');
  });
});

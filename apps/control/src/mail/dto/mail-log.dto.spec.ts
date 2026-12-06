import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { MailLogQueryDto } from './mail-log.dto';

const errors = (query: Record<string, string>) => validateSync(plainToInstance(MailLogQueryDto, query)).map((e) => e.property);

describe('Filter des Mail-Protokolls', () => {
  it('nimmt gültige Werte an', () => {
    expect(errors({ page: '2', perPage: '100', status: 'failed' })).toEqual([]);
  });

  it('begrenzt page und perPage nach oben', () => {
    expect(errors({ page: '10001' })).toEqual(['page']);
    expect(errors({ perPage: '101' })).toEqual(['perPage']);
    expect(errors({ page: '0' })).toEqual(['page']);
  });
});

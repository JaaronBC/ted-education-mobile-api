import { describe, expect, it } from 'vitest';

import { reconstructRowsFromTokens } from './parsing.reconstruction';
import type { LabDocumentToken } from '../types/types.documents';

function token(input: {
  text: string;
  page: number;
  x: number;
  y: number;
  width?: number;
  height?: number;
}): LabDocumentToken {
  return {
    text: input.text,
    page: input.page,
    bbox: {
      x: input.x,
      y: input.y,
      width: input.width ?? 10,
      height: input.height ?? 10,
    },
  };
}

describe('parsing.reconstruction', () => {
  it('returns an empty result for empty or whitespace-only tokens', () => {
    const rows = reconstructRowsFromTokens([
      token({ text: '   ', page: 1, x: 10, y: 10 }),
    ]);

    expect(rows).toEqual([]);
  });

  it('groups tokens by page and nearby row centers, then sorts by x', () => {
    const rows = reconstructRowsFromTokens([
      token({ text: '2.1', page: 2, x: 40, y: 20 }),
      token({ text: 'TSH', page: 2, x: 10, y: 20.2 }),
      token({ text: 'Free', page: 1, x: 10, y: 10 }),
      token({ text: 'T4', page: 1, x: 32, y: 10.1 }),
    ]);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ page: 1, text: 'Free T4' });
    expect(rows[0].columns).toEqual(['Free T4']);
    expect(rows[1]).toMatchObject({ page: 2, text: 'TSH 2.1' });
  });

  it('splits columns when token gaps exceed threshold', () => {
    const rows = reconstructRowsFromTokens([
      token({ text: 'TSH', page: 1, x: 10, y: 10, width: 10 }),
      token({ text: '2.4', page: 1, x: 24, y: 10, width: 10 }),
      token({ text: 'uIU/mL', page: 1, x: 70, y: 10, width: 10 }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0].columns).toEqual(['TSH 2.4', 'uIU/mL']);
    expect(rows[0].text).toBe('TSH 2.4 uIU/mL');
  });

  it('keeps tokens in a single column when gaps are below threshold', () => {
    const rows = reconstructRowsFromTokens([
      token({ text: 'Free', page: 1, x: 10, y: 10, width: 20 }),
      token({ text: 'T3', page: 1, x: 31, y: 10, width: 8 }),
      token({ text: '3.2', page: 1, x: 42, y: 10, width: 8 }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0].columns).toEqual(['Free T3 3.2']);
  });

  it('orders multiple rows within the same page by row center y', () => {
    const rows = reconstructRowsFromTokens([
      token({ text: 'rowB', page: 1, x: 12, y: 40, height: 8 }),
      token({ text: 'rowA', page: 1, x: 12, y: 10, height: 14 }),
      token({ text: 'valueB', page: 1, x: 42, y: 40, height: 8 }),
      token({ text: 'valueA', page: 1, x: 42, y: 10, height: 14 }),
    ]);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ page: 1, text: 'rowA valueA' });
    expect(rows[1]).toMatchObject({ page: 1, text: 'rowB valueB' });
  });
});

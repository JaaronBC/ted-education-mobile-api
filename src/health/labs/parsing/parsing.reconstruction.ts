import type {
  LabDocumentToken,
  ReconstructedLabRow,
} from '../types/types.documents';

export function reconstructRowsFromTokens(
  tokens: LabDocumentToken[],
): ReconstructedLabRow[] {
  const cleanTokens = tokens
    .map((token) => ({
      ...token,
      text: token.text.trim(),
    }))
    .filter((token) => token.text.length > 0)
    .sort((left, right) => {
      if (left.page !== right.page) {
        return left.page - right.page;
      }

      const leftCenterY = left.bbox.y + left.bbox.height / 2;
      const rightCenterY = right.bbox.y + right.bbox.height / 2;

      if (Math.abs(leftCenterY - rightCenterY) > 0.1) {
        return leftCenterY - rightCenterY;
      }

      return left.bbox.x - right.bbox.x;
    });

  if (cleanTokens.length === 0) {
    return [];
  }

  const rowsByPage = new Map<number, Array<Array<LabDocumentToken>>>();

  for (const token of cleanTokens) {
    const rowGroups = rowsByPage.get(token.page) ?? [];
    const centerY = token.bbox.y + token.bbox.height / 2;
    // Row grouping tolerance scales with token height to stay robust across
    // mixed fonts while still avoiding cross-row merges.
    const rowTolerance = Math.max(3, token.bbox.height * 0.65);

    let targetRow: Array<LabDocumentToken> | undefined;
    for (const row of rowGroups) {
      const rowCenterY = average(
        row.map((entry) => entry.bbox.y + entry.bbox.height / 2),
      );
      if (Math.abs(rowCenterY - centerY) <= rowTolerance) {
        targetRow = row;
        break;
      }
    }

    if (!targetRow) {
      targetRow = [];
      rowGroups.push(targetRow);
      rowsByPage.set(token.page, rowGroups);
    }

    targetRow.push(token);
  }

  const reconstructed: ReconstructedLabRow[] = [];

  const pages = [...rowsByPage.keys()].sort((left, right) => left - right);
  for (const page of pages) {
    const rowGroups = rowsByPage.get(page) ?? [];
    rowGroups.sort((left, right) => {
      const leftY = average(
        left.map((entry) => entry.bbox.y + entry.bbox.height / 2),
      );
      const rightY = average(
        right.map((entry) => entry.bbox.y + entry.bbox.height / 2),
      );
      return leftY - rightY;
    });

    for (const row of rowGroups) {
      row.sort((left, right) => left.bbox.x - right.bbox.x);

      const columns: string[] = [];
      let currentColumn: string[] = [];
      let previous: LabDocumentToken | undefined;

      for (const token of row) {
        if (!previous) {
          currentColumn.push(token.text);
          previous = token;
          continue;
        }

        const previousRight = previous.bbox.x + previous.bbox.width;
        const gap = token.bbox.x - previousRight;
        const gapThreshold = Math.max(18, previous.bbox.width * 0.75);

        if (gap > gapThreshold) {
          columns.push(currentColumn.join(' ').trim());
          currentColumn = [token.text];
        } else {
          currentColumn.push(token.text);
        }

        previous = token;
      }

      if (currentColumn.length > 0) {
        columns.push(currentColumn.join(' ').trim());
      }

      const text = columns.join(' ').replace(/\s+/g, ' ').trim();
      if (!text) {
        continue;
      }

      reconstructed.push({
        page,
        y: average(row.map((entry) => entry.bbox.y + entry.bbox.height / 2)),
        columns,
        text,
      });
    }
  }

  return reconstructed;
}

function average(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }

  return values.reduce((total, value) => total + value, 0) / values.length;
}

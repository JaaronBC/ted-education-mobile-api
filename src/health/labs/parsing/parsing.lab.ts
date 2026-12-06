import {
  LAB_MEASUREMENT_DEFINITIONS,
  createEmptyParsedMeasurements,
  type MeasurementDefinition,
} from './parsing.definitions';
import { reconstructRowsFromTokens } from './parsing.reconstruction';
import { parseCollectedAt } from './parsing.date';
import {
  collectReferenceRangeCandidates,
  hasReliableTwoSidedRange,
  parseReferenceRange,
} from './parsing.reference-range';
import { parseMeasurementUnit } from './parsing.measurements';
import type { StructuredLabDocument } from '../types/types.documents';
import type {
  LabMeasurementId,
  ParsedLabReport,
  ParsedMeasurement,
} from '../types/types.measurements';

type ParsedLine = {
  text: string;
  normalized: string;
};

type CandidateContext = {
  line: ParsedLine;
  combinedText: string;
};

type ParsedValue = {
  value: number;
  index: number;
};

type ParsedCandidate = {
  measurement: ParsedMeasurement;
  score: number;
};

const SCORE_WEIGHTS = {
  value: 5,
  unit: 3,
  range: 2,
  resultKeyword: 1,
} as const;

// Parses a structured lab document into a parsed lab report, extracting measurements, reference ranges, and collection date.
export function parseLabReportDocument(
  document: StructuredLabDocument,
): ParsedLabReport {
  const rows = reconstructRowsFromTokens(document.tokens);
  const lineSource = rows
    .map((row) => row.text)
    .filter((line) => line.length > 0);

  if (lineSource.length > 0) {
    return parseLabReportLines(lineSource);
  }

  return parseLabReportText(document.fallbackText ?? '');
}

export function parseLabReportText(text: string): ParsedLabReport {
  return parseLabReportLines(text.replace(/\r\n?/g, '\n').split('\n'));
}

// Main parsing workflow
function parseLabReportLines(lines: string[]): ParsedLabReport {
  const sanitizedLines = lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const parsedLines = sanitizedLines.map((text) => ({
    text,
    normalized: normalizeText(text),
  }));

  const measurements = createEmptyParsedMeasurements();

  for (const definition of LAB_MEASUREMENT_DEFINITIONS) {
    const candidates = findMeasurementCandidates(
      parsedLines,
      definition.aliases,
    )
      .map((context) => parseMeasurementCandidate(context, definition))
      .filter((candidate): candidate is ParsedCandidate => candidate !== null);

    if (candidates.length === 0) {
      continue;
    }

    candidates.sort((left, right) => right.score - left.score);
    measurements[definition.id] = candidates[0].measurement;
  }

  return {
    collectedAt: parseCollectedAt(sanitizedLines),
    measurements,
  };
}

// Candidate identification
function findMeasurementCandidates(
  parsedLines: ParsedLine[],
  aliases: RegExp[],
): CandidateContext[] {
  const candidates: CandidateContext[] = [];

  for (let index = 0; index < parsedLines.length; index++) {
    const line = parsedLines[index];
    if (!aliases.some((alias) => alias.test(line.text))) {
      continue;
    }

    if (isExcludedNarrativeLine(line.normalized)) {
      continue;
    }

    const nextLine =
      index + 1 < parsedLines.length ? parsedLines[index + 1] : undefined;

    const shouldCombineWithNext =
      nextLine !== undefined &&
      (isRangeContinuationLine(line.text, nextLine.text) ||
        isValueContinuationLine(line.text, nextLine.text));

    candidates.push({
      line,
      combinedText: shouldCombineWithNext
        ? `${line.text} ${nextLine.text}`
        : line.text,
    });
  }

  return candidates;
}

function isExcludedNarrativeLine(normalized: string): boolean {
  return /(interpretation|comment|clinical\s+correlation|impression|note\s*:)/.test(
    normalized,
  );
}

function isRangeContinuationLine(line: string, nextLine: string): boolean {
  const normalizedLine = normalizeText(line);
  const normalizedNext = normalizeText(nextLine);

  if (!/^\d/.test(normalizedNext)) {
    return false;
  }

  if (/(?:ref|reference)\s*range/.test(normalizedLine)) {
    return true;
  }

  // After normalization, hyphen/en dash/em dash continuations all end with '-'.
  return /(?:-|\d+(?:\.\d+)?\s*-)\s*$/.test(normalizedLine);
}

function isValueContinuationLine(line: string, nextLine: string): boolean {
  if (/\d+\.\d+|\b\d{2,}\b/.test(line)) {
    return false;
  }

  return /^\d/.test(normalizeText(nextLine));
}

// Candidate interpretation
function parseMeasurementCandidate(
  context: CandidateContext,
  definition: MeasurementDefinition,
): ParsedCandidate | null {
  if (definition.id === 'tsh' && hasTrAbContext(context.combinedText)) {
    return null;
  }

  if (isTotalHormoneRow(context.combinedText, definition.id)) {
    return null;
  }

  const lineToParse = context.combinedText;
  const hasAmbiguousLeadingValue = hasAmbiguousValue(
    lineToParse,
    definition.aliases,
  );
  const rangeCandidates = collectReferenceRangeCandidates(lineToParse);

  const parsedValue = hasAmbiguousLeadingValue
    ? null
    : parseMeasurementValue(lineToParse, definition.aliases, rangeCandidates);
  const unit = parseMeasurementUnit(lineToParse, definition.unitPattern, {
    valueIndex: parsedValue?.index,
    rangeCandidates,
  });
  const range = parseReferenceRange(
    lineToParse,
    parsedValue?.index,
    rangeCandidates,
  );

  if (
    hasAmbiguousLeadingValue &&
    !hasReliableTwoSidedRange(lineToParse, rangeCandidates)
  ) {
    return null;
  }

  const value = parsedValue?.value ?? null;

  if (value === null && !unit && !range) {
    return null;
  }

  const measurement: ParsedMeasurement = {
    ...(value !== null ? { value } : {}),
    ...(unit ? { unit } : {}),
    ...(range ? { referenceRange: range } : {}),
  };

  const score =
    (value !== null ? SCORE_WEIGHTS.value : 0) +
    (unit ? SCORE_WEIGHTS.unit : 0) +
    (range ? SCORE_WEIGHTS.range : 0) +
    (context.line.normalized.includes('result')
      ? SCORE_WEIGHTS.resultKeyword
      : 0);

  return {
    measurement,
    score,
  };
}

function hasTrAbContext(text: string): boolean {
  const normalized = normalizeText(text);
  return /(receptor\s+antibod|\btrab\b|\btshr\b|tsh-r)/.test(normalized);
}

function isTotalHormoneRow(
  text: string,
  measurementId: LabMeasurementId,
): boolean {
  const normalized = normalizeText(text);

  // This parser intentionally does not map Total T3/T4 rows into Free T3/T4
  // because they are clinically distinct measurements with different units
  // and reference intervals in many lab systems.
  if (measurementId === 'freeT3') {
    const hasFreeLabel = /\b(?:free\s*t3|t3\s*free)\b/.test(normalized);
    const hasTotalLabel = /\b(?:total\s*t3|t3\s*total)\b/.test(normalized);
    const hasContradictoryFreeTotalLabel =
      /\b(?:free\s*t3|t3\s*free)\s*total\b|\btotal\s*(?:free\s*t3|t3\s*free)\b/.test(
        normalized,
      );

    if (hasContradictoryFreeTotalLabel) {
      return true;
    }

    if (!hasFreeLabel && hasTotalLabel) {
      return true;
    }

    return false;
  }

  if (measurementId === 'freeT4') {
    const hasFreeLabel = /\b(?:free\s*t4|t4\s*free)\b/.test(normalized);
    const hasTotalLabel = /\b(?:total\s*t4|t4\s*total)\b/.test(normalized);
    const hasContradictoryFreeTotalLabel =
      /\b(?:free\s*t4|t4\s*free)\s*total\b|\btotal\s*(?:free\s*t4|t4\s*free)\b/.test(
        normalized,
      );

    if (hasContradictoryFreeTotalLabel) {
      return true;
    }

    if (!hasFreeLabel && hasTotalLabel) {
      return true;
    }

    return false;
  }

  return false;
}

// Measurement value parsing

function parseMeasurementValue(
  text: string,
  aliases: RegExp[],
  rangeCandidates: Array<{ index: number; end: number }>,
): ParsedValue | null {
  if (hasInequalityValue(text, aliases)) {
    return null;
  }

  const aliasMatch = findAliasMatch(text, aliases);
  if (!aliasMatch) {
    return null;
  }

  const afterAliasStart = aliasMatch.index + aliasMatch.match.length;
  const afterAlias = text.slice(afterAliasStart, afterAliasStart + 80);

  // Keep value extraction intentionally narrow to avoid consuming ages,
  // reference-range bounds, and other non-result numbers near aliases.
  const numberMatches = afterAlias.matchAll(/\b\d+(?:\.\d+)?\b/g);
  for (const match of numberMatches) {
    const raw = match[0];
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      continue;
    }

    const indexWithinAfterAlias = match.index;
    if (indexWithinAfterAlias === undefined) {
      continue;
    }

    const index = afterAliasStart + indexWithinAfterAlias;

    const prefix = text.slice(Math.max(0, index - 1), index);
    if (prefix === '/' || prefix === '-') {
      continue;
    }

    const suffix = text.slice(index + raw.length, index + raw.length + 8);
    if (/\s*(?:yr|years?|months?)\b/i.test(suffix)) {
      continue;
    }

    if (isWithinReferenceRangeSpan(index, raw.length, rangeCandidates)) {
      continue;
    }

    return { value, index };
  }

  return null;
}

function isWithinReferenceRangeSpan(
  startIndex: number,
  tokenLength: number,
  rangeCandidates: Array<{ index: number; end: number }>,
): boolean {
  const endIndex = startIndex + tokenLength;
  return rangeCandidates.some(
    (candidate) => startIndex >= candidate.index && endIndex <= candidate.end,
  );
}

function hasInequalityValue(text: string, aliases: RegExp[]): boolean {
  return aliases.some((alias) => {
    const matched = alias.exec(text);
    if (!matched || typeof matched.index !== 'number') {
      return false;
    }

    const after = text.slice(
      matched.index + matched[0].length,
      matched.index + matched[0].length + 24,
    );
    return /^\s*[:=]?\s*(?:<|>|≤|≥)/.test(after);
  });
}

function hasAmbiguousValue(text: string, aliases: RegExp[]): boolean {
  const aliasMatch = findAliasMatch(text, aliases);
  if (!aliasMatch) {
    return false;
  }

  const afterAlias = text.slice(
    aliasMatch.index + aliasMatch.match.length,
    aliasMatch.index + aliasMatch.match.length + 32,
  );
  // OCR often confuses 0/8 with O/B in leading result positions.
  // We drop those candidate values unless a reliable range is still present.
  return /^\s*[:=]?\s*(?:[bBoO][.,]?\d|\d+[.,]?\d*[oObB]|\d+\.[oObB]\d+)/.test(
    afterAlias,
  );
}

// Finds the first match of any alias in the text and returns its index and matched string.
function findAliasMatch(
  text: string,
  aliases: RegExp[],
): { index: number; match: string } | null {
  for (const alias of aliases) {
    const match = alias.exec(text);
    if (match && typeof match.index === 'number') {
      return {
        index: match.index,
        match: match[0],
      };
    }
  }

  return null;
}

function normalizeText(text: string): string {
  return text
    .replace(/[–—]/g, '-')
    .replace(/[µμ]/g, 'u')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

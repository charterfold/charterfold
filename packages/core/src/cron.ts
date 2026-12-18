const FIELD_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 7], // day of week (0 and 7 are Sunday)
];

function isValidField(field: string, min: number, max: number): boolean {
  if (field.length === 0) return false;
  for (const part of field.split(",")) {
    if (part.length === 0) return false;
    const pieces = part.split("/");
    if (pieces.length > 2) return false;
    const [rangePart, stepPart] = pieces;
    if (!rangePart) return false;

    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return false;
      if (Number(stepPart) < 1) return false;
    }

    let start: number;
    let end: number;

    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (/^\d+$/.test(rangePart)) {
      start = Number(rangePart);
      end = stepPart !== undefined ? max : start;
    } else {
      const match = /^(\d+)-(\d+)$/.exec(rangePart);
      if (!match) return false;
      start = Number(match[1]);
      end = Number(match[2]);
    }

    if (start < min || end > max || start > end) return false;
  }
  return true;
}

export function isValidCron(expression: string): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return fields.every((field, index) => {
    const [min, max] = FIELD_RANGES[index];
    return isValidField(field, min, max);
  });
}

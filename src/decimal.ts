const PATTERN = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;

export const MAX_DIGITS = 38;

/** True for a plain decimal without exponent and with at most 38 digits in all. */
export function isDecimalText(text: string): boolean {
  return PATTERN.test(text) && text.replace(/[-.]/g, "").length <= MAX_DIGITS;
}

/**
 * An exact, immutable decimal: `coefficient` divided by 10 to the power of `scale`.
 *
 * The scale is kept, so "2999.10" prints "2999.10" and is still equal to "2999.1". The operators of
 * JavaScript are refused, since they would compare text or lose digits.
 */
export class Decimal {
  readonly coefficient: bigint;
  readonly scale: number;

  private constructor(coefficient: bigint, scale: number) {
    this.coefficient = coefficient;
    this.scale = scale;
    Object.freeze(this);
  }

  static parse(text: string): Decimal {
    if (typeof text !== "string" || !isDecimalText(text)) {
      throw new RangeError(`a decimal is a plain number of at most ${MAX_DIGITS} digits, as text`);
    }
    const point = text.indexOf(".");
    const scale = point < 0 ? 0 : text.length - point - 1;
    return new Decimal(BigInt(text.replace(".", "")), scale);
  }

  /** Every digit, without exponent. */
  toString(): string {
    const digits = this.coefficient.toString().replace("-", "");
    const sign = this.coefficient < 0n ? "-" : "";
    if (this.scale === 0) return sign + digits;
    const padded = digits.padStart(this.scale + 1, "0");
    return `${sign}${padded.slice(0, -this.scale)}.${padded.slice(-this.scale)}`;
  }

  toJSON(): string {
    return this.toString();
  }

  /** Negative, zero or positive, as `Array.prototype.sort` wants it. */
  compare(other: Decimal): number {
    const scale = Math.max(this.scale, other.scale);
    const left = this.coefficient * 10n ** BigInt(scale - this.scale);
    const right = other.coefficient * 10n ** BigInt(scale - other.scale);
    return left < right ? -1 : left > right ? 1 : 0;
  }

  /** The same amount, whatever the zeros at the end. */
  equals(other: Decimal): boolean {
    return this.compare(other) === 0;
  }

  /** The nearest binary float. INEXACT: only for a chart or an estimate. */
  toNumber(): number {
    return Number(this.toString());
  }

  /** Always throws: use `compare`, `equals`, `toString` or `toNumber`. */
  valueOf(): never {
    throw new TypeError("a Decimal has no operators: use compare, equals, toString or toNumber");
  }
}

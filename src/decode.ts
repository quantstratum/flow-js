import { Decimal, isDecimalText, MAX_DIGITS } from "./decimal.js";
import { ProtocolError } from "./errors.js";

/** A JSON number that is not a plain safe integer, as its own text. No field of the contract has one. */
export class JsonNumber {
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  toString(): string {
    return this.text;
  }

  toJSON(): string {
    return this.text;
  }
}

// The types of ES2024 do not have the context of a reviver yet.
type Reviver = (key: string, value: unknown) => unknown;

function revive(_key: string, value: unknown, context: { source?: string }): unknown {
  if (typeof value !== "number") return value;
  const source = context.source ?? "";
  // The text decides: 1.0 and 9007199254740990.6 would both look like safe integers.
  if (!/^-?[0-9]+$/.test(source) || !Number.isSafeInteger(value)) return new JsonNumber(source);
  return value === 0 ? 0 : value;
}

export function decodeJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(body),
      revive as Reviver,
    ) as unknown;
  } catch {
    throw new ProtocolError("the answer is not valid JSON", true);
  }
}

/** The fields of one JSON object, with its path for the messages. Unknown fields are ignored. */
export class Fields {
  readonly #values: Readonly<Record<string, unknown>>;
  readonly #path: string;

  constructor(value: unknown, path: string) {
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      value instanceof JsonNumber
    ) {
      throw new ProtocolError(`${path} is not an object`);
    }
    this.#values = value as Readonly<Record<string, unknown>>;
    this.#path = path;
  }

  #get(name: string): unknown {
    if (!Object.hasOwn(this.#values, name)) {
      throw new ProtocolError(`${this.#path}.${name} is missing`);
    }
    return this.#values[name];
  }

  #wrong(name: string, wanted: string): ProtocolError {
    return new ProtocolError(`${this.#path}.${name} is not ${wanted}`);
  }

  text(name: string): string {
    const value = this.#get(name);
    if (typeof value !== "string") throw this.#wrong(name, "a string");
    return value;
  }

  textOrNull(name: string): string | null {
    return this.#get(name) === null ? null : this.text(name);
  }

  boolean(name: string): boolean {
    const value = this.#get(name);
    if (typeof value !== "boolean") throw this.#wrong(name, "a boolean");
    return value;
  }

  integer(name: string): number {
    const value = this.#get(name);
    if (typeof value !== "number" || value < 0) {
      throw this.#wrong(name, "an integer from 0 to 2^53 - 1");
    }
    return value;
  }

  integerOrNull(name: string): number | null {
    return this.#get(name) === null ? null : this.integer(name);
  }

  decimal(name: string): Decimal {
    const value = this.#get(name);
    if (typeof value !== "string" || !isDecimalText(value)) {
      throw this.#wrong(name, `a decimal string of at most ${MAX_DIGITS} digits`);
    }
    return Decimal.parse(value);
  }

  decimalOrNull(name: string): Decimal | null {
    return this.#get(name) === null ? null : this.decimal(name);
  }

  child(name: string): Fields {
    return new Fields(this.#get(name), `${this.#path}.${name}`);
  }

  childOrNull(name: string): Fields | null {
    return this.#get(name) === null ? null : this.child(name);
  }

  rows<T>(name: string, read: (fields: Fields) => T): readonly T[] {
    const value = this.#get(name);
    if (!Array.isArray(value)) throw this.#wrong(name, "a list");
    return value.map((row, index) => read(new Fields(row, `${this.#path}.${name}.${index}`)));
  }

  rowsIfThere<T>(name: string, read: (fields: Fields) => T): readonly T[] | null {
    return Object.hasOwn(this.#values, name) ? this.rows(name, read) : null;
  }

  textMap(name: string): Readonly<Record<string, string>> {
    const fields = this.child(name);
    return Object.fromEntries(Object.keys(fields.#values).map((key) => [key, fields.text(key)]));
  }

  rawMap(name: string): Readonly<Record<string, unknown>> {
    return this.child(name).#values;
  }
}

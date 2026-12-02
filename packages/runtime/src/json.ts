import { EvalError, type Value } from "./value.ts";

/** 値が JSON の往復で変わらないことを確かめる。 */
export function assertJson(value: unknown): asserts value is Value {
  inspect(value, false);
}

/** ランタイムの省略可能な項目は JSON 上の省略に正規化する。 */
export function jsonSnapshot<T>(value: T): T {
  return inspect(value, true) as T;
}

function inspect(data: unknown, copy: boolean): unknown {
  const parents = new Set<object>();
  const invalid = () => new EvalError("Expected a JSON value");

  function visit(value: unknown): unknown {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value) && (copy || !Object.is(value, -0))) return value === 0 ? 0 : value;
    if (!value || typeof value !== "object" || parents.has(value)) throw invalid();
    parents.add(value);
    const out = Array.isArray(value) ? array(value) : record(value);
    parents.delete(value);
    return out;
  }

  function array(value: unknown[]): unknown[] | undefined {
    if (Reflect.ownKeys(value).length !== value.length + 1) throw invalid();
    const out: unknown[] | undefined = copy ? [] : undefined;
    for (let i = 0; i < value.length; i++) {
      const part = visit(field(value, i));
      out?.push(part);
    }
    return out;
  }

  function record(value: object): Record<string, unknown> | undefined {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw invalid();
    const out: Record<string, unknown> | undefined = copy ? {} : undefined;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") throw invalid();
      const item = field(value, key);
      if (copy && item === undefined) continue;
      const part = visit(item);
      if (out) {
        // __proto__ など継承元の属性だけは setter を通さず自分の属性として作る。
        if (key in Object.prototype) Object.defineProperty(out, key, { value: part, writable: true, enumerable: true, configurable: true });
        else out[key] = part;
      }
    }
    return out;
  }

  function field(value: object, key: PropertyKey): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) throw invalid();
    return descriptor.value;
  }
  return visit(data);
}

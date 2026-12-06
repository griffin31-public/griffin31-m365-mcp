import { createHash } from "node:crypto";

export interface DiffEntry {
  path: string;
  before: unknown;
  after: unknown;
}

/** JSON with sorted keys, so equal objects always hash the same. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

export function hashObject(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export function deepEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** What a PATCH of `patch` onto `before` changes. Nested objects are walked; arrays compare whole. */
export function diffPatch(before: unknown, patch: Record<string, unknown>, prefix = ""): DiffEntry[] {
  const base = isPlainObject(before) ? before : {};
  const out: DiffEntry[] = [];
  for (const [k, after] of Object.entries(patch)) {
    const path = prefix ? `${prefix}.${k}` : k;
    const prev = base[k];
    if (isPlainObject(after) && isPlainObject(prev)) out.push(...diffPatch(prev, after, path));
    else if (!deepEqual(prev, after)) out.push({ path, before: prev ?? null, after });
  }
  return out;
}

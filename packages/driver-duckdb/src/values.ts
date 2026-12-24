import {
  DuckDBArrayValue,
  DuckDBBlobValue,
  DuckDBListValue,
  DuckDBMapValue,
  DuckDBStructValue,
  DuckDBTupleValue,
  DuckDBTypeId,
  DuckDBUnionValue,
  DuckDBVariantValue,
  type DuckDBType,
  type DuckDBValue,
} from "@duckdb/node-api"
import { encodeValue, type CellValue } from "@rowhound/driver-api"

export function columnTypeName(type: DuckDBType): string {
  return type.alias ?? type.toString()
}

/** Gives a 32-bit float the digits that it was written with: 0.1, not 0.10000000149011612. */
function shortestFloat(value: number): number {
  for (let digits = 6; digits < 9; digits++) {
    const rounded = Number(value.toPrecision(digits))
    if (Math.fround(rounded) === value) return rounded
  }
  return value
}

/** A nested value as JSON. What JSON has no exact form for becomes text. */
function toJson(value: DuckDBValue): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value)
  if (typeof value === "bigint") {
    return Number.isSafeInteger(Number(value)) ? Number(value) : String(value)
  }
  if (
    value instanceof DuckDBListValue ||
    value instanceof DuckDBArrayValue ||
    value instanceof DuckDBTupleValue
  ) {
    return value.items.map(toJson)
  }
  if (value instanceof DuckDBStructValue) {
    return Object.fromEntries(Object.entries(value.entries).map(([key, item]) => [key, toJson(item)]))
  }
  if (value instanceof DuckDBMapValue) {
    return Object.fromEntries(value.entries.map((entry) => [String(entry.key), toJson(entry.value)]))
  }
  if (value instanceof DuckDBUnionValue || value instanceof DuckDBVariantValue) {
    return toJson(value.value)
  }
  return String(value)
}

export function encodeDuckDbValue(value: DuckDBValue, type: DuckDBType): CellValue {
  if (value === null) return { kind: "null" }
  switch (type.typeId) {
    case DuckDBTypeId.FLOAT:
      return { kind: "float", value: shortestFloat(value as number) }
    case DuckDBTypeId.DOUBLE:
      return { kind: "float", value: value as number }
    case DuckDBTypeId.DATE:
      return { kind: "date", value: String(value) }
    case DuckDBTypeId.TIME:
    case DuckDBTypeId.TIME_NS:
    case DuckDBTypeId.TIME_TZ:
      return { kind: "time", value: String(value) }
    case DuckDBTypeId.TIMESTAMP:
    case DuckDBTypeId.TIMESTAMP_S:
    case DuckDBTypeId.TIMESTAMP_MS:
    case DuckDBTypeId.TIMESTAMP_NS:
    case DuckDBTypeId.TIMESTAMP_TZ:
    case DuckDBTypeId.TIMESTAMP_TZ_NS:
      return { kind: "datetime", value: String(value) }
    case DuckDBTypeId.LIST:
    case DuckDBTypeId.ARRAY:
    case DuckDBTypeId.STRUCT:
    case DuckDBTypeId.MAP:
    case DuckDBTypeId.UNION:
    case DuckDBTypeId.VARIANT:
      return { kind: "json", value: toJson(value) }
  }
  if (type.alias === "JSON") {
    try {
      return { kind: "json", value: JSON.parse(String(value)) }
    } catch {
      return { kind: "text", value: String(value) }
    }
  }
  if (value instanceof DuckDBBlobValue) return { kind: "bytes", value: new Uint8Array(value.bytes) }
  return encodeValue(typeof value === "object" ? String(value) : value)
}

export function toParameter(value: unknown): DuckDBValue {
  return value instanceof Uint8Array ? new DuckDBBlobValue(value) : (value as DuckDBValue)
}

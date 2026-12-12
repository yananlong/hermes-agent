const NATIVE_ROW_PREFIX = 'codex:'

/** The renderer's `codex:` message namespace is separate from the raw native row key. */
export function nativeRowKey(rowId: string): string {
  return rowId.startsWith(NATIVE_ROW_PREFIX) ? rowId.slice(NATIVE_ROW_PREFIX.length) : rowId
}

export function nativeRowMessageId(rowId: string): string {
  return `${NATIVE_ROW_PREFIX}${nativeRowKey(rowId)}`
}

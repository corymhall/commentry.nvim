import type { SqlReader, SqlRow } from "apps";
import type { CaptureInput } from "./api.js";
import {
  appendChange,
  assertCondition,
  generateId,
  queryAll,
  queryFirst,
  requireInteger,
  requireText,
  sha256Hex,
  utf8ByteLength,
  type ThreadRef,
} from "./core.js";

export const MAX_THREAD_CAPTURE_BYTES = 4 * 1024 * 1024;

export type PreparedCapture = Awaited<
  ReturnType<typeof prepareCaptures>
>[number];

export const CAPTURE_SELECT_COLUMNS =
  "c.id,c.thread_id,c.kind,c.label,c.media_type,c.digest,b.encoding,b.data,c.path,c.first_line,c.start_offset,c.end_offset,c.provenance_json,c.seq,c.created_at";

export async function prepareCaptures(captures: readonly CaptureInput[] = []) {
  assertCondition(captures.length <= 16, "expected at most 16 captures");

  return Promise.all(
    captures.map(async (capture) => {
      const label = requireText(capture.label, 512, "capture label");
      const encoding = capture.encoding ?? "text";
      const defaultMediaType =
        capture.kind === "diff" ? "text/x-diff" : "text/plain";
      const mediaType = requireText(
        capture.media_type ?? defaultMediaType,
        128,
        "media_type",
      );

      assertCondition(
        encoding === "text" || encoding === "base64",
        "unknown encoding",
      );
      requireText(capture.data, 262144, "capture data", true);

      if (encoding === "base64") {
        assertCondition(
          capture.data.length % 4 === 0 &&
            /^[A-Za-z0-9+/]*={0,2}$/.test(capture.data),
          "invalid base64 data",
        );
      }

      if (capture.path !== undefined) {
        const relativePath = requireText(capture.path, 2048, "capture path");
        assertCondition(
          !/^[\\/]|[\\:\x00-\x1f]/.test(relativePath) &&
            !relativePath.split("/").includes(".."),
          "invalid relative capture path",
        );
      }

      if (capture.first_line !== undefined) {
        requireInteger(
          capture.first_line,
          1,
          Number.MAX_SAFE_INTEGER,
          "first_line",
        );
      }

      assertCondition(
        (capture.start_offset === undefined) ===
          (capture.end_offset === undefined),
        "capture offset range requires both offsets",
      );

      if (capture.start_offset !== undefined) {
        assertCondition(
          encoding === "text",
          "offset range requires text encoding",
        );
        const codePointLength = Array.from(capture.data).length;
        requireInteger(
          capture.start_offset,
          0,
          codePointLength - 1,
          "start_offset",
        );
        requireInteger(
          capture.end_offset!,
          capture.start_offset + 1,
          codePointLength,
          "end_offset",
        );
      }

      let provenanceJson: string | null = null;
      if (capture.provenance !== undefined) {
        assertCondition(
          typeof capture.provenance === "object" &&
            capture.provenance !== null &&
            !Array.isArray(capture.provenance),
          "invalid provenance",
        );
        provenanceJson = requireText(
          JSON.stringify(capture.provenance),
          4096,
          "provenance",
        );
      }

      return {
        ...capture,
        label,
        media_type: mediaType,
        encoding,
        byte_length: utf8ByteLength(capture.data),
        digest: await sha256Hex(`${encoding}\0${capture.data}`),
        provenance_json: provenanceJson,
      };
    }),
  );
}

export function insertCaptures(
  tx: SqlReader,
  thread: ThreadRef,
  captures: readonly PreparedCapture[],
  timestamp: number,
): string[] {
  if (captures.length === 0) {
    return [];
  }

  const existingBytes =
    queryFirst<{ total_bytes: number }>(
      tx,
      "SELECT COALESCE(SUM(length(CAST(b.data AS BLOB))), 0) AS total_bytes FROM captures c JOIN blobs b ON b.digest=c.digest WHERE c.thread_id=?",
      thread.id,
    )?.total_bytes ?? 0;

  let incomingBytes = 0;
  for (const capture of captures) {
    incomingBytes += capture.byte_length;
  }

  assertCondition(
    existingBytes + incomingBytes <= MAX_THREAD_CAPTURE_BYTES,
    "thread captures exceed 4 MiB limit",
  );

  return captures.map((capture) => {
    tx.exec(
      "INSERT INTO blobs VALUES (?,?,?) ON CONFLICT(digest) DO NOTHING",
      capture.digest,
      capture.encoding,
      capture.data,
    );

    const captureId = generateId();
    const seq = appendChange(
      tx,
      "capture.created",
      captureId,
      thread,
      true,
      timestamp,
    );

    tx.exec(
      "INSERT INTO captures VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      captureId,
      thread.id,
      capture.kind,
      capture.label,
      capture.media_type,
      capture.digest,
      capture.path ?? null,
      capture.first_line ?? null,
      capture.start_offset ?? null,
      capture.end_offset ?? null,
      capture.provenance_json,
      seq,
      timestamp,
    );
    return captureId;
  });
}

export function mapCaptureRow(row: SqlRow): Record<string, unknown> {
  const { provenance_json: provenanceJson, ...captureFields } = row;
  return {
    ...captureFields,
    provenance:
      typeof provenanceJson === "string" ? JSON.parse(provenanceJson) : null,
  };
}

export function readThreadCaptures(
  sql: SqlReader,
  threadId: string,
  snapshotSeq?: number,
): Record<string, unknown>[] {
  const cutoffSeq = snapshotSeq ?? null;
  return queryAll(
    sql,
    `SELECT ${CAPTURE_SELECT_COLUMNS} FROM captures c JOIN blobs b ON b.digest=c.digest WHERE c.thread_id=? AND (? IS NULL OR c.seq<=?) ORDER BY c.seq ASC`,
    threadId,
    cutoffSeq,
    cutoffSeq,
  ).map(mapCaptureRow);
}

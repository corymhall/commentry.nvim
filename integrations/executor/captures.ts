import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import type { CaptureInput } from "./api.ts";
import {
  CommentryError,
  appendChange,
  ensure,
  execSql,
  generateId,
  queryAll,
  queryFirst,
  requireInteger,
  requireText,
  sha256Hex,
  utf8ByteLength,
  type ThreadRef,
} from "./core.ts";

export const MAX_THREAD_CAPTURE_BYTES = 4 * 1024 * 1024;

export type PreparedCapture = {
  readonly kind: "file" | "diff" | "text" | "quote";
  readonly label: string;
  readonly media_type: string;
  readonly encoding: "text" | "base64";
  readonly data: string;
  readonly path?: string;
  readonly first_line?: number;
  readonly start_offset?: number;
  readonly end_offset?: number;
  readonly byte_length: number;
  readonly digest: string;
  readonly provenance_json: string | null;
};

export type CaptureRecord = {
  readonly id: string;
  readonly thread_id: string;
  readonly kind: "file" | "diff" | "text" | "quote";
  readonly label: string;
  readonly media_type: string;
  readonly digest: string;
  readonly encoding: "text" | "base64";
  readonly data: string;
  readonly path: string | null;
  readonly first_line: number | null;
  readonly start_offset: number | null;
  readonly end_offset: number | null;
  readonly provenance: Record<string, unknown> | null;
  readonly seq: number;
  readonly created_at: number;
};

export type RawCaptureRow = Omit<CaptureRecord, "provenance"> & {
  readonly provenance_json: string | null;
};

export const CAPTURE_SELECT_COLUMNS =
  "c.id,c.thread_id,c.kind,c.label,c.media_type,c.digest,b.encoding,b.data,c.path,c.first_line,c.start_offset,c.end_offset,c.provenance_json,c.seq,c.created_at";

export function prepareCaptures(
  captures: readonly CaptureInput[] = [],
): Effect.Effect<PreparedCapture[], CommentryError> {
  return Effect.gen(function* () {
    yield* ensure(captures.length <= 16, "expected at most 16 captures");

    return yield* Effect.forEach(captures, (capture) =>
      Effect.gen(function* () {
        const label = yield* requireText(capture.label, 512, "capture label");
        const encoding = capture.encoding ?? "text";
        const defaultMediaType =
          capture.kind === "diff" ? "text/x-diff" : "text/plain";
        const mediaType = yield* requireText(
          capture.media_type ?? defaultMediaType,
          128,
          "media_type",
        );

        yield* ensure(
          encoding === "text" || encoding === "base64",
          "unknown encoding",
        );
        yield* requireText(capture.data, 262144, "capture data", true);

        if (encoding === "base64") {
          yield* ensure(
            capture.data.length % 4 === 0 &&
              /^[A-Za-z0-9+/]*={0,2}$/.test(capture.data),
            "invalid base64 data",
          );
        }

        if (capture.path !== undefined) {
          const relativePath = yield* requireText(
            capture.path,
            2048,
            "capture path",
          );
          yield* ensure(
            !/^[\\/]|[\\:\x00-\x1f]/.test(relativePath) &&
              !relativePath.split("/").includes(".."),
            "invalid relative capture path",
          );
        }

        if (capture.first_line !== undefined) {
          yield* requireInteger(
            capture.first_line,
            1,
            Number.MAX_SAFE_INTEGER,
            "first_line",
          );
        }

        yield* ensure(
          (capture.start_offset === undefined) ===
            (capture.end_offset === undefined),
          "capture offset range requires both offsets",
        );

        if (capture.start_offset !== undefined) {
          yield* ensure(
            encoding === "text",
            "offset range requires text encoding",
          );
          const codePointLength = Array.from(capture.data).length;
          yield* requireInteger(
            capture.start_offset,
            0,
            codePointLength - 1,
            "start_offset",
          );
          yield* requireInteger(
            capture.end_offset!,
            capture.start_offset + 1,
            codePointLength,
            "end_offset",
          );
        }

        let provenanceJson: string | null = null;
        if (capture.provenance !== undefined) {
          yield* ensure(
            typeof capture.provenance === "object" &&
              capture.provenance !== null &&
              !Array.isArray(capture.provenance),
            "invalid provenance",
          );
          provenanceJson = yield* requireText(
            JSON.stringify(capture.provenance),
            4096,
            "provenance",
          );
        }

        return {
          kind: capture.kind,
          data: capture.data,
          ...(capture.path !== undefined ? { path: capture.path } : {}),
          ...(capture.first_line !== undefined
            ? { first_line: capture.first_line }
            : {}),
          ...(capture.start_offset !== undefined
            ? { start_offset: capture.start_offset }
            : {}),
          ...(capture.end_offset !== undefined
            ? { end_offset: capture.end_offset }
            : {}),
          label,
          media_type: mediaType,
          encoding,
          byte_length: utf8ByteLength(capture.data),
          digest: yield* sha256Hex(`${encoding}\0${capture.data}`),
          provenance_json: provenanceJson,
        };
      }),
    );
  });
}

export function insertCaptures(
  sql: SqlClient.SqlClient,
  thread: ThreadRef,
  captures: readonly PreparedCapture[],
  timestamp: number,
): Effect.Effect<string[], CommentryError> {
  return Effect.gen(function* () {
    if (captures.length === 0) {
      return [];
    }

    const existingBytes =
      (yield* queryFirst<{ total_bytes: number }>(
        sql,
        "SELECT COALESCE(SUM(length(CAST(b.data AS BLOB))), 0) AS total_bytes FROM captures c JOIN blobs b ON b.digest=c.digest WHERE c.thread_id=?",
        thread.id,
      ))?.total_bytes ?? 0;

    let incomingBytes = 0;
    for (const capture of captures) {
      incomingBytes += capture.byte_length;
    }

    yield* ensure(
      existingBytes + incomingBytes <= MAX_THREAD_CAPTURE_BYTES,
      "thread captures exceed 4 MiB limit",
    );

    const captureIds: string[] = [];
    for (const capture of captures) {
      yield* execSql(
        sql,
        "INSERT INTO blobs VALUES (?,?,?) ON CONFLICT(digest) DO NOTHING",
        capture.digest,
        capture.encoding,
        capture.data,
      );

      const captureId = generateId();
      const seq = yield* appendChange(
        sql,
        "capture.created",
        captureId,
        thread,
        true,
        timestamp,
      );

      yield* execSql(
        sql,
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
      captureIds.push(captureId);
    }

    return captureIds;
  });
}

export function mapCaptureRow(row: RawCaptureRow): CaptureRecord {
  const { provenance_json: provenanceJson, ...captureFields } = row;
  return {
    ...captureFields,
    provenance:
      typeof provenanceJson === "string"
        ? (JSON.parse(provenanceJson) as Record<string, unknown>)
        : null,
  };
}

export function readThreadCaptures(
  sql: SqlClient.SqlClient,
  threadId: string,
  snapshotSeq?: number,
): Effect.Effect<CaptureRecord[]> {
  const cutoffSeq = snapshotSeq ?? null;
  return Effect.map(
    queryAll<RawCaptureRow>(
      sql,
      `SELECT ${CAPTURE_SELECT_COLUMNS} FROM captures c JOIN blobs b ON b.digest=c.digest WHERE c.thread_id=? AND (? IS NULL OR c.seq<=?) ORDER BY c.seq ASC`,
      threadId,
      cutoffSeq,
      cutoffSeq,
    ),
    (rows) => rows.map(mapCaptureRow),
  );
}

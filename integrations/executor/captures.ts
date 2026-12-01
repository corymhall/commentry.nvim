import type { SqlReader, SqlRow } from "apps";
import type { CaptureIn } from "./api.js";
import { all, id, int, log, ok, sha256, text } from "./core.js";

export type PreparedCapture = Awaited<
  ReturnType<typeof prepareCaptures>
>[number];
export const captureCols =
  "c.id,c.thread_id,c.kind,c.label,c.media_type,c.digest,b.encoding,b.data,c.path,c.first_line,c.start_offset,c.end_offset,c.provenance_json,c.seq,c.created_at";

export async function prepareCaptures(captures: readonly CaptureIn[] = []) {
  ok(captures.length <= 16, "expected at most 16 captures");
  return Promise.all(
    captures.map(async (c) => {
      const label = text(c.label, 512, "capture label");
      const encoding = c.encoding ?? "text";
      const media_type = text(
        c.media_type ?? (c.kind === "diff" ? "text/x-diff" : "text/plain"),
        128,
        "media_type",
      );
      ok(encoding === "text" || encoding === "base64", "unknown encoding");
      text(c.data, 262144, "capture data", true);
      if (encoding === "base64")
        ok(
          c.data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(c.data),
          "invalid base64 data",
        );
      if (c.path !== undefined)
        ok(
          text(c.path, 2048, "capture path") &&
            !/^[\\/]|[\\:\x00-\x1f]/.test(c.path) &&
            !c.path.split("/").includes(".."),
          "invalid relative capture path",
        );
      if (c.first_line !== undefined)
        int(c.first_line, 1, Number.MAX_SAFE_INTEGER, "first_line");
      ok(
        (c.start_offset === undefined) === (c.end_offset === undefined),
        "capture offset range requires both offsets",
      );
      if (c.start_offset !== undefined) {
        ok(encoding === "text", "offset range requires text encoding");
        const len = Array.from(c.data).length;
        int(c.start_offset, 0, len - 1, "start_offset");
        int(c.end_offset!, c.start_offset + 1, len, "end_offset");
      }
      const provenance_json = c.provenance
        ? text(JSON.stringify(c.provenance), 4096, "provenance")
        : null;
      return {
        ...c,
        label,
        media_type,
        encoding,
        digest: await sha256(`${encoding}\0${c.data}`),
        provenance_json,
      };
    }),
  );
}

export function insertCaptures(
  tx: SqlReader,
  t: { id: string; project_id: string; worktree_id: string | null },
  caps: readonly PreparedCapture[],
  now: number,
) {
  return caps.map((c) => {
    tx.exec(
      "INSERT INTO blobs VALUES (?,?,?) ON CONFLICT(digest) DO NOTHING",
      c.digest,
      c.encoding,
      c.data,
    );
    const cid = id(),
      seq = log(tx, "capture.created", cid, t, true, now);
    tx.exec(
      "INSERT INTO captures VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      cid,
      t.id,
      c.kind,
      c.label,
      c.media_type,
      c.digest,
      c.path ?? null,
      c.first_line ?? null,
      c.start_offset ?? null,
      c.end_offset ?? null,
      c.provenance_json,
      seq,
      now,
    );
    return cid;
  });
}

export const mapCapture = ({ provenance_json, ...rest }: SqlRow) => ({
  ...rest,
  provenance:
    typeof provenance_json === "string" ? JSON.parse(provenance_json) : null,
});
export const readCaptures = (sql: SqlReader, tid: string, snap?: number) =>
  all(
    sql,
    `SELECT ${captureCols} FROM captures c JOIN blobs b ON b.digest=c.digest WHERE c.thread_id=? AND (? IS NULL OR c.seq<=?) ORDER BY c.seq ASC`,
    tid,
    snap ?? null,
    snap ?? null,
  ).map(mapCapture);

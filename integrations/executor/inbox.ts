import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import type { ToolInput } from "./api.ts";
import * as captures from "./captures.ts";
import * as core from "./core.ts";

const PATH_CHANGE_KINDS =
  "'thread.created','thread.edited','thread.discarded','thread.resolved','thread.reopened','thread.moved','message.created','capture.created','delivery.queued','delivery.sent','delivery.working','delivery.completed','delivery.canceled'";

const CONTENT_CHANGE_KINDS =
  "'thread.created','thread.edited','message.created','capture.created','delivery.completed'";

type LatestMessagePreview = {
  readonly author_kind: "human" | "agent";
  readonly author_label: string | null;
  readonly body: string;
};

type LocationRow = captures.RawCaptureRow & {
  readonly thread_title: string;
  readonly thread_status: "draft" | "open" | "resolved";
  readonly thread_unread: number;
  readonly thread_unsent: number;
  readonly thread_created_at: number;
  readonly latest_message_json: string | null;
};

export function inboxSync(sql: SqlClient.SqlClient, input: ToolInput<"sync">) {
  return core.runReadTransaction(
    sql,
    Effect.gen(function* () {
      yield* core.ensure(
        !(input.tag !== undefined && input.tags !== undefined),
        "specify tag or tags, not both",
      );
      const filterTags = yield* core.parseTags(
        input.tag !== undefined ? [input.tag] : input.tags,
      );
      const scope = yield* core.resolveScope(sql, input);
      const currentSeq = yield* core.currentChangeSeq(sql);

      if (input.after !== undefined) {
        const afterSeq = yield* core.requireInteger(
          input.after,
          0,
          Number.MAX_SAFE_INTEGER,
          "after",
        );
        const unchangedGlobal = afterSeq === currentSeq;
        const unchangedInScope =
          afterSeq < currentSeq &&
          (scope.empty ||
            (scope.kind !== "all" &&
              !(yield* core.queryFirst(
                sql,
                `SELECT 1 FROM changes c WHERE c.seq>?${scope.where("c")} LIMIT 1`,
                afterSeq,
                ...scope.args,
              ))));

        if (unchangedGlobal || unchangedInScope) {
          return { unchanged: true, cursor: currentSeq };
        }
      }

      const pageLimit = yield* core.requireInteger(
        input.limit ?? 100,
        1,
        100,
        "limit",
      );
      const resolvedFilter =
        input.include_resolved === false ? " AND t.status<>'resolved'" : "";
      const tagFilter = filterTags
        .map(
          () =>
            " AND EXISTS(SELECT 1 FROM thread_tags tt WHERE tt.thread_id=t.id AND tt.tag=?)",
        )
        .join("");

      const fetchedThreads = scope.empty
        ? []
        : yield* core.queryThreads(
            sql,
            `${scope.where("t")}${resolvedFilter}${tagFilter} AND t.id>? ORDER BY t.id ASC LIMIT ?`,
            ...scope.args,
            ...filterTags,
            input.after_id ?? "",
            pageLimit + 1,
          );

      const threads = fetchedThreads.slice(0, pageLimit);
      const next =
        fetchedThreads.length > pageLimit
          ? threads[threads.length - 1]!.id
          : null;

      const scopeTags = scope.empty
        ? []
        : (yield* core.queryAll<{ tag: string }>(
            sql,
            `SELECT DISTINCT tt.tag FROM thread_tags tt JOIN threads t ON t.id=tt.thread_id WHERE t.status<>'discarded'${scope.where("t")}${resolvedFilter} ORDER BY tt.tag ASC`,
            ...scope.args,
          )).map((row) => row.tag);

      let changedPaths: string[] | undefined;
      if (input.paths_after !== undefined) {
        const pathsAfterSeq = yield* core.requireInteger(
          input.paths_after,
          0,
          Number.MAX_SAFE_INTEGER,
          "paths_after",
        );
        const effectiveAfterSeq =
          pathsAfterSeq > currentSeq ? 0 : pathsAfterSeq;

        changedPaths = scope.empty
          ? []
          : (yield* core.queryAll<{ path: string }>(
              sql,
              `SELECT DISTINCT cap.path FROM changes c JOIN captures cap ON cap.thread_id=c.thread_id WHERE c.seq>?${scope.where("c")} AND c.kind IN (${PATH_CHANGE_KINDS}) AND cap.path IS NOT NULL ORDER BY cap.path ASC`,
              effectiveAfterSeq,
              ...scope.args,
            )).map((row) => row.path);
      }

      let selectedThreadSummary: core.ThreadSummary | undefined;
      if (input.thread_id && !scope.empty) {
        selectedThreadSummary =
          threads.find((thread) => thread.id === input.thread_id) ??
          (yield* core.queryThreads(
            sql,
            ` AND t.id=?${scope.where("t")}`,
            input.thread_id,
            ...scope.args,
          ))[0];
      }

      const prefetchedThread =
        selectedThreadSummary &&
        input.known_content_seq !== selectedThreadSummary.content_seq
          ? {
              summary: selectedThreadSummary,
              messages: yield* core.readThreadMessages(
                sql,
                selectedThreadSummary.id,
                currentSeq,
              ),
              captures: yield* captures.readThreadCaptures(
                sql,
                selectedThreadSummary.id,
                currentSeq,
              ),
            }
          : undefined;

      const scopePayload =
        scope.kind === "project"
          ? {
              project: scope.project,
              ...(input.worktree_key !== undefined
                ? { worktree: scope.worktree }
                : {}),
              worktrees: scope.project
                ? yield* core.queryAll<core.WorktreeRecord>(
                    sql,
                    "SELECT * FROM worktrees WHERE project_id=? ORDER BY name ASC, id ASC LIMIT 100",
                    scope.project.id,
                  )
                : [],
            }
          : scope.kind === "worktree"
            ? { project: scope.project, worktree: scope.worktree }
            : scope.kind === "global"
              ? {}
              : {
                  projects: yield* core.queryAll<core.ProjectRecord>(
                    sql,
                    "SELECT * FROM projects ORDER BY name ASC, id ASC LIMIT 100",
                  ),
                  worktrees: yield* core.queryAll<core.WorktreeRecord>(
                    sql,
                    "SELECT * FROM worktrees ORDER BY project_id ASC, name ASC, id ASC LIMIT 500",
                  ),
                };

      return {
        unchanged: false,
        cursor: currentSeq,
        ...scopePayload,
        tags: scopeTags,
        threads,
        next,
        ...(changedPaths !== undefined ? { changed_paths: changedPaths } : {}),
        ...(prefetchedThread ? { thread: prefetchedThread } : {}),
      };
    }),
  );
}

export function inboxThread(
  sql: SqlClient.SqlClient,
  input: ToolInput<"thread">,
) {
  return core.runReadTransaction(
    sql,
    Effect.gen(function* () {
      const currentSeq = yield* core.currentChangeSeq(sql);
      const snapshotSeq = yield* core.requireInteger(
        input.snapshot ?? currentSeq,
        0,
        currentSeq,
        "snapshot",
      );
      let thread = yield* core.requireThread(sql, input.thread_id);
      const messages = yield* core.readThreadMessages(
        sql,
        thread.id,
        snapshotSeq,
      );
      const threadCaptures = yield* captures.readThreadCaptures(
        sql,
        thread.id,
        snapshotSeq,
      );

      if (snapshotSeq < currentSeq) {
        const snapshotSeqs = yield* core.queryFirst<{
          last_seq: number | null;
          content_seq: number | null;
        }>(
          sql,
          `SELECT MAX(seq) AS last_seq,
           MAX(CASE WHEN kind IN (${CONTENT_CHANGE_KINDS}) THEN seq ELSE NULL END) AS content_seq
         FROM changes
         WHERE thread_id=? AND seq<=?`,
          thread.id,
          snapshotSeq,
        );
        thread = {
          ...thread,
          last_seq: snapshotSeqs?.last_seq ?? 0,
          content_seq: snapshotSeqs?.content_seq ?? 0,
        };
      }

      return {
        thread,
        messages,
        captures: threadCaptures,
        snapshot: snapshotSeq,
      };
    }),
  );
}

export function inboxLocations(
  sql: SqlClient.SqlClient,
  input: ToolInput<"locations">,
) {
  return core.runReadTransaction(
    sql,
    Effect.gen(function* () {
      const scope = yield* core.resolveScope(sql, input);
      const afterSeq = yield* core.requireInteger(
        input.after ?? 0,
        0,
        Number.MAX_SAFE_INTEGER,
        "after",
      );
      const pageLimit = yield* core.requireInteger(
        input.limit ?? 20,
        1,
        50,
        "limit",
      );
      const snapshotSeq = yield* core.currentChangeSeq(sql);

      if (scope.empty) {
        return {
          items: [],
          cursor: afterSeq,
          has_more: false,
          snapshot: snapshotSeq,
        };
      }

      const pathClause = input.path !== undefined ? " AND c.path=?" : "";
      const pathParams = input.path !== undefined ? [input.path] : [];

      const rows = yield* core.queryAll<LocationRow>(
        sql,
        `SELECT ${captures.CAPTURE_SELECT_COLUMNS}, t.title AS thread_title, t.status AS thread_status, t.unread AS thread_unread, t.unsent AS thread_unsent, t.created_at AS thread_created_at,
         (SELECT json_object('author_kind',m.author_kind,'author_label',m.author_label,'body',m.body) FROM messages m WHERE m.thread_id=t.id ORDER BY m.seq DESC LIMIT 1) AS latest_message_json
       FROM captures c JOIN blobs b ON b.digest=c.digest JOIN (${core.THREAD_SELECT_SQL}) t ON t.id=c.thread_id
       WHERE t.status<>'discarded'${scope.where("t")} AND c.path IS NOT NULL AND c.seq>?${pathClause} ORDER BY c.seq ASC LIMIT ?`,
        ...scope.args,
        afterSeq,
        ...pathParams,
        pageLimit + 1,
      );

      const pageRows = rows.slice(0, pageLimit);
      const items = pageRows.map((row) => {
        const {
          thread_title: title,
          thread_status: status,
          thread_unread: unread,
          thread_unsent: unsent,
          thread_created_at: createdAt,
          latest_message_json: latestMessageJson,
          ...captureRow
        } = row;

        return {
          thread_id: captureRow.thread_id,
          title,
          status,
          unread: unread === 1,
          unsent: unsent === 1,
          created_at: createdAt,
          latest_message:
            typeof latestMessageJson === "string"
              ? (JSON.parse(latestMessageJson) as LatestMessagePreview)
              : null,
          capture: captures.mapCaptureRow(captureRow),
        };
      });

      const lastRow = pageRows[pageRows.length - 1];
      return {
        items,
        cursor: lastRow ? lastRow.seq : afterSeq,
        has_more: rows.length > pageLimit,
        snapshot: snapshotSeq,
      };
    }),
  );
}

export function inboxChanges(
  sql: SqlClient.SqlClient,
  input: ToolInput<"changes">,
) {
  return core.runReadTransaction(
    sql,
    Effect.gen(function* () {
      const scope = yield* core.resolveScope(sql, input);
      const afterSeq = yield* core.requireInteger(
        input.after ?? 0,
        0,
        Number.MAX_SAFE_INTEGER,
        "after",
      );
      const pageLimit = yield* core.requireInteger(
        input.limit ?? 50,
        1,
        100,
        "limit",
      );

      if (scope.empty) {
        return { items: [], cursor: afterSeq, has_more: false };
      }

      const threadClause = input.thread_id ? " AND c.thread_id=?" : "";
      const threadParams = input.thread_id ? [input.thread_id] : [];

      const rows = yield* core.queryAll<core.ChangeRecord>(
        sql,
        `SELECT seq,project_id,worktree_id,thread_id,kind,record_id,at FROM changes c WHERE c.seq>?${scope.where("c")}${threadClause} ORDER BY c.seq ASC LIMIT ?`,
        afterSeq,
        ...scope.args,
        ...threadParams,
        pageLimit + 1,
      );

      const items = rows.slice(0, pageLimit);
      const lastItem = items[items.length - 1];
      return {
        items,
        cursor: lastItem ? lastItem.seq : afterSeq,
        has_more: rows.length > pageLimit,
      };
    }),
  );
}

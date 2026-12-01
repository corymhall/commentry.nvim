import {
  after,
  asNull,
  boundedText,
  change,
  head,
  identifier,
  integer,
  limit,
  pageResult,
  requireThat,
  row,
  type Anchor,
  type AnchorInput,
  type Page,
  type Row,
  type Scope,
} from "./v2-core.js";

export type ArtifactInput = {
  artifact_id?: string;
  name?: string;
  media_type: string;
  encoding: string;
  data: string;
  repository_id?: string;
  path?: string;
  revision?: string;
  base_revision?: string;
  side?: string;
  first_line?: number;
  capture?: {
    origin?: string;
    filetype?: string;
    modified?: boolean;
    git?: Record<string, string>;
  };
};

export function artifactVersion(
  ctx: Scope,
  input: ArtifactInput,
  hash: string,
) {
  boundedText(input.media_type, 128, "media type");
  boundedText(input.data, 262144, "artifact content", true);
  requireThat(
    input.encoding === "text" || input.encoding === "base64",
    "unknown artifact encoding",
  );
  if (input.encoding === "base64")
    requireThat(
      input.data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(input.data),
      "invalid base64 content",
    );
  if (input.repository_id) {
    row(ctx, "repositories", input.repository_id);
    requireThat(input.path, "repository provenance requires a relative path");
  }
  if (input.path !== undefined) {
    boundedText(input.path, 2048, "source path");
    requireThat(
      !/^[\\/]|[\\:\x00-\x1f]/.test(input.path) &&
        !input.path.split("/").includes(".."),
      "invalid relative source path",
    );
  }
  if (input.revision !== undefined)
    boundedText(input.revision, 512, "source revision");
  if (input.base_revision !== undefined)
    boundedText(input.base_revision, 512, "base revision");
  if (input.first_line !== undefined)
    integer(input.first_line, 1, Number.MAX_SAFE_INTEGER, "first_line");
  const artifact_id = input.artifact_id ?? identifier();
  if (input.artifact_id) {
    row(ctx, "artifacts", artifact_id);
    requireThat(input.name === undefined, "name belongs to a new artifact");
  } else {
    requireThat(input.name !== undefined, "name required for a new artifact");
    boundedText(input.name, 512, "artifact name");
    ctx.sql.exec(
      "INSERT INTO v2_artifacts VALUES (?,?,?)",
      ctx.workspace,
      artifact_id,
      input.name,
    );
  }
  ctx.sql.exec(
    "INSERT INTO v2_content VALUES (?,?,?,?) ON CONFLICT(workspace_id,digest) DO NOTHING",
    ctx.workspace,
    hash,
    input.encoding,
    input.data,
  );
  const capture = input.capture && JSON.stringify(input.capture);
  if (capture) boundedText(capture, 4096, "capture metadata");
  const id = identifier();
  const cursor = change(ctx, "artifact.version", id);
  ctx.sql.exec(
    "INSERT INTO v2_artifact_versions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ctx.workspace,
    id,
    artifact_id,
    cursor,
    hash,
    input.media_type,
    asNull(input.repository_id),
    asNull(input.path),
    asNull(input.revision),
    asNull(input.base_revision),
    asNull(input.side),
    asNull(input.first_line),
    asNull(capture),
  );
  return { id, artifact_id, cursor };
}

export function artifactGet(ctx: Scope, version: string) {
  const result = ctx.sql
    .exec<Row>(
      `SELECT v.id,v.artifact_id,v.seq AS cursor,a.name,v.media_type,v.repository_id,v.path,v.revision,v.base_revision,v.side,v.first_line,v.capture,b.encoding,b.data
     FROM v2_artifact_versions v
     JOIN v2_artifacts a ON (a.workspace_id,a.id)=(v.workspace_id,v.artifact_id)
     JOIN v2_content b ON (b.workspace_id,b.digest)=(v.workspace_id,v.digest)
     WHERE v.workspace_id=? AND v.id=?`,
      ctx.workspace,
      version,
    )
    .toArray()[0];
  requireThat(result, "unknown artifact version");
  const { capture, data, encoding, ...versionRecord } = result;
  return {
    ...versionRecord,
    data,
    encoding,
    ...(typeof capture === "string" ? { capture: JSON.parse(capture) } : {}),
  };
}

export function artifactVersions(
  ctx: Scope,
  input: Page & { artifact_id: string },
) {
  row(ctx, "artifacts", input.artifact_id);
  const size = limit(input, 50),
    previous = after(input);
  const rows = ctx.sql
    .exec<Row & { cursor: number }>(
      `SELECT id,seq AS cursor,media_type,repository_id,path,revision,base_revision,side,first_line
     FROM v2_artifact_versions WHERE workspace_id=? AND artifact_id=? AND seq>? ORDER BY seq LIMIT ?`,
      ctx.workspace,
      input.artifact_id,
      previous,
      size + 1,
    )
    .toArray();
  return pageResult(rows, size, (version) => version.cursor, previous);
}

export function anchorCreate(ctx: Scope, input: AnchorInput) {
  requireThat(
    Boolean(input.revision_id) !== Boolean(input.version_id),
    "anchor requires exactly one immutable target",
  );
  requireThat(
    (input.start === undefined) === (input.end === undefined),
    "anchor range requires both offsets",
  );
  if (input.start === undefined) {
    if (input.version_id) row(ctx, "artifact_versions", input.version_id);
    if (input.revision_id) row(ctx, "message_revisions", input.revision_id);
  } else {
    const version = input.version_id
      ? artifactGet(ctx, input.version_id)
      : undefined;
    const message = input.revision_id
      ? row<{ body: string }>(ctx, "message_revisions", input.revision_id)
      : undefined;
    const body = message?.body ?? version?.data;
    requireThat(
      typeof body === "string" && (!version || version.encoding === "text"),
      "only text supports an anchor range",
    );
    const length = Array.from(body).length;
    integer(input.start, 0, length - 1, "start");
    integer(input.end!, input.start + 1, length, "end");
  }
  const id = identifier();
  ctx.sql.exec(
    "INSERT INTO v2_anchors VALUES (?,?,?,?,?,?)",
    ctx.workspace,
    id,
    asNull(input.revision_id),
    asNull(input.version_id),
    asNull(input.start),
    asNull(input.end),
  );
  return { id, cursor: change(ctx, "anchor.created", id) };
}

export function anchorGet(ctx: Scope, id: string) {
  const { revision_id, version_id, start, end } = row<Anchor>(
    ctx,
    "anchors",
    id,
  );
  return { id, revision_id, version_id, start, end };
}

export function attachThread(
  ctx: Scope,
  input: { thread_id: string; anchor_id: string },
) {
  row(ctx, "threads", input.thread_id);
  row(ctx, "anchors", input.anchor_id);
  const found = ctx.sql
    .exec(
      "SELECT 1 FROM v2_thread_anchors WHERE (workspace_id,thread_id,anchor_id)=(?,?,?)",
      ctx.workspace,
      input.thread_id,
      input.anchor_id,
    )
    .toArray().length;
  if (found) return { cursor: head(ctx) };
  const seq = change(
    ctx,
    "thread.attached",
    input.anchor_id,
    input.thread_id,
    true,
  );
  ctx.sql.exec(
    "INSERT INTO v2_thread_anchors VALUES (?,?,?,?)",
    ctx.workspace,
    input.thread_id,
    input.anchor_id,
    seq,
  );
  return { cursor: seq };
}

export function threadAnchors(ctx: Scope, input: Page & { thread_id: string }) {
  row(ctx, "threads", input.thread_id);
  const size = limit(input, 100),
    previous = after(input);
  return pageResult(
    ctx.sql
      .exec<{ anchor_id: string; seq: number }>(
        `SELECT anchor_id,seq FROM v2_thread_anchors WHERE workspace_id=? AND thread_id=? AND seq>? ORDER BY seq LIMIT ?`,
        ctx.workspace,
        input.thread_id,
        previous,
        size + 1,
      )
      .toArray(),
    size,
    (x) => x.seq,
    previous,
  );
}

export function comparisonCreate(
  ctx: Scope,
  input: {
    thread_id: string;
    label: string;
    before_id: string;
    after_id: string;
  },
) {
  row(ctx, "threads", input.thread_id);
  boundedText(input.label, 256, "comparison label");
  row(ctx, "anchors", input.before_id);
  row(ctx, "anchors", input.after_id);
  const id = identifier(),
    cursor = change(ctx, "comparison.created", id, input.thread_id, true);
  ctx.sql.exec(
    "INSERT INTO v2_comparisons VALUES (?,?,?,?,?,?,?)",
    ctx.workspace,
    id,
    input.thread_id,
    input.label,
    input.before_id,
    input.after_id,
    cursor,
  );
  return { id, cursor };
}

export function comparisonList(
  ctx: Scope,
  input: Page & { thread_id: string },
) {
  row(ctx, "threads", input.thread_id);
  const size = limit(input, 50),
    previous = after(input);
  const rows = ctx.sql
    .exec<{
      id: string;
      label: string;
      before_id: string;
      after_id: string;
      seq: number;
    }>(
      "SELECT id,label,before_id,after_id,seq FROM v2_comparisons WHERE workspace_id=? AND thread_id=? AND seq>? ORDER BY seq LIMIT ?",
      ctx.workspace,
      input.thread_id,
      previous,
      size + 1,
    )
    .toArray();
  return pageResult(rows, size, (comparison) => comparison.seq, previous);
}

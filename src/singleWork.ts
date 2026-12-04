import type { Env, ContentRecord, ContentFormat, JatsRecord } from "./types";
import { reportError } from "./sentry";

/**
 * Parse and validate a work ID from the URL path.
 * Accepts: W2741809807, w2741809807, 2741809807, https://openalex.org/W2741809807
 */
function parseWorkId(rawId: string): number | null {
  // Remove URL prefix if present
  let id = rawId.replace(/^https?:\/\/openalex\.org\//i, "");

  // Remove 'W' or 'w' prefix if present
  id = id.replace(/^[Ww]/, "");

  const parsed = parseInt(id, 10);
  if (isNaN(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

/**
 * Look up a work in D1 by work_id.
 */
async function lookupWork(env: Env, workId: number): Promise<ContentRecord | null> {
  const result = await env.CONTENT_INDEX.prepare(
    "SELECT work_id, pdf_uuid, grobid_uuid FROM content_index WHERE work_id = ?"
  )
    .bind(workId)
    .first<ContentRecord>();

  return result;
}

/**
 * Look up a work's publisher JATS file (oxjob #2876): PMC's open-access XML, copied from NIH's
 * public bucket into R2 as PMC<digits>.<version>.xml.gz. Only works whose licence allows reuse are indexed.
 */
async function lookupJats(env: Env, workId: number): Promise<JatsRecord | null> {
  return env.JATS_INDEX.prepare("SELECT jats_key, license FROM jats_index WHERE work_id = ?")
    .bind(workId)
    .first<JatsRecord>();
}

const CONTENT_TYPES: Record<ContentFormat, string> = {
  pdf: "application/pdf",
  "grobid-xml": "application/xml; charset=utf-8",
  "jats-xml": "application/xml; charset=utf-8",
};

const FILE_SUFFIX: Record<ContentFormat, string> = {
  pdf: "pdf",
  "grobid-xml": "grobid.xml",
  "jats-xml": "jats.xml",
};

function downloadFilename(workId: number, format: ContentFormat): string {
  return `W${workId}.${FILE_SUFFIX[format]}`;
}

/**
 * Grobid TEI is stored gzipped in R2 ({uuid}.xml.gz). We stream those bytes
 * as-is but describe them as XML delivered with gzip *transfer* encoding, so
 * standard clients (requests, httpx, fetch, browsers, curl --compressed)
 * decompress transparently and a `.grobid-xml` URL yields XML. Any Response
 * carrying these headers MUST be built with `encodeBody: "manual"`, otherwise
 * the Workers runtime gzips the already-gzipped body a second time.
 */
const STORED_ENCODING: Partial<Record<ContentFormat, string>> = {
  "grobid-xml": "gzip",
  "jats-xml": "gzip",
};

function bodyInit(format: ContentFormat, status: number, headers: Headers): ResponseInit {
  return STORED_ENCODING[format]
    ? { status, headers, encodeBody: "manual" }
    : { status, headers };
}

/**
 * Headers common to 200/206/HEAD responses for a stored object.
 * writeHttpMetadata reproduces what the S3-compatible endpoint served
 * (Content-Type, Content-Encoding, etc. from object metadata), so proxied
 * responses stay byte- and header-compatible with the old presigned downloads.
 */
function objectHeaders(
  obj: R2Object,
  workId: number,
  format: ContentFormat
): Headers {
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  // Objects were uploaded with content-type binary/octet-stream; serve the
  // real type now that the response is ours (the old presigned URLs couldn't).
  headers.set("Content-Type", CONTENT_TYPES[format]);
  const encoding = STORED_ENCODING[format];
  if (encoding) {
    headers.set("Content-Encoding", encoding);
  } else {
    headers.delete("Content-Encoding");
  }
  headers.set("ETag", obj.httpEtag);
  // Byte ranges are only offered on formats served as stored. For gzip-encoded
  // formats the edge may decode the body for clients that don't accept gzip,
  // and a range of the encoded bytes then decodes to nothing.
  if (!encoding) {
    headers.set("Accept-Ranges", "bytes");
  }
  headers.set(
    "Content-Disposition",
    `attachment; filename="${downloadFilename(workId, format)}"`
  );
  headers.set("X-Credits-Cost", "100");
  // The bucket key, so a PDF sync client can look a work's file up with a free HEAD and read it from R2 (oxjob #2022).
  headers.set("X-OpenAlex-File", obj.key);
  return headers;
}

/** The content index says the file exists but the bucket disagrees. */
function missingObjectResponse(workId: number, format: ContentFormat): Response {
  // ~160 a day (oxjob #1685): a real data fault (D1 never clears removed content), so it goes to Sentry too.
  reportError(new Error(`content index points at a ${format} missing from storage`), {
    site: "missing_object", extra: { work_id: `W${workId}`, format },
  });
  return Response.json(
    {
      error: `The ${format} for this work is in the content index but missing from storage`,
      work_id: `W${workId}`,
    },
    { status: 500, headers: { "X-Credits-Cost": "0" } }
  );
}

/**
 * Handle a single work content request.
 *
 * GET /works/{work_id}.pdf → stream the PDF from R2
 * GET /works/{work_id}.grobid-xml → stream the Grobid TEI XML from R2
 *   (stored gzipped; served as application/xml + Content-Encoding: gzip)
 * GET /works/{work_id}.jats-xml → stream the publisher's JATS XML from R2 (oxjob #2876; stored gzipped like
 *   the TEI; its own index, so a work with JATS but no PDF still has it; the licence in X-OpenAlex-License)
 *
 * Files are served directly from the R2 bindings rather than via a 302 to a
 * presigned *.r2.cloudflarestorage.com URL. The cross-host redirect broke
 * robots.txt-respecting clients: they check robots.txt on the redirect-target
 * host, and Cloudflare's shared storage hostname answers that with a 400,
 * which strict fetchers treat as "robots unreachable → do not fetch" (and we
 * cannot serve a robots.txt on a hostname we don't control). Keeping the bytes
 * on content.openalex.org means the only robots.txt that matters is ours.
 */
export async function handleSingleWork(
  request: Request,
  env: Env,
  workIdRaw: string,
  format: ContentFormat
): Promise<Response> {
  // Parse work ID
  const workId = parseWorkId(workIdRaw);
  if (!workId) {
    return Response.json(
      { error: "Invalid work_id", input: workIdRaw },
      { status: 400, headers: { "X-Credits-Cost": "0" } }
    );
  }

  let bucket: R2Bucket;
  let key: string;
  let license: string | null = null;
  if (format === "jats-xml") {
    const jats = await lookupJats(env, workId);
    if (!jats) {
      return Response.json(
        { error: `No ${format} available for this work`, work_id: `W${workId}` },
        { status: 404, headers: { "X-Credits-Cost": "0" } }
      );
    }
    bucket = env.JATS_XML;
    key = jats.jats_key;
    license = jats.license;
  } else {
    // Look up in D1
    const record = await lookupWork(env, workId);
    if (!record) {
      return Response.json(
        { error: "Work not found in content index", work_id: `W${workId}` },
        { status: 404, headers: { "X-Credits-Cost": "0" } }
      );
    }

    // Check if requested format is available
    const uuid = format === "pdf" ? record.pdf_uuid : record.grobid_uuid;
    if (!uuid) {
      return Response.json(
        {
          error: `No ${format} available for this work`,
          work_id: `W${workId}`,
        },
        { status: 404, headers: { "X-Credits-Cost": "0" } }
      );
    }

    bucket = format === "pdf" ? env.PDFS : env.GROBID_XML;
    key = format === "pdf" ? `${uuid}.pdf` : `${uuid}.xml.gz`;
  }

  if (request.method === "HEAD") {
    const head = await bucket.head(key);
    if (!head) {
      return missingObjectResponse(workId, format);
    }
    const headers = objectHeaders(head, workId, format);
    if (license) headers.set("X-OpenAlex-License", license);
    headers.set("Content-Length", head.size.toString());
    return new Response(null, { status: 200, headers });
  }

  const rangeRequested = request.headers.has("range") && !STORED_ENCODING[format];
  let obj: R2ObjectBody | null;
  try {
    // Passing the request Headers lets R2 parse the Range header itself
    // (single ranges only; multipart or unsatisfiable ranges throw).
    obj = await bucket.get(key, rangeRequested ? { range: request.headers } : {});
  } catch (e) {
    const head = await bucket.head(key);
    return new Response(null, {
      status: 416,
      headers: {
        "Content-Range": `bytes */${head?.size ?? 0}`,
        "X-Credits-Cost": "0",
      },
    });
  }

  if (!obj) {
    return missingObjectResponse(workId, format);
  }

  const headers = objectHeaders(obj, workId, format);
  if (license) headers.set("X-OpenAlex-License", license);

  if (rangeRequested && obj.range) {
    const offset =
      "suffix" in obj.range ? obj.size - obj.range.suffix : obj.range.offset ?? 0;
    const length =
      "suffix" in obj.range
        ? obj.range.suffix
        : obj.range.length ?? obj.size - offset;
    if (offset < 0 || offset >= obj.size || length <= 0) {
      return new Response(null, {
        status: 416,
        headers: {
          "Content-Range": `bytes */${obj.size}`,
          "X-Credits-Cost": "0",
        },
      });
    }
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set("Content-Length", length.toString());
    return new Response(obj.body, bodyInit(format, 206, headers));
  }

  headers.set("Content-Length", obj.size.toString());
  // Stream the body through; never buffer it.
  return new Response(obj.body, bodyInit(format, 200, headers));
}

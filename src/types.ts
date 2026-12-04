import type { SentryEnv } from "./sentry";

export interface Env extends SentryEnv {
  // R2 buckets
  PDFS: R2Bucket;
  GROBID_XML: R2Bucket;
  JATS_XML: R2Bucket;

  // D1 databases
  CONTENT_INDEX: D1Database;
  // work_id -> publisher JATS file (oxjob #2876); its own database, so its sync never loads CONTENT_INDEX
  JATS_INDEX: D1Database;

  // R2 presigning credentials (set in Cloudflare dashboard)
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  CF_ACCOUNT_ID: string;

  // AWS S3 credentials for snapshot files
  AWS_ACCESS_KEY_ID: string;
  AWS_SECRET_ACCESS_KEY: string;
  AWS_REGION: string;
}

export interface ContentRecord {
  work_id: number;
  pdf_uuid: string | null;
  grobid_uuid: string | null;
}

export interface JatsRecord {
  jats_key: string;
  license: string | null;
}

export type ContentFormat = "pdf" | "grobid-xml" | "jats-xml";

export interface SignedUrlInfo {
  url: string;
  expires_at: string;
}


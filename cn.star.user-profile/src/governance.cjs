"use strict";

const crypto = require("node:crypto");
const { readText, atomicWrite } = require("./durable-file.cjs");

const MAX_RECORDS = 4000;
const MAX_PROFILE_BYTES = 1024 * 1024;
const MAX_META_BYTES = 2 * 1024 * 1024;
const hash = text => crypto.createHash("sha256").update(text, "utf8").digest("hex");
const revisionOf = text => hash(text === null ? "missing" : "present\0" + text);
const metaFile = file => file + ".meta.json";
const idValid = value => typeof value === "string" && /^(?:legacy-[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.test(value);
const iso = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
function legacyRecords(revision, entries) {
  return entries.map((_, i) => ({ id: "legacy-" + hash(revision + ":" + i).slice(0, 32), source: "legacy-unverified", createdAt: null, updatedAt: null, supersedes: null }));
}
function validRecords(records, count) {
  if (!Array.isArray(records) || records.length !== count || records.length > MAX_RECORDS) return false;
  const ids = new Set();
  for (const record of records) {
    if (!record || !idValid(record.id) || ids.has(record.id) || !(record.supersedes === null || idValid(record.supersedes))) return false;
    ids.add(record.id);
    if (record.source === "legacy-unverified") {
      if (record.createdAt !== null || record.updatedAt !== null || record.supersedes !== null) return false;
    } else if (record.source === "managed-write") {
      if (!iso(record.createdAt) || !iso(record.updatedAt) || record.createdAt > record.updatedAt) return false;
    } else return false;
  }
  return true;
}
function recordFor(previous = null, now = new Date()) {
  const at = now.toISOString();
  return { id: crypto.randomUUID(), source: "managed-write", createdAt: at, updatedAt: at, supersedes: previous?.id || null };
}
function safeRecord(record) {
  return { id: record.id, source: record.source, createdAt: record.createdAt, updatedAt: record.updatedAt, supersedes: record.supersedes };
}

/** The markdown file is authoritative. A sidecar is trusted only for its exact
 * content revision and entry order. Manual edits never inherit old provenance.
 * Metadata records when this store wrote a fact, not when it became true.
 */
function load(file, parse) {
  const raw = readText(file, MAX_PROFILE_BYTES);
  const revision = revisionOf(raw);
  const entries = parse(raw);
  if (entries.length > MAX_RECORDS) throw new Error("Too many profile entries for governed inspection");
  let metadataStatus = "missing";
  let records = legacyRecords(revision, entries);
  try {
    const data = readText(metaFile(file), MAX_META_BYTES);
    if (data !== null) {
      const doc = JSON.parse(data);
      if (doc?.version !== 1 || doc.revision !== revision || !validRecords(doc.records, entries.length)) metadataStatus = "stale";
      else {
        records = doc.records.map(safeRecord);
        metadataStatus = "verified";
      }
    }
  } catch { metadataStatus = "stale"; }
  return { file, revision, entries, records, metadataStatus };
}

/** Called under the store's cooperative transaction lock. Compare again before
 * publishing, then bind metadata to the committed body. The two files are not
 * a single atomic transaction; if metadata fails, report it without claiming
 * the already-published markdown was rolled back.
 */
function commit(file, expected, body, records) {
  if (revisionOf(readText(file, MAX_PROFILE_BYTES)) !== expected) return { conflict: true };
  if (!validRecords(records, records.length)) throw new Error("Invalid governed metadata");
  const metadata = JSON.stringify({ version: 1, revision: revisionOf(body), records: records.map(safeRecord) }, null, 2) + "\n";
  if (Buffer.byteLength(metadata, "utf8") > MAX_META_BYTES) throw new Error("Profile metadata size limit exceeded");
  if (Buffer.byteLength(body, "utf8") > MAX_PROFILE_BYTES) throw new Error("Profile byte limit exceeded");
  atomicWrite(file, body);
  try { atomicWrite(metaFile(file), metadata); }
  catch {
    return { metadataWarning: "Markdown was saved; metadata could not be committed. Inspect again before relying on provenance." };
  }
  return {};
}

module.exports = { MAX_RECORDS, load, commit, recordFor, metaFile };

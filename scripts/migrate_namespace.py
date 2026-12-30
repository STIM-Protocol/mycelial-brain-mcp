#!/usr/bin/env python3
"""
Dry-run-by-default namespace migration utility for Mycelial Brain GCS objects.

Example (dry-run, zero network writes):
  python3 scripts/migrate_namespace.py --from bodhi/ --to archive/bodhi/ --source-json /path/to/backup.json --manifest /tmp/manifest.json

Example (live GCS dry-run, read-only list/hash plan, zero writes):
  python3 scripts/migrate_namespace.py --from bodhi/ --to archive/bodhi/ --bucket mycelial-brain-storage --manifest /tmp/manifest.json

Example (live copy + SHA-256 read-back verification, zero deletes):
  python3 scripts/migrate_namespace.py --from bodhi/ --to archive/bodhi/ --bucket mycelial-brain-storage --execute --manifest /tmp/manifest.json

Example (live copy + full SHA-256 verification + generation-guarded source delete):
  python3 scripts/migrate_namespace.py --from bodhi/ --to archive/bodhi/ --bucket mycelial-brain-storage --execute --verify-and-delete --manifest /tmp/manifest.json
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import sys
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def normalize_prefix(prefix: str) -> str:
    cleaned = (prefix or "").strip()
    if not cleaned:
        raise ValueError("Namespace prefix must be non-empty.")
    if not cleaned.endswith("/"):
        cleaned += "/"
    return cleaned


def validate_prefixes(source_prefix: str, target_prefix: str) -> Tuple[str, str]:
    src = normalize_prefix(source_prefix)
    dst = normalize_prefix(target_prefix)
    if src == dst:
        raise ValueError(f"Source and target prefixes must differ: {src}")
    for label, p in (("source", src), ("target", dst)):
        if p.startswith("_") or p.startswith("vault/") or p.startswith("doc-"):
            raise ValueError(f"Refusing reserved {label} prefix: {p}")
    return src, dst


@dataclass
class SourceRecord:
    source_key: str
    source_path: str
    raw_bytes: bytes
    doc: Dict[str, Any]
    generation: Optional[int] = None


def parse_source_json_file(file_path: str, source_prefix: str) -> List[SourceRecord]:
    with open(file_path, "r", encoding="utf-8") as fh:
        payload = json.load(fh)

    raw_items: List[Dict[str, Any]] = []
    if isinstance(payload, list):
        raw_items = [item for item in payload if isinstance(item, dict)]
    elif isinstance(payload, dict):
        if isinstance(payload.get("docs"), list):
            raw_items = [item for item in payload["docs"] if isinstance(item, dict)]
        elif isinstance(payload.get("documents"), list):
            raw_items = [item for item in payload["documents"] if isinstance(item, dict)]
        else:
            for k, v in payload.items():
                if isinstance(v, dict):
                    item = dict(v)
                    item.setdefault("path", k)
                    raw_items.append(item)

    records: List[SourceRecord] = []
    for item in raw_items:
        doc_path = str(item.get("path") or "").strip()
        if not doc_path.startswith(source_prefix):
            continue
        source_key = doc_path if doc_path.endswith(".json") else f"{doc_path}.json"
        logical_path = doc_path[:-5] if doc_path.endswith(".json") else doc_path
        raw_bytes = json.dumps(item, ensure_ascii=False, sort_keys=True).encode("utf-8")
        records.append(
            SourceRecord(
                source_key=source_key,
                source_path=logical_path,
                raw_bytes=raw_bytes,
                doc=item,
                generation=None,
            )
        )
    records.sort(key=lambda r: r.source_key)
    return records


def build_target_document(
    record: SourceRecord,
    source_prefix: str,
    target_prefix: str,
    mark_archived: bool,
) -> Tuple[str, str, Dict[str, Any], bytes]:
    slug = record.source_path[len(source_prefix) :]
    target_path = f"{target_prefix}{slug}"
    target_key = f"{target_path}.json"

    migrated = dict(record.doc)
    migrated["path"] = target_path
    migrated["migrated_from"] = record.source_path
    if mark_archived and not migrated.get("status"):
        migrated["status"] = "archived"

    target_bytes = json.dumps(migrated, ensure_ascii=False, sort_keys=True).encode("utf-8")
    return target_key, target_path, migrated, target_bytes


class BaseStorageAdapter:
    def list_source_records(self, source_prefix: str) -> List[SourceRecord]:
        raise NotImplementedError

    def write_target_object(
        self,
        target_key: str,
        payload_bytes: bytes,
        overwrite_target: bool = False,
    ) -> Optional[int]:
        raise NotImplementedError

    def read_object_bytes(self, object_key: str) -> bytes:
        raise NotImplementedError

    def delete_source_object(self, source_key: str, expected_generation: Optional[int]) -> None:
        raise NotImplementedError


class OfflineJsonAdapter(BaseStorageAdapter):
    """Offline read-only adapter backed by a local JSON backup/fixture. Makes zero network calls."""

    def __init__(self, json_path: str):
        self.json_path = json_path

    def list_source_records(self, source_prefix: str) -> List[SourceRecord]:
        return parse_source_json_file(self.json_path, source_prefix)

    def write_target_object(
        self,
        target_key: str,
        payload_bytes: bytes,
        overwrite_target: bool = False,
    ) -> Optional[int]:
        raise RuntimeError("OfflineJsonAdapter is strictly read-only; cannot write objects.")

    def read_object_bytes(self, object_key: str) -> bytes:
        raise RuntimeError("OfflineJsonAdapter is strictly read-only; cannot read back remote objects.")

    def delete_source_object(self, source_key: str, expected_generation: Optional[int]) -> None:
        raise RuntimeError("OfflineJsonAdapter is strictly read-only; cannot delete objects.")


class GcsStorageAdapter(BaseStorageAdapter):
    """GCS adapter with defense-in-depth dry-run write/delete lock."""

    def __init__(self, bucket_name: str, dry_run: bool = True):
        self.bucket_name = bucket_name
        self.dry_run = dry_run
        from google.cloud import storage  # Lazy import so offline dry-run needs no GCP SDK

        self._client = storage.Client()
        self._bucket = self._client.bucket(bucket_name)

    def list_source_records(self, source_prefix: str) -> List[SourceRecord]:
        records: List[SourceRecord] = []
        for blob in self._client.list_blobs(self.bucket_name, prefix=source_prefix):
            if not blob.name.endswith(".json") or blob.name.startswith("_"):
                continue
            raw_bytes = blob.download_as_bytes()
            doc = json.loads(raw_bytes.decode("utf-8"))
            logical_path = str(doc.get("path") or blob.name[:-5]).strip()
            if not logical_path.startswith(source_prefix):
                continue
            records.append(
                SourceRecord(
                    source_key=blob.name,
                    source_path=logical_path,
                    raw_bytes=raw_bytes,
                    doc=doc,
                    generation=blob.generation,
                )
            )
        records.sort(key=lambda r: r.source_key)
        return records

    def write_target_object(
        self,
        target_key: str,
        payload_bytes: bytes,
        overwrite_target: bool = False,
    ) -> Optional[int]:
        if self.dry_run:
            raise RuntimeError("Safety guard: refused GCS write in dry-run mode.")
        blob = self._bucket.blob(target_key)
        kwargs: Dict[str, Any] = {"content_type": "application/json"}
        if not overwrite_target:
            kwargs["if_generation_match"] = 0
        blob.upload_from_string(payload_bytes, **kwargs)
        blob.reload()
        return blob.generation

    def read_object_bytes(self, object_key: str) -> bytes:
        blob = self._bucket.blob(object_key)
        return blob.download_as_bytes()

    def delete_source_object(self, source_key: str, expected_generation: Optional[int]) -> None:
        if self.dry_run:
            raise RuntimeError("Safety guard: refused GCS delete in dry-run mode.")
        blob = self._bucket.blob(source_key)
        if expected_generation is not None:
            blob.delete(if_generation_match=expected_generation)
        else:
            blob.delete()


def run_migration(
    adapter: BaseStorageAdapter,
    source_prefix: str,
    target_prefix: str,
    *,
    dry_run: bool = True,
    verify_and_delete: bool = False,
    overwrite_target: bool = False,
    mark_archived: Optional[bool] = None,
    bucket_name: str = "mycelial-brain-storage",
) -> Dict[str, Any]:
    src, dst = validate_prefixes(source_prefix, target_prefix)

    if verify_and_delete and dry_run:
        raise ValueError("--verify-and-delete requires --execute and cannot run in dry-run mode.")

    if mark_archived is None:
        mark_archived = dst.startswith("archive/")

    started_at = dt.datetime.now(dt.timezone.utc).isoformat()
    records = adapter.list_source_records(src)

    entries: List[Dict[str, Any]] = []
    copied_count = 0
    verified_count = 0
    failed_count = 0
    deleted_count = 0
    network_writes = 0
    network_deletes = 0

    for record in records:
        target_key, target_path, target_doc, target_bytes = build_target_document(
            record, src, dst, mark_archived
        )
        source_sha256 = sha256_bytes(record.raw_bytes)
        content_bytes = str(record.doc.get("content") or "").encode("utf-8")
        content_sha256 = sha256_bytes(content_bytes)
        expected_target_sha256 = sha256_bytes(target_bytes)

        entry: Dict[str, Any] = {
            "source_key": record.source_key,
            "target_key": target_key,
            "source_path": record.source_path,
            "target_path": target_path,
            "source_generation": record.generation,
            "source_sha256": source_sha256,
            "content_sha256": content_sha256,
            "expected_target_sha256": expected_target_sha256,
            "readback_sha256": None,
            "readback_content_sha256": None,
            "verified": False,
            "deleted": False,
            "status": "planned_dry_run" if dry_run else "pending",
            "error": None,
        }

        if not dry_run:
            try:
                target_gen = adapter.write_target_object(
                    target_key,
                    target_bytes,
                    overwrite_target=overwrite_target,
                )
                network_writes += 1
                copied_count += 1
                entry["target_generation"] = target_gen

                # Mandatory SHA-256 read-back verification
                readback_bytes = adapter.read_object_bytes(target_key)
                readback_sha = sha256_bytes(readback_bytes)
                readback_doc = json.loads(readback_bytes.decode("utf-8"))
                readback_content_sha = sha256_bytes(
                    str(readback_doc.get("content") or "").encode("utf-8")
                )

                entry["readback_sha256"] = readback_sha
                entry["readback_content_sha256"] = readback_content_sha

                if (
                    readback_sha == expected_target_sha256
                    and readback_content_sha == content_sha256
                ):
                    entry["verified"] = True
                    entry["status"] = "copied_and_verified"
                    verified_count += 1
                else:
                    entry["verified"] = False
                    entry["status"] = "hash_mismatch"
                    entry["error"] = (
                        f"SHA-256 mismatch: expected={expected_target_sha256}, "
                        f"got={readback_sha}"
                    )
                    failed_count += 1
            except Exception as exc:
                entry["status"] = "failed"
                entry["error"] = str(exc)
                failed_count += 1

        entries.append(entry)

    # Phase 2: Delete source objects ONLY when explicitly requested AND 100% verified with 0 failures
    delete_gate_passed = (
        not dry_run
        and verify_and_delete
        and failed_count == 0
        and len(entries) > 0
        and verified_count == len(entries)
    )

    if delete_gate_passed:
        for entry in entries:
            try:
                adapter.delete_source_object(entry["source_key"], entry["source_generation"])
                network_deletes += 1
                deleted_count += 1
                entry["deleted"] = True
                entry["status"] = "migrated_and_deleted"
            except Exception as exc:
                entry["status"] = "delete_failed"
                entry["error"] = str(exc)
                failed_count += 1

    finished_at = dt.datetime.now(dt.timezone.utc).isoformat()
    manifest: Dict[str, Any] = {
        "schema_version": "1.0",
        "mode": "dry_run" if dry_run else "execute",
        "bucket": bucket_name,
        "source_prefix": src,
        "target_prefix": dst,
        "verify_and_delete_requested": verify_and_delete,
        "delete_gate_passed": delete_gate_passed,
        "started_at": started_at,
        "finished_at": finished_at,
        "summary": {
            "total_matched": len(entries),
            "copied": copied_count,
            "verified": verified_count,
            "failed": failed_count,
            "deleted": deleted_count,
            "network_writes": network_writes,
            "network_deletes": network_deletes,
        },
        "entries": entries,
    }
    return manifest


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Dry-run-by-default Mycelial Brain namespace migration tool."
    )
    parser.add_argument(
        "--from",
        dest="source_prefix",
        required=True,
        help="Source namespace prefix (e.g. bodhi/)",
    )
    parser.add_argument(
        "--to",
        dest="target_prefix",
        required=True,
        help="Target namespace prefix (e.g. archive/bodhi/)",
    )
    parser.add_argument(
        "--bucket",
        default=os.environ.get("GCS_BUCKET_NAME", "mycelial-brain-storage"),
        help="GCS bucket name (default: mycelial-brain-storage)",
    )
    parser.add_argument(
        "--source-json",
        default=None,
        help="Optional local JSON backup or fixture file for offline dry-run planning (zero network calls).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        default=False,
        help="Explicitly run in dry-run mode (default when --execute is omitted).",
    )
    parser.add_argument(
        "--execute",
        action="store_true",
        default=False,
        help="Execute live copy and SHA-256 read-back verification against GCS.",
    )
    parser.add_argument(
        "--verify-and-delete",
        action="store_true",
        default=False,
        help="Delete verified source objects only after --execute passes 100%% SHA-256 read-back match.",
    )
    parser.add_argument(
        "--overwrite-target",
        action="store_true",
        default=False,
        help="Allow overwriting existing target objects during --execute (default forbids clobber via if_generation_match=0).",
    )
    parser.add_argument(
        "--no-mark-archived",
        action="store_true",
        default=False,
        help="Do not set status='archived' on migrated docs under archive/.",
    )
    parser.add_argument(
        "--manifest",
        default=None,
        help="Path to write full JSON migration manifest (use '-' to print full manifest to stdout).",
    )
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    if args.dry_run and args.execute:
        parser.error("Cannot specify both --dry-run and --execute.")

    dry_run = not args.execute

    if args.verify_and_delete and dry_run:
        parser.error("--verify-and-delete requires --execute; refusing deletion in dry-run mode.")

    if args.source_json and args.execute:
        parser.error("--source-json is strictly for offline dry-run planning and cannot be combined with --execute.")

    if args.source_json:
        adapter: BaseStorageAdapter = OfflineJsonAdapter(args.source_json)
    else:
        adapter = GcsStorageAdapter(args.bucket, dry_run=dry_run)

    mark_archived = False if args.no_mark_archived else None
    manifest = run_migration(
        adapter,
        args.source_prefix,
        args.target_prefix,
        dry_run=dry_run,
        verify_and_delete=args.verify_and_delete,
        overwrite_target=args.overwrite_target,
        mark_archived=mark_archived,
        bucket_name=args.bucket,
    )

    if args.manifest == "-":
        print(json.dumps(manifest, indent=2))
    elif args.manifest:
        parent = os.path.dirname(os.path.abspath(args.manifest))
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(args.manifest, "w", encoding="utf-8") as fh:
            json.dump(manifest, fh, indent=2)
        print(
            json.dumps(
                {
                    "mode": manifest["mode"],
                    "source_prefix": manifest["source_prefix"],
                    "target_prefix": manifest["target_prefix"],
                    "manifest_path": args.manifest,
                    "summary": manifest["summary"],
                },
                indent=2,
            )
        )
    else:
        print(json.dumps(manifest, indent=2))

    return 0 if manifest["summary"]["failed"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())

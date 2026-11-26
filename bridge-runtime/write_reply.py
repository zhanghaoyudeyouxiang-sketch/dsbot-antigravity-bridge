"""Atomically packages a Markdown reply (and optional deliverable files) into outbox/<msgId>.json for DS Bot."""
import argparse
import datetime
import json
import os
import pathlib
import sys


def parse_file_specs(raw_specs: list[str], files_json_path: pathlib.Path) -> list[dict]:
    items: list[dict] = []
    if files_json_path.exists():
        try:
            loaded = json.loads(files_json_path.read_text(encoding="utf-8-sig"))
            if isinstance(loaded, list):
                for entry in loaded:
                    if isinstance(entry, dict) and isinstance(entry.get("path"), str) and entry["path"].strip():
                        item = {"path": str(pathlib.Path(entry["path"].strip()).resolve())}
                        if isinstance(entry.get("description"), str) and entry["description"].strip():
                            item["description"] = entry["description"].strip()
                        items.append(item)
                    elif isinstance(entry, str) and entry.strip():
                        items.append({"path": str(pathlib.Path(entry.strip()).resolve())})
        except Exception as err:
            print(f"Warning: failed to read {files_json_path}: {err}", file=sys.stderr)

    for spec in raw_specs:
        if not spec or not spec.strip():
            continue
        if "|" in spec:
            raw_path, desc = spec.split("|", 1)
        else:
            raw_path, desc = spec, ""
        raw_path = raw_path.strip()
        if not raw_path:
            continue
        item = {"path": str(pathlib.Path(raw_path).resolve())}
        if desc.strip():
            item["description"] = desc.strip()
        items.append(item)

    deduped: list[dict] = []
    seen: set[str] = set()
    for item in items:
        key = item["path"].lower()
        if key in seen:
            continue
        seen.add(key)
        deduped.append(item)
    return deduped


def main() -> int:
    parser = argparse.ArgumentParser(description="Write DS Bot bridge outbox reply.")
    parser.add_argument("msgId")
    parser.add_argument("dsbotSessionId", nargs="?", default="")
    parser.add_argument("--file", dest="files", action="append", default=[], help="Deliverable file path or 'path|description'")
    args = parser.parse_args()

    msg_id = args.msgId.strip()
    dsbot_session_id = args.dsbotSessionId.strip()

    base = pathlib.Path(os.environ.get("ANTIGRAVITY_BRIDGE_DIR") or pathlib.Path(__file__).resolve().parent)
    outbox = base / "outbox"
    outbox.mkdir(parents=True, exist_ok=True)

    if not dsbot_session_id:
        for folder in ("processing", "inbox", "archive"):
            req_path = base / folder / f"{msg_id}.json"
            if req_path.exists():
                try:
                    req = json.loads(req_path.read_text(encoding="utf-8"))
                    dsbot_session_id = str(req.get("dsbotSessionId") or "")
                except Exception:
                    pass
                break

    reply_md = outbox / f"{msg_id}.reply.md"
    if not reply_md.exists():
        print(f"Missing reply file: {reply_md}", file=sys.stderr)
        return 1

    files_json = outbox / f"{msg_id}.files.json"
    files = parse_file_specs(args.files, files_json)

    reply_text = reply_md.read_text(encoding="utf-8-sig").strip()
    payload = {
        "msgId": msg_id,
        "dsbotSessionId": dsbot_session_id,
        "conversationId": os.environ.get("ANTIGRAVITY_CONVERSATION_ID", ""),
        "status": "ok",
        "reply": reply_text,
        "completedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }
    if files:
        payload["files"] = files

    tmp_path = outbox / f"{msg_id}.tmp"
    final_path = outbox / f"{msg_id}.json"
    tmp_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp_path, final_path)

    for cleanup in (reply_md, files_json):
        try:
            cleanup.unlink()
        except OSError:
            pass

    print(f"OK: wrote {final_path} (conversationId={payload['conversationId'] or 'unknown'}, files={len(files)})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

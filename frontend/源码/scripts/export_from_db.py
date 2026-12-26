#!/usr/bin/env python3
"""从本地 SQLite 数据库调出文件与数据。

用途：答辩演示"存得住、调得出"——把库里某个会话还原成：
1. .bin        —— blobs 表里的 EVZ2 压缩字节，原样导出，可再解码
2. .csv        —— 宽表，可直接拖回上位机「导入」页重新画曲线
3. .clean.json —— 清洗报告（含拆包统计）
4. .raw.txt    —— 原始报文逐行文本

用法：
  python scripts/export_from_db.py --list
  python scripts/export_from_db.py --session STREAM-20261218-134408
  python scripts/export_from_db.py --session STREAM-20261218-134408 --out database/exports
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from wifi_stream_to_db import decode_evz2  # noqa: E402

DEFAULT_DB = ROOT / "database" / "eesix.db"
DEFAULT_OUT = ROOT / "database" / "exports"


def list_sessions(conn: sqlite3.Connection) -> None:
    rows = conn.execute(
        """
        SELECT s.session_code, s.source, s.data_mode, s.channel_count, s.samples,
               s.saved_at, b.stored_bytes, cr.quality_score
        FROM sessions s
        LEFT JOIN blobs b ON b.id = s.id
        LEFT JOIN clean_reports cr ON cr.session_id = s.id
        ORDER BY s.rowid
        """
    ).fetchall()
    print(f"{'会话编号':<26} {'通道':>4} {'采样':>7} {'bin(B)':>8} {'质量':>4}  数据模式")
    for code, source, mode, ch, samples, saved, stored, score in rows:
        print(
            f"{code:<26} {ch:>4} {samples:>7} {stored or 0:>8} "
            f"{score if score is not None else '-':>4}  {mode or source}"
        )


def pick_session(conn: sqlite3.Connection, key: str) -> tuple:
    row = conn.execute(
        """
        SELECT s.id, s.session_code, s.channel_count, s.samples, s.saved_at,
               s.source, s.data_mode
        FROM sessions s
        WHERE s.id=? OR s.session_code=?
        ORDER BY s.rowid DESC LIMIT 1
        """,
        (key, key),
    ).fetchone()
    if not row:
        like = conn.execute(
            "SELECT id, session_code FROM sessions WHERE session_code LIKE ? ORDER BY rowid DESC LIMIT 1",
            (f"%{key}%",),
        ).fetchone()
        row = like
    if not row:
        raise SystemExit(f"找不到会话：{key}，先用 --list 看有哪些")
    return row


def export_wide_csv(conn: sqlite3.Connection, session_id: str, out: Path) -> Path | None:
    """宽表 CSV：时间 + 各通道，可直接拖回应用导入页。"""
    channels = conn.execute(
        "SELECT id, name, unit FROM channels WHERE session_id=? ORDER BY channel_index",
        (session_id,),
    ).fetchall()
    if not channels:
        return None

    series = []
    for ch_id, _name, _unit in channels:
        rows = conn.execute(
            "SELECT time_s, value FROM samples WHERE channel_id=? ORDER BY sample_index",
            (ch_id,),
        ).fetchall()
        series.append(rows)
    n = max(len(s) for s in series) if series else 0
    if not n:
        return None

    header = ["time"]
    for ch_id, name, unit in channels:
        header.append(f"{name}({unit})" if unit else name)

    path = out / "waveform.csv"
    with path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(header)
        for i in range(n):
            # 时间取第一个有该点的通道
            t = ""
            for s in series:
                if i < len(s):
                    t = f"{s[i][0]:.6f}"
                    break
            row = [t]
            for s in series:
                row.append(f"{s[i][1]:.6f}" if i < len(s) else "")
            writer.writerow(row)
    return path


def export_session(conn: sqlite3.Connection, row: tuple, out_root: Path) -> Path:
    session_id, code = row[0], row[1]
    out = out_root / code
    out.mkdir(parents=True, exist_ok=True)

    exported: list[str] = []

    blob = conn.execute("SELECT bytes, stored_bytes, format FROM blobs WHERE id=?", (session_id,)).fetchone()
    if blob:
        payload, stored, fmt = blob
        bin_path = out / f"{code}.bin"
        bin_path.write_bytes(payload)
        digest = hashlib.sha256(payload).hexdigest()
        channels, _header = decode_evz2(payload)
        print(f"  bin：{bin_path.name}  {len(payload)} B（库记录 {stored} B，{fmt}）")
        print(f"       SHA256 {digest[:16]}…  解码 {len(channels)} 通道 / "
              f"{sum(len(c['values']) for c in channels)} 点")
        exported.append(str(bin_path))

    csv_path = export_wide_csv(conn, session_id, out)
    if csv_path:
        with csv_path.open(encoding="utf-8-sig") as f:
            rows = sum(1 for _ in csv.reader(f)) - 1
        print(f"  CSV：{csv_path.name}  {rows} 行 × {len(csv_path.read_text(encoding='utf-8-sig').splitlines()[0].split(','))} 列")
        print("      可直接拖回上位机「导入」页重新画曲线")
        exported.append(str(csv_path))

    clean = conn.execute(
        "SELECT report_json, rules_json FROM clean_reports WHERE session_id=? ORDER BY rowid DESC LIMIT 1",
        (session_id,),
    ).fetchone()
    if clean:
        clean_path = out / "clean.json"
        data = {
            "report": json.loads(clean[0]),
            "rules": json.loads(clean[1]),
        }
        clean_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"  报告：{clean_path.name}")
        exported.append(str(clean_path))

    raw = conn.execute(
        """
        SELECT m.line_no, m.raw_text FROM raw_messages m
        WHERE m.session_id=? ORDER BY m.line_no
        """,
        (session_id,),
    ).fetchall()
    if raw:
        raw_path = out / "raw.txt"
        raw_path.write_text("\n".join(text for _, text in raw), encoding="utf-8")
        print(f"  原文：{raw_path.name}  {len(raw)} 行")
        exported.append(str(raw_path))

    print(f"  共导出 {len(exported)} 个文件到：{out}")
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description="从 eesix.db 调出 bin / CSV / 报告 / 原文")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--list", action="store_true", help="只列出会话")
    parser.add_argument("--session", help="会话编号或 id；不填则调出最新一条")
    parser.add_argument("--all", action="store_true", help="调出全部会话")
    parser.add_argument("--out", type=Path, help="输出目录，默认 database/exports")
    args = parser.parse_args()

    if not args.db.is_file():
        parser.error(f"找不到数据库：{args.db}")

    conn = sqlite3.connect(args.db)
    sessions = conn.execute(
        "SELECT id, session_code, channel_count, samples FROM sessions ORDER BY rowid"
    ).fetchall()
    conn.close()

    if args.list or not (args.session or args.all):
        print(f"数据库：{args.db}")
        print(f"共 {len(sessions)} 个会话：")
        for sid, code, ch, samples in sessions:
            print(f"  {code:<26} id={sid}  通道={ch}  采样={samples}")
        if not (args.session or args.all):
            print("\n调出文件：加 --session <编号> 或 --all")
        return

    out_root = args.out or (args.db.parent / "exports")
    out_root.mkdir(parents=True, exist_ok=True)

    targets = []
    if args.all:
        targets = sessions
    else:
        for s in sessions:
            if args.session in (s[0], s[1]):
                targets = [s]
                break
        if not targets:
            parser.error(f"找不到会话：{args.session}（用 --list 看有哪些）")

    print(f"从 {args.db} 调出 {len(targets)} 个会话：")
    for sid, code, _ch, _samples in targets:
        conn = sqlite3.connect(args.db)
        try:
            export_session(conn, (sid, code), out_root)
        finally:
            conn.close()


if __name__ == "__main__":
    main()

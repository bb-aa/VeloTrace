#!/usr/bin/env python3
"""把上位机接收到的 txt 文本导入本地 SQLite 数据库。

用法示例：
  python scripts/import_txt_to_db.py database/sample_received.txt --use-first-as-time
  python scripts/import_txt_to_db.py received.log --protocol kv
  python scripts/import_txt_to_db.py received.log --protocol json
  python scripts/import_txt_to_db.py received.log --protocol raw

导入策略与 src/serial.js 的 parseLine() 保持一致：
- CSV：支持中文表头、数值行、首列作为时间轴
- 键值对：travel=12.3;pitch=4.7
- JSON 行：{"travel":12.3,"pitch":4.7}
- 原始文本：不建通道，但原文仍逐行存入 raw_messages

无论解析成功与否，原始 txt 都会完整保留在 source_files / raw_messages 表中。
数值部分会写入 sessions / channels / samples / blobs，并登记 uploads。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "database" / "eesix.db"

# 复用建库脚本里的项目常量和 EVZ2 编码器，避免格式漂移
sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_local_db import (  # noqa: E402
    COLORS,
    FIELDS,
    base36,
    encode_evz2,
    stats_of,
)

NUMBER_PATTERN = r"-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?"
NUM_RE = re.compile(rf"^{NUMBER_PATTERN}$")
KV_RE = re.compile(
    rf"([A-Za-z_\u4e00-\u9fa5][\w.\-\u4e00-\u9fa5]*)\s*[=:]\s*({NUMBER_PATTERN})"
)

AUX_SCHEMA = """
CREATE TABLE IF NOT EXISTS source_files (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  protocol TEXT NOT NULL,
  line_count INTEGER NOT NULL,
  parsed_line_count INTEGER NOT NULL,
  note TEXT
);
CREATE TABLE IF NOT EXISTS raw_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source_file_id TEXT NOT NULL REFERENCES source_files(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  parsed_json TEXT,
  UNIQUE(source_file_id, line_no)
);
CREATE INDEX IF NOT EXISTS idx_raw_messages_session ON raw_messages(session_id, line_no);
"""


def decode_bytes(data: bytes) -> tuple[str, str]:
    """优先 UTF-8，兼容 Windows 记事本常见的 GB18030。"""
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return data.decode(enc), enc
        except UnicodeDecodeError:
            continue
    raise RuntimeError("无法识别 txt 编码，请手动转成 UTF-8 后重试")


def detect_protocol(lines: list[str], requested: str) -> str:
    if requested != "auto":
        return requested
    for line in lines:
        text = line.strip()
        if not text:
            continue
        if text.startswith("{"):
            return "json"
        if KV_RE.search(text):
            return "kv"
        return "csv"
    return "raw"


def split_name_unit(raw: str) -> tuple[str, str]:
    """把「前悬挂行程(mm)」拆成名称和单位。"""
    text = raw.strip()
    match = re.match(r"^(.*?)[(（]([^)）]+)[)）]\s*$", text)
    if match:
        return match.group(1).strip(), match.group(2).strip()
    return text, ""


def take_time(named: dict[str, float]) -> float | None:
    """从键值对 / JSON 中取出时间列，兼容中英文键名。"""
    for key in ("time", "t", "时间", "时间戳"):
        if key in named:
            return named.pop(key)
    return None


def parse_line(
    line: str,
    protocol: str,
    delimiter: str,
    use_first_as_time: bool,
    channel_names: list[str],
) -> dict | None:
    """与 src/serial.js parseLine() 对齐的文本行解析。"""
    text = line.strip()
    if not text:
        return None

    if protocol == "raw":
        return None

    if protocol == "json":
        try:
            obj = json.loads(text)
        except json.JSONDecodeError:
            return None
        if not isinstance(obj, dict):
            return None
        named: dict[str, float] = {}
        for key, raw in obj.items():
            try:
                value = float(raw)
            except (TypeError, ValueError):
                continue
            if value == value and abs(value) != float("inf"):
                named[str(key)] = value
        if not named:
            return None
        t = take_time(named)
        return {"named": named, **({"time": t} if t is not None else {})}

    if protocol == "kv":
        named = {
            m.group(1): float(m.group(2))
            for m in KV_RE.finditer(text)
        }
        if not named:
            return None
        t = take_time(named)
        return {"named": named, **({"time": t} if t is not None else {})}

    # CSV
    parts = [part.strip() for part in text.split(delimiter) if part.strip()]
    if not parts:
        return None

    numbers: list[float | None] = []
    for part in parts:
        if NUM_RE.match(part):
            numbers.append(float(part))
        elif part.lower() in ("nan", "inf", "-inf", "infinity", "-infinity"):
            # NaN/Inf 也当作数值占位，交给清洗阶段剔除，便于展示"无效点"统计
            numbers.append(float(part))
        else:
            numbers.append(None)

    if all(n is not None for n in numbers):
        nums = [n for n in numbers if n is not None]
        if use_first_as_time and len(nums) > 1:
            # value_offset=1：数值列从表头第 2 列开始，避免把行程值写进「时间」通道
            return {"time": nums[0], "values": nums[1:], "value_offset": 1}
        return {"values": nums}

    # 表头：仅在还没有通道时采信，和上位机行为一致
    if not channel_names:
        has_label = sum(
            1 for part in parts if re.search(r"[A-Za-z\u4e00-\u9fa5]", part)
        )
        if has_label >= 2:
            return {"header": parts}
    return None


def ensure_channel(
    name: str,
    channels: list[dict],
    by_name: dict[str, dict],
) -> dict:
    name = name.strip() or "CH"
    if name in by_name:
        return by_name[name]
    clean_name, unit = split_name_unit(name)
    if not clean_name:
        clean_name = name
    if clean_name in by_name:
        channel = by_name[clean_name]
        by_name[name] = channel
        return channel
    channel = {
        "name": clean_name,
        "unit": unit,
        "color": COLORS[len(channels) % len(COLORS)],
        "time": [],
        "values": [],
        "rate": 0.0,
    }
    channels.append(channel)
    by_name[name] = channel
    by_name[clean_name] = channel
    return channel


def ensure_aux_tables(conn: sqlite3.Connection) -> None:
    conn.executescript(AUX_SCHEMA)


def main() -> None:
    parser = argparse.ArgumentParser(description="把接收数据 txt 导入 eesix.db")
    parser.add_argument("txt", type=Path, help="接收到的 txt 文本路径")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="目标 SQLite 数据库")
    parser.add_argument(
        "--protocol",
        choices=["auto", "csv", "kv", "json", "raw"],
        default="auto",
        help="文本格式，默认 auto 自动识别",
    )
    parser.add_argument("--delimiter", default=",", help="CSV 分隔符，默认逗号；可传 \\t")
    parser.add_argument(
        "--use-first-as-time",
        action="store_true",
        help="CSV 第一列是时间轴（单位秒）",
    )
    parser.add_argument(
        "--rate",
        type=float,
        default=100.0,
        help="没有时间列时按 1/rate 生成时间轴，默认 100 Hz",
    )
    parser.add_argument("--session", default="", help="会话编号，默认按当前时间生成")
    parser.add_argument("--name", default="", help="会话名称")
    parser.add_argument("--source", default="tcp", help="来源标记，默认 tcp")
    parser.add_argument("--company", default=FIELDS["company"])
    parser.add_argument("--project", default=FIELDS["project"])
    parser.add_argument("--vehicle", default=FIELDS["vehicle"])
    parser.add_argument("--configuration", default=FIELDS["configuration"])
    args = parser.parse_args()

    txt_path: Path = args.txt
    if not txt_path.is_file():
        parser.error(f"找不到 txt 文件：{txt_path}")

    delimiter = args.delimiter.replace("\\t", "\t")
    data = txt_path.read_bytes()
    text, encoding = decode_bytes(data)
    lines = text.splitlines()
    protocol = detect_protocol(lines, args.protocol)

    now = datetime.now()
    now_ms = int(now.timestamp() * 1000)
    saved_at = now.strftime("%Y-%m-%d %H:%M:%S")
    suffix = base36(now_ms).upper()
    session_code = args.session or f"TXT-{now:%Y%m%d-%H%M%S}"
    session_id = f"T{suffix}001"
    source_file_id = f"SF-{suffix}"
    upload_id = f"UP-{suffix}"
    dedupe_key = "|".join(
        [args.company, args.project, args.vehicle, session_code]
    )

    channels: list[dict] = []
    by_name: dict[str, dict] = {}
    channel_names: list[str] = []
    parsed_count = 0
    skipped_count = 0
    raw_records: list[tuple] = []
    generated_t = 0.0
    step = 1.0 / args.rate if args.rate > 0 else 1.0

    for line_no, line in enumerate(lines, start=1):
        parsed = parse_line(
            line, protocol, delimiter, args.use_first_as_time, channel_names
        )
        parsed_json = json.dumps(parsed, ensure_ascii=False) if parsed else None
        raw_records.append((session_id, source_file_id, line_no, line, parsed_json))

        if not parsed:
            if line.strip():
                skipped_count += 1
            continue

        if "header" in parsed:
            header_channels = [
                ensure_channel(raw_name, channels, by_name)
                for raw_name in parsed["header"]
            ]
            # 用 ensure_channel 归一化后的名称建映射，避免「前悬挂行程(mm)」
            # 在表头阶段叫「前悬挂行程」、数值阶段又叫「前悬挂行程mm」造成错位
            channel_names = [ch["name"] for ch in header_channels]
            continue

        t = parsed.get("time")
        t = float(t) if t is not None else generated_t
        generated_t = t + step if parsed.get("time") is None else float(t)

        if "named" in parsed:
            for name, value in parsed["named"].items():
                channel = ensure_channel(name, channels, by_name)
                channel["time"].append(t)
                channel["values"].append(float(value))
        elif "values" in parsed:
            offset = parsed.get("value_offset", 0)
            for i, value in enumerate(parsed["values"]):
                name_index = i + offset
                name = (
                    channel_names[name_index]
                    if name_index < len(channel_names)
                    else f"CH{name_index + 1}"
                )
                channel = ensure_channel(name, channels, by_name)
                channel["time"].append(t)
                channel["values"].append(float(value))
        else:
            skipped_count += 1
            continue

        parsed_count += 1

    valid_channels = [ch for ch in channels if ch["values"]]
    packed = encode_evz2(valid_channels) if valid_channels else None
    samples_total = sum(len(ch["values"]) for ch in valid_channels)

    conn = sqlite3.connect(args.db)
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        existing = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        required = {"sessions", "channels", "samples", "uploads", "app_meta"}
        missing = required - existing
        if missing:
            raise RuntimeError(
                f"数据库缺少表 {sorted(missing)}，请先运行 scripts/build_local_db.py"
            )
        ensure_aux_tables(conn)

        conn.execute(
            """
            INSERT INTO sessions(
                id, name, auto, dedupe_key, saved_at, saved_ms, first_saved_ms,
                company, project, vehicle, configuration, session_code,
                source, data_mode, channel_count, samples, format, compressed,
                raw_bytes, stored_bytes, uploaded
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                session_id,
                args.name or f"txt 导入 · {session_code}",
                0,
                dedupe_key,
                saved_at,
                now_ms,
                now_ms,
                args.company,
                args.project,
                args.vehicle,
                args.configuration,
                session_code,
                args.source,
                f"接收 txt 导入（{protocol} 解析，原始文本保留）",
                len(valid_channels),
                samples_total,
                packed["format"] if packed else None,
                1 if packed and packed["compressed"] else 0,
                packed["raw_bytes"] if packed else 0,
                packed["stored_bytes"] if packed else 0,
                1,
            ),
        )

        channel_ids: list[int] = []
        for idx, ch in enumerate(valid_channels):
            st = stats_of(ch["values"])
            rate = args.rate
            cur = conn.execute(
                """
                INSERT INTO channels(
                    session_id, channel_index, name, unit, color,
                    sample_count, sample_rate_hz, min_value, max_value, mean_value
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    session_id,
                    idx,
                    ch["name"],
                    ch["unit"],
                    ch["color"],
                    st["count"],
                    rate,
                    st["min"],
                    st["max"],
                    st["mean"],
                ),
            )
            channel_ids.append(cur.lastrowid)

        for ch, channel_id in zip(valid_channels, channel_ids):
            conn.executemany(
                """
                INSERT INTO samples(session_id, channel_id, sample_index, time_s, value)
                VALUES (?, ?, ?, ?, ?)
                """,
                [
                    (session_id, channel_id, i, t, v)
                    for i, (t, v) in enumerate(zip(ch["time"], ch["values"]))
                ],
            )

        if packed:
            conn.execute(
                """
                INSERT INTO blobs(id, format, compressed, raw_bytes, stored_bytes, bytes)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    session_id,
                    packed["format"],
                    1 if packed["compressed"] else 0,
                    packed["raw_bytes"],
                    packed["stored_bytes"],
                    sqlite3.Binary(packed["bytes"]),
                ),
            )

        conn.execute(
            """
            INSERT INTO source_files(
                id, session_id, file_name, file_path, file_size, sha256,
                imported_at, protocol, line_count, parsed_line_count, note
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                source_file_id,
                session_id,
                txt_path.name,
                str(txt_path.resolve()),
                len(data),
                hashlib.sha256(data).hexdigest(),
                saved_at,
                protocol,
                len(lines),
                parsed_count,
                f"原文逐行保存在 raw_messages；编码 {encoding}；分隔符 {delimiter!r}",
            ),
        )

        conn.executemany(
            """
            INSERT INTO raw_messages(session_id, source_file_id, line_no, raw_text, parsed_json)
            VALUES (?, ?, ?, ?, ?)
            """,
            raw_records,
        )

        conn.execute(
            """
            INSERT INTO uploads(id, session_id, uploaded_at, target, status, rows, bytes, note)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                upload_id,
                session_id,
                saved_at,
                "本地 SQLite：database/eesix.db",
                "success",
                samples_total,
                packed["stored_bytes"] if packed else len(data),
                f"由 txt 导入：{txt_path.name}；AI 分析任务从此处取数",
            ),
        )

        conn.commit()

        print(f"已导入 txt：{txt_path}")
        print(f"  编码={encoding} / 协议={protocol} / 会话={session_code}（id={session_id}）")
        print(
            f"  文本行={len(lines)} / 解析行={parsed_count} / 跳过行={skipped_count}"
        )
        print(f"  通道={len(valid_channels)} / 采样点={samples_total}")
        for ch in valid_channels:
            st = stats_of(ch["values"])
            print(
                f"    {ch['name']}：{st['count']} 点，"
                f"{st['min']:.3f} ~ {st['max']:.3f} {ch['unit']}"
            )
        if packed:
            ratio = (
                packed["raw_bytes"] / packed["stored_bytes"]
                if packed["stored_bytes"]
                else 1.0
            )
            print(
                f"  EVZ2：{packed['raw_bytes']} B → {packed['stored_bytes']} B"
                f"（{ratio:.2f}x）"
            )
        print(f"  原文表：source_files + raw_messages（{len(raw_records)} 行）")
        print(f"  上传记录：{upload_id}")
    finally:
        conn.close()


if __name__ == "__main__":
    main()


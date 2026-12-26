#!/usr/bin/env python3
"""按 eesix-vue 项目数据模型生成本地 SQLite 数据库。

对应源码：
- src/persistence.js: IndexedDB 数据库 eesix-data，版本 2，sessions / blobs
- src/store.js: 演示会话 SIM-R014、4 个通道及其采样公式
- src/waveform.js: EVZ2 列式压缩格式

生成的 eesix.db 是本地可查看的镜像库，便于答辩时展示建库、建表和写入结果；
应用运行时仍使用浏览器内置的 IndexedDB。
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import sqlite3
import struct
from datetime import datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "database" / "eesix.db"
DEFAULT_SCHEMA = ROOT / "database" / "schema.sql"

SCHEMA_SQL = """-- eesix.db 本地数据库结构
-- 由 scripts/build_local_db.py 自动生成
-- 对应 src/persistence.js 的 sessions / blobs，并补充 channels / samples / uploads / reports

PRAGMA foreign_keys = ON;
PRAGMA user_version = 2;

DROP VIEW IF EXISTS v_upload_handoff;
DROP VIEW IF EXISTS v_channel_stats;
DROP VIEW IF EXISTS v_session_overview;
DROP TABLE IF EXISTS clean_reports;
DROP TABLE IF EXISTS raw_messages;
DROP TABLE IF EXISTS source_files;
DROP TABLE IF EXISTS report_sections;
DROP TABLE IF EXISTS reports;
DROP TABLE IF EXISTS uploads;
DROP TABLE IF EXISTS snapshots;
DROP TABLE IF EXISTS samples;
DROP TABLE IF EXISTS channels;
DROP TABLE IF EXISTS blobs;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS app_meta;

CREATE TABLE app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  note TEXT
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  auto INTEGER NOT NULL DEFAULT 0,
  dedupe_key TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  saved_ms INTEGER NOT NULL,
  first_saved_ms INTEGER NOT NULL,
  company TEXT,
  project TEXT,
  vehicle TEXT,
  configuration TEXT,
  session_code TEXT,
  source TEXT NOT NULL,
  data_mode TEXT,
  channel_count INTEGER NOT NULL DEFAULT 0,
  samples INTEGER NOT NULL DEFAULT 0,
  format TEXT,
  compressed INTEGER NOT NULL DEFAULT 0,
  raw_bytes INTEGER NOT NULL DEFAULT 0,
  stored_bytes INTEGER NOT NULL DEFAULT 0,
  uploaded INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_sessions_dedupe ON sessions(dedupe_key);
CREATE INDEX idx_sessions_saved_ms ON sessions(saved_ms);

CREATE TABLE channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  channel_index INTEGER NOT NULL,
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '',
  sample_count INTEGER NOT NULL DEFAULT 0,
  sample_rate_hz REAL NOT NULL DEFAULT 0,
  min_value REAL,
  max_value REAL,
  mean_value REAL,
  UNIQUE(session_id, channel_index),
  UNIQUE(session_id, name)
);

CREATE TABLE samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  sample_index INTEGER NOT NULL,
  time_s REAL NOT NULL,
  value REAL,
  UNIQUE(channel_id, sample_index)
);
CREATE INDEX idx_samples_lookup ON samples(session_id, channel_id, time_s);

CREATE TABLE blobs (
  id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  format TEXT NOT NULL,
  compressed INTEGER NOT NULL,
  raw_bytes INTEGER NOT NULL,
  stored_bytes INTEGER NOT NULL,
  bytes BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  time_from REAL,
  time_to REAL,
  channel_names TEXT NOT NULL,
  note TEXT
);

CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  uploaded_at TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL,
  rows INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  note TEXT
);

CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  source_upload_id TEXT REFERENCES uploads(id),
  summary TEXT
);

CREATE TABLE report_sections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  section_order INTEGER NOT NULL,
  section_key TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  UNIQUE(report_id, section_order)
);

CREATE TABLE clean_reports (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source_txt TEXT,
  bin_path TEXT NOT NULL,
  bin_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  rules_json TEXT NOT NULL,
  report_json TEXT NOT NULL,
  quality_score INTEGER NOT NULL,
  note TEXT
);

CREATE TABLE source_files (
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

CREATE TABLE raw_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source_file_id TEXT NOT NULL REFERENCES source_files(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  parsed_json TEXT,
  UNIQUE(source_file_id, line_no)
);
CREATE INDEX idx_raw_messages_session ON raw_messages(session_id, line_no);

CREATE VIEW v_session_overview AS
SELECT
  s.session_code,
  s.name,
  s.source,
  s.data_mode,
  s.channel_count,
  s.samples,
  s.raw_bytes,
  s.stored_bytes,
  ROUND(1.0 * s.raw_bytes / NULLIF(s.stored_bytes, 0), 2) AS compression_ratio,
  u.status AS upload_status
FROM sessions s
LEFT JOIN uploads u ON u.session_id = s.id;

CREATE VIEW v_channel_stats AS
SELECT
  s.session_code,
  c.channel_index,
  c.name,
  c.unit,
  c.sample_count,
  c.sample_rate_hz,
  ROUND(c.min_value, 3) AS min_value,
  ROUND(c.max_value, 3) AS max_value,
  ROUND(c.mean_value, 3) AS mean_value
FROM channels c
JOIN sessions s ON s.id = c.session_id;

CREATE VIEW v_upload_handoff AS
SELECT
  s.session_code,
  s.source,
  u.uploaded_at,
  u.status AS upload_status,
  r.generated_at AS report_generated_at,
  r.status AS report_status
FROM sessions s
JOIN uploads u ON u.session_id = s.id
LEFT JOIN reports r ON r.session_id = s.id;
"""

MAGIC_V2 = 0x45565A32  # 'EVZ2'
FIELDS = {
    "company": "模拟企业",
    "project": "悬挂基线试验",
    "vehicle": "电动越野摩托车",
    "configuration": "C-02",
    "session": "SIM-R014",
}
COLORS = ["--trace-1", "--trace-2", "--trace-3", "--trace-4"]
TRACE_KEYS = ["--trace-1", "--trace-2", "--trace-3", "--trace-4"]


def base36(number: int) -> str:
    digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    if number == 0:
        return "0"
    out = []
    while number:
        number, rem = divmod(number, 36)
        out.append(digits[rem])
    return "".join(reversed(out))


def build_demo_data() -> list[dict]:
    """与 src/store.js loadDemoSession() 保持一致。"""
    travel_t = [i * 0.01 for i in range(3001)]
    travel_v = [34 + 11 * math.sin(t * 1.04) + 5 * math.sin(t * 3.34) for t in travel_t]
    pitch_v = [
        4.7 * math.sin(t * 1.04 - 0.5) + 2.2 * math.sin(t * 3.34 - 0.5)
        for t in travel_t
    ]
    gps_t = [i * 0.1 for i in range(301)]
    lat_v = [31 + t * 0.000021 for t in gps_t]
    lon_v = [121 + math.sin(t / 8) * 0.00014 for t in gps_t]

    return [
        {
            "name": "前悬挂行程",
            "unit": "mm",
            "color": COLORS[0],
            "time": travel_t,
            "values": travel_v,
            "rate": 100.0,
        },
        {
            "name": "俯仰角",
            "unit": "°",
            "color": COLORS[1],
            "time": travel_t,
            "values": pitch_v,
            "rate": 100.0,
        },
        {
            "name": "GPS 纬度",
            "unit": "°",
            "color": COLORS[2],
            "time": gps_t,
            "values": lat_v,
            "rate": 10.0,
        },
        {
            "name": "GPS 经度",
            "unit": "°",
            "color": COLORS[3],
            "time": gps_t,
            "values": lon_v,
            "rate": 10.0,
        },
    ]


def uniform_step(times: list[float]) -> float:
    if len(times) < 3:
        return 0.0
    step = times[1] - times[0]
    tolerance = max(1e-9, abs(step) * 1e-3)
    for i in range(2, len(times)):
        if not math.isfinite(times[i]) or abs(times[i] - times[i - 1] - step) > tolerance:
            return 0.0
    return step


def encode_evz2(channels: list[dict]) -> dict:
    """按 src/waveform.js 的 EVZ2 格式生成真实压缩波形。"""
    t0 = min(ch["time"][0] for ch in channels if ch["time"])
    header = {
        "v": 2,
        "t0": t0,
        "channels": [
            {
                "name": ch["name"],
                "unit": ch.get("unit", ""),
                "color": ch.get("color", ""),
                "n": len(ch["time"]),
                "start": ch["time"][0] - t0,
                "step": uniform_step(ch["time"]),
            }
            for ch in channels
        ],
    }
    header_bytes = json.dumps(
        header, ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")

    parts = [struct.pack("<II", MAGIC_V2, len(header_bytes)), header_bytes]
    raw_bytes = 8 + len(header_bytes)

    for ch, info in zip(channels, header["channels"]):
        n = len(ch["values"])
        block = bytearray()
        block += struct.pack("<II", n, 0)  # 点数 + 标志位（flag 在 EVZ2 中保留为 0）
        if not info["step"]:
            times = [t - t0 for t in ch["time"]]
            block += struct.pack(f"<{n}d", *times)
        block += struct.pack(f"<{n}f", *ch["values"])
        parts.append(bytes(block))
        raw_bytes += len(block)

    raw = b"".join(parts)
    packed = gzip.compress(raw, mtime=0)
    return {
        "bytes": packed,
        "raw_bytes": raw_bytes,
        "stored_bytes": len(packed),
        "compressed": True,
        "format": "EVZ2",
        "header": header,
    }


def verify_blob(payload: bytes) -> dict:
    raw = gzip.decompress(payload)
    magic, header_len = struct.unpack_from("<II", raw, 0)
    if magic != MAGIC_V2:
        raise ValueError(f"EVZ2 魔数错误: {magic:#x}")
    return json.loads(raw[8 : 8 + header_len].decode("utf-8"))


def stats_of(values: list[float]) -> dict:
    n = len(values)
    mean = sum(values) / n
    return {
        "count": n,
        "min": min(values),
        "max": max(values),
        "mean": mean,
    }


def correlation(xs: list[float], ys: list[float]) -> float:
    mx = sum(xs) / len(xs)
    my = sum(ys) / len(ys)
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    dx = math.sqrt(sum((x - mx) ** 2 for x in xs))
    dy = math.sqrt(sum((y - my) ** 2 for y in ys))
    return num / (dx * dy) if dx and dy else 0.0


def build_report_sections(channels: list[dict], corr: float) -> list[tuple]:
    s = {ch["name"]: stats_of(ch["values"]) for ch in channels}
    travel = s["前悬挂行程"]
    pitch = s["俯仰角"]

    return [
        (
            1,
            "overview",
            "会话概要",
            "会话 SIM-R014，项目“悬挂基线试验”，车辆“电动越野摩托车”，配置 C-02。"
            "数据由上位机经 WiFi/TCP 接入并记录，共 4 个通道、6604 个采样点。",
        ),
        (
            2,
            "waveform",
            "波形速览",
            "前悬挂行程与俯仰角共用 100 Hz 时间轴，持续 30 秒；GPS 纬度与经度使用 10 Hz 时间轴。"
            "行程与俯仰角呈现同频振荡，零滞后相关系数为 %.2f，回环形态稳定。" % corr,
        ),
        (
            3,
            "metrics",
            "通道指标",
            "前悬挂行程 %.1f~%.1f mm（均值 %.1f mm）；俯仰角 %.2f~%.2f°（均值 %.2f°）；"
            "GPS 纬度 %.6f~%.6f°，经度 %.6f~%.6f°。"
            % (
                travel["min"], travel["max"], travel["mean"],
                pitch["min"], pitch["max"], pitch["mean"],
                s["GPS 纬度"]["min"], s["GPS 纬度"]["max"],
                s["GPS 经度"]["min"], s["GPS 经度"]["max"],
            ),
        ),
        (
            4,
            "findings",
            "数据发现",
            "主振动周期约 6.0 s，行程峰值与俯仰峰值存在固定相位差；"
            "轨迹整体沿纬度方向缓慢推进，经度方向呈小幅摆动，未见明显丢包或削顶。",
        ),
        (
            5,
            "risks",
            "风险与建议",
            "当前为基线数据，暂未发现异常冲击；建议后续在连续颠簸路段增加采样时长，"
            "并关注行程接近上限时的俯仰响应。",
        ),
        (
            6,
            "tuning",
            "技师调控建议",
            "若追求更稳的车身姿态，可优先复查阻尼设定；每次只调整一个参数，"
            "复用本次会话作为基准，通过快照对比判断调整是否有效。",
        ),
        (
            7,
            "rider",
            "骑手感受预判",
            "按当前波形，低频起伏连续但幅值可控，预计车身跟随性较好；"
            "若实际感到“尾部发飘”，可结合俯仰相位与行程峰值进一步核对。",
        ),
    ]


def main() -> None:
    parser = argparse.ArgumentParser(description="生成 eesix-vue 本地 SQLite 数据库")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="数据库输出路径")
    parser.add_argument("--schema-out", type=Path, default=DEFAULT_SCHEMA, help="结构脚本输出路径")
    parser.add_argument(
        "--saved-at",
        default="2026-12-17 20:50:00",
        help="演示会话保存时间，格式：YYYY-MM-DD HH:MM:SS",
    )
    args = parser.parse_args()

    db_path: Path = args.db
    schema_path: Path = args.schema_out
    db_path.parent.mkdir(parents=True, exist_ok=True)
    schema_path.parent.mkdir(parents=True, exist_ok=True)
    schema_path.write_text(SCHEMA_SQL, encoding="utf-8")

    saved_dt = datetime.strptime(args.saved_at, "%Y-%m-%d %H:%M:%S")
    saved_ms = int(saved_dt.timestamp() * 1000)
    report_dt = saved_dt + timedelta(hours=2)
    snapshot_dt = saved_dt + timedelta(seconds=27)

    session_id = "A" + base36(saved_ms).upper() + "001"
    dedupe_key = "|".join(
        [FIELDS["company"], FIELDS["project"], FIELDS["vehicle"], FIELDS["session"]]
    )

    channels = build_demo_data()
    packed = encode_evz2(channels)
    header = verify_blob(packed["bytes"])
    if len(header["channels"]) != len(channels):
        raise RuntimeError("EVZ2 校验失败：通道数量不一致")

    samples_total = sum(len(ch["values"]) for ch in channels)
    corr = correlation(channels[0]["values"], channels[1]["values"])

    conn = sqlite3.connect(db_path)
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        conn.executescript(SCHEMA_SQL)

        conn.executemany(
            "INSERT INTO app_meta(key, value, note) VALUES (?, ?, ?)",
            [
                ("app_name", "车辆测试与工程分析上位机", "项目展示名"),
                ("indexeddb_name", "eesix-data", "源码 src/persistence.js 中运行时使用的浏览器数据库"),
                ("indexeddb_version", "2", "对应 PRAGMA user_version = 2"),
                ("owner", "任务三：上位机软件", "本地库由上位机任务建库并写入"),
                ("demo_session", "SIM-R014", "与 src/store.js loadDemoSession() 一致"),
                (
                    "handoff",
                    "上位机建库并上传 → AI 分析取数生成报告 → 回传上位机展示",
                    "任务分工说明；分析接口由任务四提供",
                ),
                ("evz2_format", "EVZ2 列式压缩 + gzip", "blobs 表存放真实压缩字节"),
                (
                    "txt_import",
                    "接收数据 txt → source_files/raw_messages → channels/samples/blobs",
                    "使用 scripts/import_txt_to_db.py 导入；原文和解析结果都保留",
                ),
                (
                    "bin_pipeline",
                    "WiFi txt → 清洗 → EVZ2 bin 文件 → 入库",
                    "使用 scripts/wifi_stream_to_db.py；clean_reports 保存清洗报告",
                ),
            ],
        )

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
                "悬挂基线试验 · SIM-R014",
                1,
                dedupe_key,
                args.saved_at,
                saved_ms,
                saved_ms - 120000,
                FIELDS["company"],
                FIELDS["project"],
                FIELDS["vehicle"],
                FIELDS["configuration"],
                FIELDS["session"],
                "tcp",
                "内置模拟设备（WiFi/TCP 接入演示）",
                len(channels),
                samples_total,
                packed["format"],
                1 if packed["compressed"] else 0,
                packed["raw_bytes"],
                packed["stored_bytes"],
                1,
            ),
        )

        channel_ids = []
        for idx, ch in enumerate(channels):
            st = stats_of(ch["values"])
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
                    ch["rate"],
                    st["min"],
                    st["max"],
                    st["mean"],
                ),
            )
            channel_ids.append(cur.lastrowid)

        for ch, channel_id in zip(channels, channel_ids):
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
            INSERT INTO snapshots(id, name, session_id, created_at, time_from, time_to, channel_names, note)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "SNP-001",
                "第 27 秒过坑",
                session_id,
                snapshot_dt.strftime("%Y-%m-%d %H:%M:%S"),
                26.8,
                27.2,
                json.dumps([ch["name"] for ch in channels], ensure_ascii=False),
                "对应答辩演示中“切到曲线页读取对应时刻数值”的快照；位于 30 秒演示数据内",
            ),
        )

        conn.execute(
            """
            INSERT INTO uploads(id, session_id, uploaded_at, target, status, rows, bytes, note)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "UP-001",
                session_id,
                saved_dt.strftime("%Y-%m-%d %H:%M:%S"),
                "本地 SQLite：database/eesix.db",
                "success",
                samples_total,
                packed["stored_bytes"],
                "上位机建库并写入；AI 分析任务从此处取数",
            ),
        )

        conn.execute(
            """
            INSERT INTO reports(id, session_id, title, generated_at, source, status, source_upload_id, summary)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "RPT-001",
                session_id,
                "SIM-R014 悬挂基线分析报告",
                report_dt.strftime("%Y-%m-%d %H:%M:%S"),
                "AI 分析（任务四）",
                "已回传上位机",
                "UP-001",
                "七段式报告；每条判断附通道指标依据",
            ),
        )

        conn.executemany(
            """
            INSERT INTO report_sections(report_id, section_order, section_key, title, content)
            VALUES (?, ?, ?, ?, ?)
            """,
            [("RPT-001", *row) for row in build_report_sections(channels, corr)],
        )

        conn.commit()

        tables = [
            "app_meta", "sessions", "channels", "samples", "blobs",
            "snapshots", "uploads", "reports", "report_sections",
            "source_files", "raw_messages", "clean_reports",
        ]
        print(f"数据库已生成：{db_path}")
        print(f"结构脚本已生成：{schema_path}")
        for table in tables:
            count = conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            print(f"  {table}: {count} 行")
        view = conn.execute("SELECT * FROM v_session_overview").fetchone()
        print(
            "  会话总览：%s / 源=%s / 通道=%s / 采样=%s / 压缩比=%sx / 上传=%s"
            % (view[1], view[2], view[4], view[5], view[8], view[9])
        )
        ratio = (
            packed["raw_bytes"] / packed["stored_bytes"]
            if packed["stored_bytes"] else 1.0
        )
        print(
            "  EVZ2 校验通过：%d 通道，原始 %d B，压缩后 %d B，压缩比 %.2fx"
            % (len(header["channels"]), packed["raw_bytes"], packed["stored_bytes"], ratio)
        )
    finally:
        conn.close()


if __name__ == "__main__":
    main()

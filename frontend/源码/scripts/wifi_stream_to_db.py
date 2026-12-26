#!/usr/bin/env python3
"""WiFi 数据流 → 清洗 → EVZ2 bin 文件 → 上传本地数据库。

一条命令完成三段：
  1. 读取 WiFi/TCP 接收到的 txt 原始报文（原文逐行保留）
  2. 按项目质量规则清洗：去无效值、时间排序去重、3σ 异常剔除、缺口/抖动/削顶检测
  3. 打包成真实 EVZ2 bin 文件，并写入 SQLite 的 blobs / samples / clean_reports

用法：
  # 全流程：txt → 清洗 → bin → 入库
  python scripts/wifi_stream_to_db.py database/sample_wifi_dirty.txt --use-first-as-time

  # 只清洗打包，不入库（先看 bin 和清洗报告）
  python scripts/wifi_stream_to_db.py database/sample_wifi_dirty.txt --use-first-as-time --only-clean

  # 只把已有 bin 入库（配合 --report 可带上清洗报告）
  python scripts/wifi_stream_to_db.py --bin database/bins/XXX.bin --report database/bins/XXX.clean.json

清洗规则对齐 src/quality.js：
  缺口率 / 无效点 / 采样抖动 / 疑似削顶 / 样本不足，各按权重扣分。
清洗是上位机（任务三）的工作：无效值、重复点、异常值、缺口、质量分都由上位机完成；
清洗后的数据交给任务四 AI 分析，分析员只做分析并生成报告，不再做清洗。
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import sqlite3
import statistics
import struct
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "database" / "eesix.db"
DEFAULT_BIN_DIR = ROOT / "database" / "bins"

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_local_db import (  # noqa: E402
    COLORS,
    FIELDS,
    MAGIC_V2,
    base36,
    encode_evz2,
    stats_of,
)


def std_of(values: list[float]) -> float:
    """build_local_db.stats_of 不含 std，这里单独算标准差。"""
    finite = [v for v in values if math.isfinite(v)]
    if len(finite) < 2:
        return 0.0
    mean = sum(finite) / len(finite)
    return math.sqrt(sum((v - mean) ** 2 for v in finite) / len(finite))
from import_txt_to_db import (  # noqa: E402
    AUX_SCHEMA,
    decode_bytes,
    detect_protocol,
    ensure_channel,
    parse_line,
)

CLEAN_REPORT_SCHEMA = """
CREATE TABLE IF NOT EXISTS clean_reports (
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
"""


def decode_evz2(payload: bytes) -> tuple[list[dict], dict]:
    """解包 EVZ2 bin，用于入库前校验。"""
    raw = payload
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    if len(raw) < 8:
        raise RuntimeError("bin 文件过短，不是 EVZ2")
    magic, header_len = struct.unpack_from("<II", raw, 0)
    if magic != MAGIC_V2:
        raise RuntimeError(f"EVZ2 魔数错误：{magic:#x}")
    header = json.loads(raw[8 : 8 + header_len].decode("utf-8"))
    offset = 8 + header_len
    channels = []
    for info in header["channels"]:
        n, _flag = struct.unpack_from("<II", raw, offset)
        offset += 8
        if info.get("step"):
            times = [
                header["t0"] + info.get("start", 0) + i * info["step"]
                for i in range(n)
            ]
        else:
            times = list(struct.unpack_from(f"<{n}d", raw, offset))
            offset += n * 8
        values = list(struct.unpack_from(f"<{n}f", raw, offset))
        offset += n * 4
        channels.append({
            "name": info["name"],
            "unit": info.get("unit", ""),
            "color": info.get("color", ""),
            "time": times,
            "values": values,
        })
    return channels, header


def parse_txt_to_channels(
    txt_path: Path,
    protocol: str,
    delimiter: str,
    use_first_as_time: bool,
    rate: float,
) -> tuple[list[dict], list[tuple]]:
    """复用 import_txt_to_db 的解析规则，返回原始通道和逐行原文。"""
    data = txt_path.read_bytes()
    text, _encoding = decode_bytes(data)
    lines = text.splitlines()
    proto = detect_protocol(lines, protocol)

    channels: list[dict] = []
    by_name: dict[str, dict] = {}
    channel_names: list[str] = []
    raw_records: list[tuple] = []
    generated_t = 0.0
    step = 1.0 / rate if rate > 0 else 1.0

    for line_no, line in enumerate(lines, start=1):
        parsed = parse_line(
            line, proto, delimiter, use_first_as_time, channel_names
        )
        raw_records.append((
            line_no,
            line,
            json.dumps(parsed, ensure_ascii=False) if parsed else None,
        ))
        if not parsed:
            continue

        if "header" in parsed:
            header_channels = [
                ensure_channel(raw_name, channels, by_name)
                for raw_name in parsed["header"]
            ]
            channel_names = [ch["name"] for ch in header_channels]
            continue

        t = parsed.get("time")
        t = float(t) if t is not None else generated_t
        generated_t = t + step if parsed.get("time") is None else float(t)

        if "named" in parsed:
            for name, value in parsed["named"].items():
                ch = ensure_channel(name, channels, by_name)
                ch["time"].append(t)
                ch["values"].append(float(value))
        elif "values" in parsed:
            offset = parsed.get("value_offset", 0)
            for i, value in enumerate(parsed["values"]):
                idx = i + offset
                name = channel_names[idx] if idx < len(channel_names) else f"CH{idx + 1}"
                ch = ensure_channel(name, channels, by_name)
                ch["time"].append(t)
                ch["values"].append(float(value))

    return channels, raw_records


def clean_channel(ch: dict, sigma: float, gap_ratio: float) -> tuple[dict, dict]:
    """单通道清洗：去无效、时间排序去重、3σ 异常剔除，并给出质量分。"""
    pairs = list(zip(ch["time"], ch["values"]))
    before = len(pairs)

    valid = [
        (t, v) for t, v in pairs
        if math.isfinite(t) and math.isfinite(v)
    ]
    removed_invalid = before - len(valid)

    valid.sort(key=lambda p: p[0])
    deduped: dict[float, float] = {}
    for t, v in valid:
        deduped[round(t, 9)] = v
    pairs = sorted(deduped.items())
    removed_duplicate = len(valid) - len(pairs)

    times = [t for t, _ in pairs]
    deltas = [
        times[i] - times[i - 1]
        for i in range(1, len(times))
        if times[i] > times[i - 1]
    ]
    median = statistics.median(deltas) if deltas else 0.0
    limit = median * gap_ratio if median > 0 else 0.0
    gaps = []
    if limit > 0:
        for i in range(1, len(pairs)):
            if pairs[i][0] - pairs[i - 1][0] > limit:
                gaps.append([round(pairs[i - 1][0], 3), round(pairs[i][0], 3)])

    removed_outlier = 0
    if sigma > 0 and len(pairs) >= 8:
        values_now = [v for _, v in pairs]
        keep = list(range(len(pairs)))
        for _ in range(2):
            if len(keep) < 8:
                break
            kept_values = [values_now[i] for i in keep]
            mean_now = sum(kept_values) / len(kept_values)
            std_now = std_of(kept_values)
            if not math.isfinite(std_now) or std_now <= 0:
                break
            lo = mean_now - sigma * std_now
            hi = mean_now + sigma * std_now
            new_keep = [i for i in keep if lo <= values_now[i] <= hi]
            # 防止把真实波形削平：单次剔除超过 20% 就停止
            if len(new_keep) < len(keep) * 0.8:
                break
            removed_outlier += len(keep) - len(new_keep)
            keep = new_keep
        pairs = [pairs[i] for i in keep]

    cleaned_values = [v for _, v in pairs]
    cleaned_times = [t for t, _ in pairs]
    n = len(pairs)
    st = stats_of(cleaned_values)

    span = cleaned_times[-1] - cleaned_times[0] if n >= 2 else 0.0
    gap_time = sum(b - a for a, b in gaps)
    gap_rate = min(1.0, gap_time / span) if span > 0 else 0.0
    invalid_rate = removed_invalid / before if before else 0.0

    jitter = 0.0
    if len(deltas) > 2:
        mean_dt = sum(deltas) / len(deltas)
        if mean_dt > 0:
            jitter = math.sqrt(
                sum((d - mean_dt) ** 2 for d in deltas) / len(deltas)
            ) / mean_dt

    saturation = 0.0
    if n and math.isfinite(st["min"]) and math.isfinite(st["max"]):
        eps = max(1e-9, (st["max"] - st["min"]) * 1e-6)
        at_extreme = sum(
            1 for v in cleaned_values
            if abs(v - st["max"]) < eps or abs(v - st["min"]) < eps
        )
        saturation = at_extreme / n

    score = 100.0
    score -= gap_rate * 45
    score -= invalid_rate * 35
    score -= min(1.0, jitter) * 15
    score -= max(0.0, saturation - 0.02) * 40
    if n < 32:
        score -= 20
    score = int(max(0, min(100, round(score))))

    issues = []
    if gap_rate > 0.02:
        issues.append(f"时间缺口 {gap_rate * 100:.1f}%")
    if invalid_rate > 0.01:
        issues.append(f"无效点 {invalid_rate * 100:.1f}%")
    if jitter > 0.1:
        issues.append(f"采样抖动 {jitter * 100:.0f}%")
    if saturation > 0.02:
        issues.append(f"疑似削顶 {saturation * 100:.1f}%")
    if n < 32:
        issues.append("样本不足 32 点")

    cleaned = {
        "name": ch["name"],
        "unit": ch.get("unit", ""),
        "color": ch.get("color", ""),
        "time": cleaned_times,
        "values": cleaned_values,
        "rate": ch.get("rate", 0.0),
    }
    report = {
        "name": ch["name"],
        "unit": ch.get("unit", ""),
        "before": before,
        "after": n,
        "removed_invalid": removed_invalid,
        "removed_duplicate": removed_duplicate,
        "removed_outlier": removed_outlier,
        "gaps": gaps,
        "gap_rate": round(gap_rate, 4),
        "jitter": round(jitter, 4),
        "saturation": round(saturation, 4),
        "score": score,
        "grade": "优" if score >= 90 else "良" if score >= 75 else "中" if score >= 60 else "差",
        "issues": issues,
        "min": st["min"] if math.isfinite(st["min"]) else None,
        "max": st["max"] if math.isfinite(st["max"]) else None,
        "mean": st["mean"] if math.isfinite(st["mean"]) else None,
    }
    return cleaned, report


def import_payload_to_db(
    payload: bytes,
    channels: list[dict],
    header: dict,
    packed: dict,
    raw_records: list[tuple],
    report: dict,
    source_txt: str,
    args: argparse.Namespace,
    session_id: str,
    session_code: str,
    saved_at: str,
    now_ms: int,
) -> None:
    """把 bin 与清洗报告写入 SQLite。"""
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
        conn.executescript(AUX_SCHEMA)
        conn.executescript(CLEAN_REPORT_SCHEMA)

        valid_channels = [ch for ch in channels if ch["values"]]
        samples_total = sum(len(ch["values"]) for ch in valid_channels)
        suffix = base36(now_ms).upper()
        dedupe_key = "|".join(
            [args.company, args.project, args.vehicle, session_code]
        )
        source_file_id = f"BF-{suffix}"
        upload_id = f"UP-{suffix}"
        clean_id = f"CLEAN-{suffix}"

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
                args.name or f"WiFi bin 入库 · {session_code}",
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
                (
                    "WiFi TCP 字节流 → 拆包 → 清洗 → EVZ2 bin → 入库"
                    if "字节流" in source_txt
                    else "WiFi txt → 清洗 → EVZ2 bin → 入库"
                ),
                len(valid_channels),
                samples_total,
                packed.get("format", "EVZ2"),
                1 if packed.get("compressed") else 0,
                packed.get("raw_bytes", len(payload)),
                packed.get("stored_bytes", len(payload)),
                1,
            ),
        )

        channel_ids = []
        for idx, ch in enumerate(valid_channels):
            st = stats_of(ch["values"])
            cur = conn.execute(
                """
                INSERT INTO channels(
                    session_id, channel_index, name, unit, color,
                    sample_count, sample_rate_hz, min_value, max_value, mean_value
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    session_id, idx, ch["name"], ch["unit"], ch["color"],
                    st["count"], args.rate, st["min"], st["max"], st["mean"],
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

        conn.execute(
            """
            INSERT INTO blobs(id, format, compressed, raw_bytes, stored_bytes, bytes)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                session_id,
                packed.get("format", "EVZ2"),
                1 if packed.get("compressed") else 0,
                packed.get("raw_bytes", len(payload)),
                packed.get("stored_bytes", len(payload)),
                sqlite3.Binary(payload),
            ),
        )

        bin_path = Path(report.get("bin_path", ""))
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
                bin_path.name if str(bin_path) else "bin",
                str(bin_path.resolve()) if str(bin_path) else "",
                len(payload),
                hashlib.sha256(payload).hexdigest(),
                saved_at,
                report.get("protocol", "bin"),
                len(raw_records),
                samples_total,
                f"EVZ2 bin 文件；来源 txt：{source_txt or '—'}",
            ),
        )

        if raw_records:
            conn.executemany(
                """
                INSERT INTO raw_messages(session_id, source_file_id, line_no, raw_text, parsed_json)
                VALUES (?, ?, ?, ?, ?)
                """,
                [
                    (session_id, source_file_id, no, line, parsed_json)
                    for no, line, parsed_json in raw_records
                ],
            )

        quality_score = int(report.get("quality_score", 0))
        conn.execute(
            """
            INSERT INTO clean_reports(
                id, session_id, source_txt, bin_path, bin_sha256, created_at,
                rules_json, report_json, quality_score, note
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                clean_id,
                session_id,
                source_txt,
                str(bin_path.resolve()) if str(bin_path) else "",
                hashlib.sha256(payload).hexdigest(),
                saved_at,
                json.dumps(report.get("rules", {}), ensure_ascii=False),
                json.dumps(report, ensure_ascii=False),
                quality_score,
                "清洗由上位机（任务三）完成；清洗后数据交任务四 AI 分析并生成报告",
            ),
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
                len(payload),
                f"EVZ2 bin 入库：{bin_path.name if str(bin_path) else 'bin'}",
            ),
        )

        conn.commit()
    finally:
        conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="WiFi 数据流清洗 → bin → 入库")
    parser.add_argument("txt", type=Path, nargs="?", help="WiFi 接收的 txt 路径")
    parser.add_argument("--bin", type=Path, help="已有 bin 文件，只做入库")
    parser.add_argument("--report", type=Path, help="清洗报告 json（配合 --bin）")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--bin-dir", type=Path, default=DEFAULT_BIN_DIR)
    parser.add_argument("--only-clean", action="store_true", help="只清洗打包，不入库")
    parser.add_argument("--protocol", choices=["auto", "csv", "kv", "json", "raw"], default="auto")
    parser.add_argument("--delimiter", default=",")
    parser.add_argument("--use-first-as-time", action="store_true")
    parser.add_argument("--rate", type=float, default=100.0)
    parser.add_argument("--sigma", type=float, default=3.0, help="异常剔除阈值，0 表示关闭")
    parser.add_argument("--gap-ratio", type=float, default=6.0, help="缺口判定：间隔超过中位数倍数")
    parser.add_argument("--session", default="")
    parser.add_argument("--name", default="")
    parser.add_argument("--source", default="tcp")
    parser.add_argument("--company", default=FIELDS["company"])
    parser.add_argument("--project", default=FIELDS["project"])
    parser.add_argument("--vehicle", default=FIELDS["vehicle"])
    parser.add_argument("--configuration", default=FIELDS["configuration"])
    args = parser.parse_args()

    if not args.txt and not args.bin:
        parser.error("请给出 txt 路径，或用 --bin 指定已有 bin 文件")

    now = datetime.now()
    now_ms = int(now.timestamp() * 1000)
    saved_at = now.strftime("%Y-%m-%d %H:%M:%S")
    suffix = base36(now_ms).upper()
    session_id = f"B{suffix}001"
    session_code = args.session or f"BIN-{now:%Y%m%d-%H%M%S}"

    rules = {
        "sigma": args.sigma,
        "gap_ratio": args.gap_ratio,
        "use_first_as_time": args.use_first_as_time,
        "rate_hz": args.rate,
        "note": "无效值剔除 / 时间排序去重 / 3σ 异常剔除 / 缺口抖动削顶检测",
    }

    raw_records: list[tuple] = []
    source_txt = ""
    report: dict = {}

    if args.bin:
        bin_path = args.bin
        if not bin_path.is_file():
            parser.error(f"找不到 bin 文件：{bin_path}")
        payload = bin_path.read_bytes()
        channels, header = decode_evz2(payload)
        packed = {
            "format": "EVZ2",
            "compressed": payload[:2] == b"\x1f\x8b",
            "raw_bytes": len(payload),
            "stored_bytes": len(payload),
        }
        if args.report:
            report = json.loads(args.report.read_text(encoding="utf-8"))
            source_txt = report.get("source_txt", "")
            if source_txt and Path(source_txt).is_file():
                lines = Path(source_txt).read_text(encoding="utf-8", errors="ignore").splitlines()
                raw_records = [(i + 1, line, None) for i, line in enumerate(lines)]
        report.setdefault("bin_path", str(bin_path))
        report.setdefault("rules", rules)
        report.setdefault("channels", [])
        report.setdefault("quality_score", 0)
        report.setdefault("protocol", "bin")
    else:
        txt_path: Path = args.txt
        if not txt_path.is_file():
            parser.error(f"找不到 txt 文件：{txt_path}")
        source_txt = str(txt_path.resolve())
        raw_channels, raw_records = parse_txt_to_channels(
            txt_path,
            args.protocol,
            args.delimiter.replace("\\t", "\t"),
            args.use_first_as_time,
            args.rate,
        )

        cleaned_channels = []
        channel_reports = []
        for ch in raw_channels:
            if not ch["values"]:
                continue
            cleaned, ch_report = clean_channel(ch, args.sigma, args.gap_ratio)
            cleaned_channels.append(cleaned)
            channel_reports.append(ch_report)

        if not cleaned_channels:
            parser.error("没有解析出可用数值通道，请检查 txt 格式或 --protocol")

        packed = encode_evz2(cleaned_channels)
        payload = packed["bytes"]
        quality_score = (
            sum(item["score"] for item in channel_reports) // len(channel_reports)
            if channel_reports else 0
        )
        report = {
            "session": session_code,
            "source_txt": source_txt,
            "created_at": saved_at,
            "protocol": detect_protocol(
                [line for _, line, _ in raw_records], args.protocol
            ),
            "rules": rules,
            "quality_score": quality_score,
            "quality_grade": (
                "优" if quality_score >= 90 else "良" if quality_score >= 75
                else "中" if quality_score >= 60 else "差"
            ),
            "channels": channel_reports,
        }

        args.bin_dir.mkdir(parents=True, exist_ok=True)
        bin_path = args.bin_dir / f"{session_code}.bin"
        bin_path.write_bytes(payload)
        report["bin_path"] = str(bin_path)
        report_path = args.bin_dir / f"{session_code}.clean.json"
        report_path.write_text(
            json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
        )

        # 回读校验：确认 bin 真能解出同样的通道
        decoded, _header = decode_evz2(payload)
        if len(decoded) != len(cleaned_channels):
            raise RuntimeError("bin 回读校验失败：通道数不一致")

        print(f"清洗完成：{len(cleaned_channels)} 通道，质量分 {quality_score}（{report['quality_grade']}）")
        for item in channel_reports:
            print(
                f"  {item['name']}：{item['before']} → {item['after']} 点，"
                f"剔除无效 {item['removed_invalid']} / 重复 {item['removed_duplicate']} / "
                f"异常 {item['removed_outlier']}，评分 {item['score']}"
            )
        print(f"bin 文件：{bin_path}（{len(payload)} B，EVZ2）")
        print(f"清洗报告：{report_path}")

        if args.only_clean:
            return

        channels = decoded

    import_payload_to_db(
        payload, channels, header if args.bin else {}, packed,
        raw_records, report, source_txt, args,
        session_id, session_code, saved_at, now_ms,
    )

    print(f"已上传数据库：{args.db}")
    print(f"  会话={session_code}（id={session_id}）")
    print(f"  通道={len(channels)} / 采样={sum(len(c['values']) for c in channels)}")
    print(f"  原文行={len(raw_records)} / 清洗报告=clean_reports / bin=blobs")


if __name__ == "__main__":
    main()

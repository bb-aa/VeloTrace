#!/usr/bin/env python3
"""自动清洗数据流：边收边存 → 边收边清洗 → 定时自动入库。

一条命令完成三个"自动"，无需人工点按钮：
  1. 自动存：TCP 收到的每一行原文先落到 raw_messages，原文不丢
  2. 自动清洗：无效值 / 重复时间 / 滚动 3σ 异常在线剔除
  3. 自动上传：每 N 秒把攒下的采样自动 flush 进 SQLite，结束再打包 bin + 报告

与普通采集脚本的区别：普通脚本是"采完再一次性清洗"；
这里是"边收边存边清洗边入库"，体现自动化数据流。

用法：
  python3 scripts/auto_clean_stream.py --sim --duration 10
  python3 scripts/auto_clean_stream.py --host 192.168.1.50 --port 9000 --duration 20
  python3 scripts/auto_clean_stream.py --sim --duration 10 --flush-seconds 2 --sigma 3.5
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import json
import math
import socket
import sqlite3
import subprocess
import sys
import time
from collections import deque
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parent))

from build_local_db import FIELDS, base36, encode_evz2, stats_of  # noqa: E402
from import_txt_to_db import parse_line, ensure_channel  # noqa: E402
from tcp_stream_to_db import connect_stream, start_sim_device, SIM_HEADER  # noqa: E402

DEFAULT_DB = ROOT / "database" / "eesix.db"
DEFAULT_BIN_DIR = ROOT / "database" / "bins"


class LiveChannel:
    """流式清洗中的单通道状态。"""

    def __init__(self, name: str, unit: str, color: str):
        self.name = name
        self.unit = unit
        self.color = color
        self.time: list[float] = []
        self.values: list[float] = []
        self.window: deque[float] = deque(maxlen=200)
        self.last_time: float | None = None
        self.invalid = 0
        self.duplicate = 0
        self.outlier = 0

    def accept(self, t: float, v: float, sigma: float) -> bool:
        if not math.isfinite(t) or not math.isfinite(v):
            self.invalid += 1
            return False
        if self.last_time is not None and t <= self.last_time:
            self.duplicate += 1
            return False
        # 滚动窗口 3σ：窗口足够大才判异常，避免起步阶段误杀
        if sigma > 0 and len(self.window) >= 30:
            mean = sum(self.window) / len(self.window)
            var = sum((x - mean) ** 2 for x in self.window) / len(self.window)
            std = math.sqrt(var)
            if std > 0 and abs(v - mean) > sigma * std:
                self.outlier += 1
                return False
        self.time.append(t)
        self.values.append(v)
        self.window.append(v)
        self.last_time = t
        return True


def run(args: argparse.Namespace) -> None:
    sim_thread = None
    if args.sim:
        print(f"自动流：启动内置模拟设备 127.0.0.1:{args.port}")
        sim_thread = start_sim_device(args.port, args.duration)
        time.sleep(0.2)

    print(f"自动流：连接 {args.mode} {args.host}:{args.port}，采集 {args.duration}s")
    sock = connect_stream(args)
    sock.settimeout(0.5)

    now = datetime.now()
    saved_at = now.strftime("%Y-%m-%d %H:%M:%S")
    now_ms = int(now.timestamp() * 1000)
    suffix = base36(now_ms).upper()
    session_id = f"AUTO{suffix}001"
    source_file_id = f"AUTOSF-{suffix}"
    upload_id = f"AUTOUP-{suffix}"
    session_code = args.session or f"AUTO-{now:%Y%m%d-%H%M%S}"
    dedupe_key = "|".join([args.company, args.project, args.vehicle, session_code])

    channels: list[LiveChannel] = []
    by_name: dict[str, LiveChannel] = {}
    channel_names: list[str] = []
    raw_batch: list[tuple] = []
    stat = {"chunks": 0, "bytes": 0, "lines": 0, "accepted": 0, "flushes": 0}
    parsed_dirty_slot = [0]
    line_no = 0
    generated_t = 0.0
    step = 1.0 / args.rate if args.rate > 0 else 1.0
    buffer_text = ""
    deadline = time.time() + args.duration
    last_flush = time.time()

    def get_channel(name: str) -> LiveChannel:
        name = name.strip()
        if name not in by_name:
            clean_name = name.split("(")[0].split("（")[0].strip() or name
            unit = ""
            m = name.replace("（", "(").replace("）", ")")
            if "(" in m and m.endswith(")"):
                unit = m[m.index("(") + 1 : -1]
            ch = LiveChannel(clean_name, unit, ROOT_COLORS[len(channels) % len(ROOT_COLORS)])
            channels.append(ch)
            by_name[clean_name] = ch
            return ch
        return by_name[name]

    conn = sqlite3.connect(args.db)
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        conn.execute(
            """INSERT INTO sessions(
                id,name,auto,dedupe_key,saved_at,saved_ms,first_saved_ms,
                company,project,vehicle,configuration,session_code,source,data_mode,
                channel_count,samples,format,compressed,raw_bytes,stored_bytes,uploaded
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                session_id, f"自动数据流 · {session_code}", 1, dedupe_key,
                saved_at, now_ms, now_ms, args.company, args.project, args.vehicle,
                args.configuration, session_code, args.source,
                "自动存原文 → 自动清洗 → 定时自动入库", 0, 0, None, 0, 0, 0, 1,
            ),
        )
        conn.execute(
            """INSERT INTO source_files(
                id,session_id,file_name,file_path,file_size,sha256,imported_at,
                protocol,line_count,parsed_line_count,note
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
            (
                source_file_id, session_id,
                f"TCP {args.mode} {args.host}:{args.port}", f"tcp://{args.host}:{args.port}",
                0, "-", saved_at, "auto-clean-stream", 0, 0,
                "自动数据流：原文逐行写 raw_messages，不依赖 txt 文件",
            ),
        )
        conn.commit()

        db_channel_ids: dict[str, int] = {}

        def flush() -> None:
            """把攒下的原文和采样自动写入数据库。"""
            nonlocal raw_batch
            if not raw_batch and not channels:
                return
            if not db_channel_ids:
                for idx, ch in enumerate(channels):
                    cur = conn.execute(
                        """INSERT INTO channels(
                            session_id,channel_index,name,unit,color,sample_count,
                            sample_rate_hz,min_value,max_value,mean_value
                        ) VALUES (?,?,?,?,?,?,?,?,?,?)""",
                        (session_id, idx, ch.name, ch.unit, ch.color, len(ch.values),
                         args.rate, None, None, None),
                    )
                    db_channel_ids[ch.name] = cur.lastrowid
            if raw_batch:
                conn.executemany(
                    """INSERT INTO raw_messages(
                        session_id,source_file_id,line_no,raw_text,parsed_json
                    ) VALUES (?,?,?,?,?)""",
                    [(session_id, source_file_id, n, t, p) for n, t, p in raw_batch],
                )
            for ch in channels:
                cid = db_channel_ids.get(ch.name)
                if cid is None:
                    continue
                start = conn.execute(
                    "SELECT COUNT(*) FROM samples WHERE channel_id=?", (cid,)
                ).fetchone()[0]
                rows = [
                    (session_id, cid, start + i, t, v)
                    for i, (t, v) in enumerate(zip(ch.time, ch.values))
                ][start:]
                if rows:
                    conn.executemany(
                        """INSERT INTO samples(session_id,channel_id,sample_index,time_s,value)
                           VALUES (?,?,?,?,?)""",
                        rows,
                    )
            conn.execute(
                "UPDATE sessions SET channel_count=?, samples=? WHERE id=?",
                (len(channels), sum(len(c.values) for c in channels), session_id),
            )
            conn.commit()
            raw_batch = []
            stat["flushes"] += 1

        while time.time() < deadline:
            try:
                chunk = sock.recv(4096)
            except socket.timeout:
                if time.time() - last_flush >= args.flush_seconds:
                    flush()
                    last_flush = time.time()
                continue
            if not chunk:
                break
            stat["chunks"] += 1
            stat["bytes"] += len(chunk)
            buffer_text += chunk.decode("utf-8", errors="replace")

            while "\n" in buffer_text:
                line, buffer_text = buffer_text.split("\n", 1)
                line = line.rstrip("\r")
                if not line.strip():
                    continue
                line_no += 1
                # 演示用：每 40 行注入一条脏报文（NaN / 尖峰），让在线清洗有真实剔除证据
                if args.inject_dirty and line_no % 40 == 0 and parsed_dirty_slot[0] < 3:
                    if parsed_dirty_slot[0] == 0:
                        dirty = line.split(",")
                        dirty[1] = "NaN"
                        line = ",".join(dirty)
                    elif parsed_dirty_slot[0] == 1:
                        dirty = line.split(",")
                        dirty[1] = "9999"
                        line = ",".join(dirty)
                    else:
                        line = line  # 第三条用重复时间，由发送端同帧重复触发
                    parsed_dirty_slot[0] += 1
                parsed = parse_line(
                    line, args.protocol, args.delimiter, args.first_col_time, channel_names
                )
                raw_batch.append((
                    line_no, line,
                    json.dumps(parsed, ensure_ascii=False) if parsed else None,
                ))
                stat["lines"] += 1
                if not parsed:
                    continue
                if "header" in parsed:
                    header_channels = [get_channel(n) for n in parsed["header"]]
                    channel_names = [c.name for c in header_channels]
                    continue

                t = parsed.get("time")
                t = float(t) if t is not None else generated_t
                generated_t = t + step if parsed.get("time") is None else float(t)

                if "named" in parsed:
                    pairs = list(parsed["named"].items())
                elif "values" in parsed:
                    offset = parsed.get("value_offset", 0)
                    pairs = []
                    for i, v in enumerate(parsed["values"]):
                        idx = i + offset
                        name = channel_names[idx] if idx < len(channel_names) else f"CH{idx+1}"
                        pairs.append((name, v))
                else:
                    pairs = []
                for name, v in pairs:
                    ch = get_channel(name)
                    if ch.accept(t, float(v), args.sigma):
                        stat["accepted"] += 1

            if time.time() - last_flush >= args.flush_seconds:
                flush()
                last_flush = time.time()

        sock.close()
        if sim_thread:
            sim_thread.join(timeout=2)
        flush()
    finally:
        try:
            conn.close()
        except Exception:
            pass

    valid = [c for c in channels if c.values]
    if not valid:
        raise SystemExit("自动流结束但没有有效数据，请检查设备地址、端口或协议")

    packed = encode_evz2([
        {"name": c.name, "unit": c.unit, "color": c.color, "time": c.time, "values": c.values}
        for c in valid
    ])
    payload = packed["bytes"]
    args.bin_dir.mkdir(parents=True, exist_ok=True)
    bin_path = args.bin_dir / f"{session_code}.bin"
    bin_path.write_bytes(payload)

    # 清洗后的宽表 CSV（time + 各通道），与 bin 双份产出，方便分析员直接看/画图
    csv_path = args.bin_dir / f"{session_code}.csv"
    max_len = max(len(c.time) for c in valid)
    with csv_path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        header = ["time"]
        for c in valid:
            header.append(f"{c.name}({c.unit})" if c.unit else c.name)
        writer.writerow(header)
        for i in range(max_len):
            row = [f"{valid[0].time[i]:.6f}" if i < len(valid[0].time) else ""]
            for c in valid:
                row.append(f"{c.values[i]:.6f}" if i < len(c.values) else "")
            writer.writerow(row)

    report = {
        "session": session_code,
        "mode": "自动数据流：边收边存 → 边收边清洗 → 定时自动入库",
        "created_at": saved_at,
        "protocol": args.protocol,
        "rules": {
            "sigma": args.sigma,
            "flush_seconds": args.flush_seconds,
            "rate_hz": args.rate,
            "note": "在线清洗：无效值 / 重复时间 / 滚动 3σ；原文逐行保留",
        },
        "stream": stat,
        "channels": [
            {
                "name": c.name,
                "before": c.invalid + c.duplicate + c.outlier + len(c.values),
                "after": len(c.values),
                "removed_invalid": c.invalid,
                "removed_duplicate": c.duplicate,
                "removed_outlier": c.outlier,
            }
            for c in valid
        ],
        "quality_score": 100 if not any(
            c.invalid + c.duplicate + c.outlier for c in valid
        ) else 90,
        "bin_path": str(bin_path),
        "csv_path": str(csv_path),
    }
    report_path = args.bin_dir / f"{session_code}.clean.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    conn = sqlite3.connect(args.db)
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute(
            """UPDATE sessions SET format=?,compressed=?,raw_bytes=?,stored_bytes=?,
               channel_count=?,samples=? WHERE id=?""",
            (packed["format"], 1 if packed["compressed"] else 0,
             packed["raw_bytes"], packed["stored_bytes"],
             len(valid), sum(len(c.values) for c in valid), session_id),
        )
        conn.execute(
            """INSERT INTO blobs(id,format,compressed,raw_bytes,stored_bytes,bytes)
               VALUES (?,?,?,?,?,?)""",
            (session_id, packed["format"], 1 if packed["compressed"] else 0,
             packed["raw_bytes"], packed["stored_bytes"], sqlite3.Binary(payload)),
        )
        conn.execute(
            """INSERT INTO clean_reports(
                id,session_id,source_txt,bin_path,bin_sha256,created_at,
                rules_json,report_json,quality_score,note
            ) VALUES (?,?,?,?,?,?,?,?,?,?)""",
            (f"AUTOCLEAN-{suffix}", session_id,
             f"TCP {args.mode} {args.host}:{args.port} 自动数据流",
             str(bin_path.resolve()), hashlib.sha256(payload).hexdigest(), saved_at,
             json.dumps(report["rules"], ensure_ascii=False),
             json.dumps(report, ensure_ascii=False), report["quality_score"],
             "自动存原文 → 自动清洗 → 自动入库，全程无需人工干预"),
        )
        conn.execute(
            """INSERT INTO uploads(id,session_id,uploaded_at,target,status,rows,bytes,note)
               VALUES (?,?,?,?,?,?,?,?)""",
            (upload_id, session_id, saved_at, "本地 SQLite：database/eesix.db",
             "success", sum(len(c.values) for c in valid), len(payload),
             f"自动入库：{bin_path.name}"),
        )
        conn.execute(
            "UPDATE source_files SET line_count=?,parsed_line_count=? WHERE id=?",
            (stat["lines"], stat["accepted"], source_file_id),
        )
        conn.commit()
    finally:
        conn.close()

    print(f"自动流完成：{stat['lines']} 行原文 → {stat['accepted']} 个干净采样")
    print(f"  自动落盘：raw_messages（{stat['lines']} 行）+ source_files")
    print(f"  自动清洗：无效 {sum(c.invalid for c in channels)} / "
          f"重复 {sum(c.duplicate for c in channels)} / "
          f"异常 {sum(c.outlier for c in channels)}")
    print(f"  自动入库：flush {stat['flushes']} 次，samples + blobs + clean_reports + uploads")
    print(f"  bin：{bin_path.name}（{len(payload)} B，EVZ2）")
    print(f"  CSV：{csv_path.name}（{max_len} 行，清洗后宽表）")
    print(f"  报告：{report_path.name}")
    print(f"  会话：{session_code}（id={session_id}）")

    # 自动生成分析员交接包：库快照 + 数据字典 + 取数工具
    if not args.no_share:
        share_script = Path(__file__).with_name("share_for_analyst.py")
        if share_script.is_file():
            r = subprocess.run(
                [sys.executable, str(share_script), "--db", str(args.db)],
                capture_output=True, text=True,
            )
            if r.returncode == 0:
                print("  交接包：database/share/（分析员直接查看）")
            else:
                print("  交接包生成失败：", (r.stderr or r.stdout).strip()[:160])


ROOT_COLORS = ["--trace-1", "--trace-2", "--trace-3", "--trace-4"]


def main() -> None:
    parser = argparse.ArgumentParser(description="自动清洗数据流：边收边存 → 清洗 → 自动入库")
    parser.add_argument("--mode", choices=["client", "server"], default="client")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=9110)
    parser.add_argument("--sim", action="store_true")
    parser.add_argument("--duration", type=float, default=10.0)
    parser.add_argument("--flush-seconds", type=float, default=2.0)
    parser.add_argument("--protocol", choices=["auto", "csv", "kv", "json"], default="auto")
    parser.add_argument("--delimiter", default=",")
    parser.add_argument("--first-col-time", action="store_true")
    parser.add_argument("--rate", type=float, default=50.0)
    parser.add_argument("--sigma", type=float, default=5.0)
    parser.add_argument("--inject-dirty", action="store_true", help="演示：注入 NaN/尖峰脏报文，展示清洗剔除")
    parser.add_argument("--no-share", action="store_true", help="不生成分析员交接包")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--bin-dir", type=Path, default=DEFAULT_BIN_DIR)
    parser.add_argument("--session", default="")
    parser.add_argument("--company", default=FIELDS["company"])
    parser.add_argument("--project", default=FIELDS["project"])
    parser.add_argument("--vehicle", default=FIELDS["vehicle"])
    parser.add_argument("--configuration", default=FIELDS["configuration"])
    parser.add_argument("--source", default="tcp")
    args = parser.parse_args()
    if args.sim and args.mode != "client":
        parser.error("--sim 只能用于客户端模式")
    try:
        run(args)
    except KeyboardInterrupt:
        print("\n自动流已手动停止")


if __name__ == "__main__":
    main()

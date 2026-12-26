#!/usr/bin/env python3
"""WiFi/TCP 字节流 → 拆包 → 解析 → 清洗 → EVZ2 bin → 入库。

关键区别：数据不是现成 txt，而是 socket 里持续到达的字节流。
- 主进程按 \\n 拆包，粘包一次多条、半包留到下一包拼接（对应 electron/main.js handleTcpData）
- 首行表头建通道，后续行按 CSV / 键值对 / JSON 解析成通道数值
- 采集结束后清洗 → 打包 bin → 上传本地数据库

用法：
  # 一键演示：内置模拟设备 + 接收流 + 清洗 + 打包 + 入库
  python scripts/tcp_stream_to_db.py --sim --duration 6

  # 连真实设备（TCP 客户端）
  python scripts/tcp_stream_to_db.py --host 192.168.1.50 --port 9000 --duration 10

  # 作为 TCP 服务端等设备连入
  python scripts/tcp_stream_to_db.py --mode server --port 9000 --duration 10

  # 设备把时间放在第一列时
  python scripts/tcp_stream_to_db.py --sim --first-col-time --rate 50
"""

from __future__ import annotations

import argparse
import json
import math
import socket
import sys
import threading
import time
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parent))

from build_local_db import FIELDS, base36, encode_evz2, stats_of  # noqa: E402
from import_txt_to_db import detect_protocol, ensure_channel, parse_line  # noqa: E402
from wifi_stream_to_db import (  # noqa: E402
    clean_channel,
    decode_evz2,
    import_payload_to_db,
)

SIM_HEADER = (
    "横滚角,俯仰角,偏航角,加速度X,加速度Y,加速度Z,角速度X,角速度Y,角速度Z,IMU温度"
)


def sim_frame(t: float) -> str:
    """与 electron/main.js simImuFrame() 完全一致。"""
    roll = 12 * math.sin(t * 0.73) + 3.5 * math.sin(t * 2.1)
    pitch = 8 * math.sin(t * 1.04 + 1.4) + 2 * math.sin(t * 3.5)
    yaw = 180 + 40 * math.sin(t * 0.31)
    ax = 0.18 * math.sin(t * 1.3)
    ay = 0.12 * math.cos(t * 1.1)
    az = 1 + 0.06 * math.sin(t * 2.2)
    gx = 24 * math.sin(t * 1.7)
    gy = 16 * math.cos(t * 1.4 + 0.6)
    gz = 9 * math.sin(t * 0.9 + 1.2)
    temp = 36 + 1.8 * math.sin(t * 0.08)
    values = [roll, pitch, yaw, ax, ay, az, gx, gy, gz, temp]
    return ",".join(
        v.toFixed(2) if hasattr(v, "toFixed") else f"{v:.2f}" if i < 3
        else f"{v:.3f}" if i < 6 else f"{v:.1f}"
        for i, v in enumerate(values)
    )


def start_sim_device(port: int, duration: float) -> threading.Thread:
    """内置模拟 WiFi 设备：先发表头，再按 50Hz 发帧。

    故意制造粘包（一次发两帧）和半包（一帧拆两次发），
    让接收端的拆包逻辑有真实证据可查。
    """

    def server_loop() -> None:
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind(("127.0.0.1", port))
        server.listen(1)
        server.settimeout(duration + 3)
        try:
            conn, _ = server.accept()
        except socket.timeout:
            server.close()
            return
        conn.sendall((SIM_HEADER + "\n").encode("utf-8"))
        t = 0.0
        tick = 0
        deadline = time.time() + duration
        try:
            while time.time() < deadline:
                lines = []
                # 每 10 帧发两帧：制造粘包
                count = 2 if tick % 10 == 0 else 1
                for _ in range(count):
                    t += 0.02
                    lines.append(sim_frame(t))
                payload = ("\n".join(lines) + "\n").encode("utf-8")
                if tick % 13 == 0:
                    # 每 13 帧把一包拆两次：制造半包
                    cut = len(payload) // 2
                    conn.sendall(payload[:cut])
                    time.sleep(0.002)
                    conn.sendall(payload[cut:])
                else:
                    conn.sendall(payload)
                tick += 1
                time.sleep(0.02)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            try:
                conn.close()
            finally:
                server.close()

    thread = threading.Thread(target=server_loop, daemon=True)
    thread.start()
    return thread


def receive_stream(
    sock: socket.socket,
    duration: float,
    protocol: str,
    delimiter: str,
    first_col_time: bool,
    rate: float,
) -> tuple[list[dict], list[tuple], dict]:
    """按字节流接收并拆包，边收边解析成通道。"""
    buffer_text = ""
    channels: list[dict] = []
    by_name: dict[str, dict] = {}
    channel_names: list[str] = []
    raw_records: list[tuple] = []
    stats = {
        "chunks": 0,
        "bytes_in": 0,
        "lines": 0,
        "glued_chunks": 0,
        "half_chunks": 0,
        "max_buffer_bytes": 0,
        "frame_index": 0,
    }
    step = 1.0 / rate if rate > 0 else 1.0
    deadline = time.time() + duration
    sock.settimeout(0.5)
    line_no = 0

    while time.time() < deadline:
        try:
            chunk = sock.recv(4096)
        except socket.timeout:
            continue
        if not chunk:
            break
        stats["chunks"] += 1
        stats["bytes_in"] += len(chunk)
        text = chunk.decode("utf-8", errors="replace")
        buffer_text += text
        stats["max_buffer_bytes"] = max(
            stats["max_buffer_bytes"], len(buffer_text.encode("utf-8"))
        )

        if text.count("\n") >= 2:
            stats["glued_chunks"] += 1
        if not text.endswith("\n"):
            stats["half_chunks"] += 1

        while "\n" in buffer_text:
            line, buffer_text = buffer_text.split("\n", 1)
            line = line.rstrip("\r")
            if not line.strip():
                continue
            line_no += 1
            parsed = parse_line(
                line, protocol, delimiter, first_col_time, channel_names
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
                    ensure_channel(name, channels, by_name)
                    for name in parsed["header"]
                ]
                channel_names = [ch["name"] for ch in header_channels]
                continue

            t = parsed.get("time")
            if t is not None:
                t = float(t)
            else:
                t = stats["frame_index"] * step
                stats["frame_index"] += 1

            if "named" in parsed:
                for name, value in parsed["named"].items():
                    ch = ensure_channel(name, channels, by_name)
                    ch["time"].append(t)
                    ch["values"].append(float(value))
            elif "values" in parsed:
                offset = parsed.get("value_offset", 0)
                for i, value in enumerate(parsed["values"]):
                    idx = i + offset
                    name = (
                        channel_names[idx]
                        if idx < len(channel_names)
                        else f"CH{idx + 1}"
                    )
                    ch = ensure_channel(name, channels, by_name)
                    ch["time"].append(t)
                    ch["values"].append(float(value))

            stats["lines"] += 1

    return channels, raw_records, stats


def connect_stream(args: argparse.Namespace) -> socket.socket:
    if args.mode == "client":
        sock = socket.create_connection((args.host, args.port), timeout=5)
    else:
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind((args.host, args.port))
        server.listen(1)
        server.settimeout(args.duration + 10)
        sock, _ = server.accept()
        server.close()
    return sock


def run() -> None:
    parser = argparse.ArgumentParser(description="WiFi/TCP 字节流 → 清洗 → bin → 入库")
    parser.add_argument("--mode", choices=["client", "server"], default="client")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=9100)
    parser.add_argument("--sim", action="store_true", help="启动内置模拟设备（客户端模式）")
    parser.add_argument("--duration", type=float, default=6.0, help="采集秒数")
    parser.add_argument("--protocol", choices=["auto", "csv", "kv", "json"], default="auto")
    parser.add_argument("--delimiter", default=",")
    parser.add_argument("--first-col-time", action="store_true", help="第一列是时间轴")
    parser.add_argument("--rate", type=float, default=50.0, help="无时间列时的采样率，默认 50Hz")
    parser.add_argument("--sigma", type=float, default=3.0)
    parser.add_argument("--gap-ratio", type=float, default=6.0)
    parser.add_argument("--db", type=Path, default=ROOT / "database" / "eesix.db")
    parser.add_argument("--bin-dir", type=Path, default=ROOT / "database" / "bins")
    parser.add_argument("--session", default="")
    parser.add_argument("--name", default="")
    parser.add_argument("--source", default="tcp")
    parser.add_argument("--company", default=FIELDS["company"])
    parser.add_argument("--project", default=FIELDS["project"])
    parser.add_argument("--vehicle", default=FIELDS["vehicle"])
    parser.add_argument("--configuration", default=FIELDS["configuration"])
    args = parser.parse_args()

    if args.sim and args.mode != "client":
        parser.error("--sim 只能用于客户端模式")

    sim_thread = None
    if args.sim:
        print(f"启动内置模拟设备：127.0.0.1:{args.port}")
        sim_thread = start_sim_device(args.port, args.duration)
        time.sleep(0.2)

    print(f"连接 TCP 流：{args.mode} {args.host}:{args.port}，采集 {args.duration}s")
    sock = connect_stream(args)
    try:
        raw_channels, raw_records, stats = receive_stream(
            sock,
            args.duration,
            args.protocol,
            args.delimiter.replace("\\t", "\t"),
            args.first_col_time,
            args.rate,
        )
    finally:
        sock.close()

    if args.sim and sim_thread:
        sim_thread.join(timeout=2)

    print(
        "拆包统计：recv {chunks} 次 / {bytes_in} B / {lines} 行；"
        "粘包 {glued_chunks} 次 / 半包 {half_chunks} 次 / 最大缓存 {max_buffer_bytes} B".format(
            **stats
        )
    )
    if not raw_channels or not any(ch["values"] for ch in raw_channels):
        raise SystemExit("没有收到可用数据，请检查设备地址、端口或协议设置")

    cleaned_channels = []
    channel_reports = []
    for ch in raw_channels:
        if not ch["values"]:
            continue
        cleaned, report = clean_channel(ch, args.sigma, args.gap_ratio)
        cleaned_channels.append(cleaned)
        channel_reports.append(report)

    if not cleaned_channels:
        raise RuntimeError("没有可清洗的数据通道")

    packed = encode_evz2(cleaned_channels)
    payload = packed["bytes"]

    now = datetime.now()
    saved_at = now.strftime("%Y-%m-%d %H:%M:%S")
    now_ms = int(now.timestamp() * 1000)
    suffix = base36(now_ms).upper()
    session_code = args.session or f"STREAM-{now:%Y%m%d-%H%M%S}"
    session_id = f"S{suffix}001"

    args.bin_dir.mkdir(parents=True, exist_ok=True)
    bin_path = args.bin_dir / f"{session_code}.bin"
    bin_path.write_bytes(payload)
    decoded, _header = decode_evz2(payload)
    if len(decoded) != len(cleaned_channels):
        raise RuntimeError("bin 回读校验失败：通道数不一致")

    quality_score = (
        sum(item["score"] for item in channel_reports) // len(channel_reports)
        if channel_reports else 0
    )
    report = {
        "session": session_code,
        "source_txt": f"TCP {args.mode} {args.host}:{args.port} 实时字节流",
        "created_at": saved_at,
        "protocol": detect_protocol([r[1] for r in raw_records], args.protocol),
        "rules": {
            "sigma": args.sigma,
            "gap_ratio": args.gap_ratio,
            "rate_hz": args.rate,
            "first_col_time": args.first_col_time,
            "note": "无效值剔除 / 时间排序去重 / 3σ 异常剔除 / 缺口抖动削顶检测",
        },
        "stream": stats,
        "quality_score": quality_score,
        "quality_grade": (
            "优" if quality_score >= 90 else "良" if quality_score >= 75
            else "中" if quality_score >= 60 else "差"
        ),
        "channels": channel_reports,
        "bin_path": str(bin_path),
    }
    report_path = args.bin_dir / f"{session_code}.clean.json"
    report_path.write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    print(f"清洗完成：{len(cleaned_channels)} 通道，质量分 {quality_score}（{report['quality_grade']}）")
    for item in channel_reports:
        print(
            f"  {item['name']}：{item['before']} → {item['after']} 点，"
            f"无效 {item['removed_invalid']} / 重复 {item['removed_duplicate']} / "
            f"异常 {item['removed_outlier']}，评分 {item['score']}"
        )
    print(f"bin 文件：{bin_path}（{len(payload)} B，EVZ2）")
    print(f"清洗报告：{report_path}")

    import_payload_to_db(
        payload,
        decoded,
        {},
        packed,
        raw_records,
        report,
        report["source_txt"],
        args,
        session_id,
        session_code,
        saved_at,
        now_ms,
    )
    print(f"已上传数据库：{args.db}")
    print(
        f"  会话={session_code}（id={session_id}）/ 通道={len(decoded)} / "
        f"采样={sum(len(c['values']) for c in decoded)}"
    )


def main() -> None:
    try:
        run()
    except KeyboardInterrupt:
        print("\n已手动停止采集")


if __name__ == "__main__":
    main()

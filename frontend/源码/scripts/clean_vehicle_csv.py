"""Clean an EESIX capture, import it into SQLite, and archive it beside the source."""

import argparse
import csv
from datetime import datetime
import json
import math
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from uuid import uuid4

from auto_clean_stream import LiveChannel
from build_local_db import SCHEMA_SQL


ROOT = Path(__file__).resolve().parents[1]


def captures(directory):
    return [file for file in directory.glob("实时数据-*.csv") if file.is_file()]


def resolve_capture(args):
    root = args.vehicle_root.resolve()
    if args.csv:
        source = args.csv.resolve(strict=True)
    else:
        if args.vehicle_dir:
            directory = (root / args.vehicle_dir).resolve(strict=True)
            if directory.parent != root or not directory.is_dir():
                raise ValueError("车辆文件夹必须位于车辆信息目录下")
        else:
            directories = [d for d in root.iterdir() if d.is_dir() and not d.name.startswith(".")]
            if len(directories) != 1:
                raise ValueError("无法唯一确定车辆，请传入原始 CSV 或使用 --vehicle-dir 指定车辆文件夹")
            directory = directories[0]
        candidates = captures(directory)
        if not candidates:
            raise ValueError("该车辆没有已保存的实时数据 CSV")
        source = max(candidates, key=lambda p: (p.stat().st_mtime_ns, p.name)).resolve(strict=True)
    if source.parent.parent != root or not source.name.startswith("实时数据-") or source.suffix.lower() != ".csv":
        raise ValueError("请选择车辆信息目录下某辆车的原始实时数据 CSV")
    return source


def number(text):
    try:
        return float(text)
    except (ValueError, TypeError):
        return math.nan


def clean(source, output, import_file, sigma):
    snapshots = source.stat()
    rows_kept = 0
    invalid_time = 0
    duplicate_time = 0
    last_time = -math.inf
    with source.open(encoding="utf-8-sig", newline="") as incoming, \
         output.open("w", encoding="utf-8-sig", newline="") as outgoing, \
         import_file.open("w", encoding="utf-8") as normalized:
        reader = csv.reader(incoming, strict=True)
        header = next(reader, [])
        if len(header) < 2 or header[0].strip().lower() not in {"time", "时间"}:
            raise ValueError("CSV 首列必须是时间，后面至少需要一个传感器通道")
        names = [name.strip() for name in header[1:]]
        if not all(names) or len(set(names)) != len(names):
            raise ValueError("CSV 的通道名为空或重复")
        channels = [LiveChannel(name, "", "") for name in names]
        writer = csv.writer(outgoing)
        writer.writerow(header)
        for row in reader:
            if not row:
                continue
            if len(row) != len(header):
                raise ValueError(f"CSV 第 {reader.line_num} 行列数异常，请先结束并保存采集")
            timestamp = number(row[0])
            if not math.isfinite(timestamp):
                invalid_time += 1
                continue
            if timestamp <= last_time:
                duplicate_time += 1
                continue
            last_time = timestamp
            kept = {}
            for channel, cell in zip(channels, row[1:]):
                value = number(cell)
                if channel.accept(timestamp, value, sigma):
                    kept[channel.name] = value
                    # 入库按行写入，清洗器只需保留滚动窗口和计数。
                    channel.time.clear()
                    channel.values.clear()
            if kept:
                writer.writerow([row[0], *(kept.get(name, "") for name in names)])
                normalized.write(json.dumps({"time": timestamp, **kept}, ensure_ascii=False) + "\n")
                rows_kept += 1
    final = source.stat()
    if (snapshots.st_size, snapshots.st_mtime_ns) != (final.st_size, final.st_mtime_ns):
        raise ValueError("原始 CSV 仍在变化，请结束并保存采集后重试")
    if not rows_kept:
        raise ValueError("清洗后没有有效采样")
    return {
        "源文件": source.name, "清洗后行数": rows_kept, "无效时间行": invalid_time,
        "重复或倒序时间行": duplicate_time, "异常筛选倍数": sigma,
        "各通道": {ch.name: {"无效": ch.invalid, "异常": ch.outlier} for ch in channels},
    }


def run_script(script, *args):
    subprocess.run([sys.executable, str(Path(__file__).with_name(script)), *map(str, args)], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--csv", type=Path, help="指定车辆文件夹里的原始实时数据 CSV")
    selection.add_argument("--vehicle-dir", help="车辆文件夹名称，处理其中最近保存的原始 CSV")
    parser.add_argument("--vehicle-root", type=Path, default=ROOT / "车辆信息")
    parser.add_argument("--db", type=Path, default=ROOT / "database" / "eesix.db")
    parser.add_argument("--sigma", type=float, default=5.0)
    args = parser.parse_args()
    if not math.isfinite(args.sigma) or args.sigma <= 0:
        parser.error("--sigma 必须是有限正数")
    try:
        source = resolve_capture(args)
        run_id = datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + uuid4().hex[:8]
        args.db.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".清洗处理中-", dir=source.parent) as folder:
            staged = Path(folder)
            clean_csv = staged / "cleaned.csv"
            import_file = staged / "cleaned.jsonl"
            report = clean(source, clean_csv, import_file, args.sigma)
            filename = f"清洗后-去无效与重复时间-筛异常-{report['清洗后行数']}行-{run_id}.csv"
            with sqlite3.connect(args.db) as database:
                if not database.execute("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").fetchone():
                    database.executescript(SCHEMA_SQL)
            run_script("import_txt_to_db.py", import_file, "--protocol", "json", "--db", args.db,
                       "--vehicle", source.parent.name, "--session", f"CLEAN-{run_id}",
                       "--name", filename, "--source", "vehicle-csv")
            handoff = args.db.parent / "share" / run_id
            run_script("share_for_analyst.py", "--db", args.db, "--out", handoff)
            report["清洗文件"] = filename
            (handoff / "车辆清洗简报.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
            target = source.with_name(filename)
            clean_csv.rename(target)
            print(f"清洗数据已归档：{target}")
            print(f"分析员交接包：{handoff}")
    except (OSError, ValueError, csv.Error, sqlite3.Error, subprocess.CalledProcessError) as exc:
        parser.exit(1, f"清洗与打包失败：{exc}\n")


if __name__ == "__main__":
    main()


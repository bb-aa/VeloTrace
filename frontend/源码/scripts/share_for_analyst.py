#!/usr/bin/env python3
"""生成"分析员交接包"：把本地库快照 + 数据字典 + 取数工具打到一个目录。

分工边界：上位机负责建库、写入、导出快照；分析员拿到交接包后取数分析、
生成报告回传。本脚本只做"交付数据和说明"，不做任何分析。

生成内容（默认 database/share/）：
  eesix.db              —— 用 SQLite backup API 做的一致性快照
  data_dictionary.json  —— 表结构、字段含义、推荐查询
  sample_query.sql      —— 可直接执行的 SQL 示例
  analyst_read.py       —— 分析员取数脚本（只依赖标准库）
  MANIFEST.json         —— 快照时间、SHA256、记录数

用法：
  python scripts/share_for_analyst.py
  python scripts/share_for_analyst.py --out D:/shared/eesix
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sqlite3
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "database" / "eesix.db"
DEFAULT_OUT = ROOT / "database" / "share"

DATA_DICTIONARY = {
    "项目": "车辆测试与工程分析 · 上位机本地库",
    "数据库": "SQLite 单文件 eesix.db（可整体拷贝）",
    "分工": "上位机（任务三）建库/写入/数据清洗/导出快照；分析员（任务四）只取清洗后的数据分析并生成报告，不再清洗",
    "规则": [
        "上位机负责写，分析员只读快照，避免两端同时写同一文件",
        "需要更新数据时重新运行本脚本生成新快照",
        "bin 在 blobs.bytes，解压后是 EVZ2 列式压缩格式",
        "samples 是长表（每通道每行），wide CSV 由 analyst_read.py 生成",
    ],
    "表": {
        "sessions": {
            "说明": "一次采集/导入会话的元信息，先查这里拿 session_id",
            "字段": {
                "id": "会话主键，其他表都用它关联",
                "session_code": "会话编号，如 STREAM-20261218-134408",
                "source": "数据来源：tcp / simulated / imported",
                "data_mode": "数据模式说明",
                "channel_count": "通道数",
                "samples": "采样点总数",
                "saved_at": "入库时间",
                "uploaded": "是否已上传",
            },
        },
        "channels": {
            "说明": "会话内每个通道的定义与统计",
            "字段": {
                "session_id": "关联 sessions.id",
                "channel_index": "通道顺序，绘图按它排",
                "name": "通道名，如 俯仰角",
                "unit": "单位，如 ° / mm",
                "sample_rate_hz": "采样率",
                "min_value": "最小值",
                "max_value": "最大值",
                "mean_value": "均值",
            },
        },
        "samples": {
            "说明": "逐点采样值（长表）。分析前通常转成宽表或矩阵",
            "字段": {
                "session_id": "关联 sessions.id",
                "channel_id": "关联 channels.id",
                "sample_index": "通道内序号，从 0 开始",
                "time_s": "时间轴（秒）",
                "value": "数值",
            },
        },
        "blobs": {
            "说明": "EVZ2 压缩波形字节，与磁盘 .bin 文件完全一致",
            "字段": {
                "id": "等于 sessions.id",
                "format": "EVZ2",
                "compressed": "是否 gzip 压缩",
                "raw_bytes": "压缩前字节",
                "stored_bytes": "压缩后字节",
                "bytes": "二进制波形",
            },
        },
        "clean_reports": {
            "说明": "上位机（任务三）完成的清洗报告：质量分、拆包统计、剔除统计",
            "字段": {
                "session_id": "关联 sessions.id",
                "quality_score": "质量分 0-100",
                "report_json": "各通道清洗明细 + stream 拆包统计",
                "rules_json": "清洗规则参数",
            },
        },
        "reports": {
            "说明": "分析员回传的报告记录（由任务四写入）",
            "字段": {
                "session_id": "关联 sessions.id",
                "source": "报告来源，如 AI 分析（任务四）",
                "status": "报告状态",
            },
        },
        "report_sections": {
            "说明": "报告正文分段，按 section_order 排序",
            "字段": {
                "report_id": "关联 reports.id",
                "section_order": "段落顺序",
                "title": "段标题",
                "content": "段内容",
            },
        },
        "raw_messages": {
            "说明": "原始报文逐行文本，用于追溯和核对",
            "字段": {
                "line_no": "行号",
                "raw_text": "原文",
                "parsed_json": "解析结果 JSON",
            },
        },
        "uploads": {
            "说明": "上位机上传记录，rows 为采样行数，bytes 为 bin 字节数",
            "字段": {
                "session_id": "关联 sessions.id",
                "rows": "采样行数",
                "bytes": "bin 字节数",
                "status": "success 表示已入库",
            },
        },
    },
    "推荐查询": [
        "列出会话：SELECT session_code, channel_count, samples FROM sessions ORDER BY rowid",
        "取某会话通道：SELECT name, unit, sample_count FROM channels WHERE session_id=? ORDER BY channel_index",
        "取某通道数据：SELECT time_s, value FROM samples WHERE session_id=? AND channel_id=? ORDER BY sample_index",
        "取清洗报告：SELECT quality_score, report_json FROM clean_reports WHERE session_id=?",
        "取 bin：SELECT bytes FROM blobs WHERE id=?",
    ],
}

SAMPLE_SQL = """-- 分析员取数示例（把 ? 换成实际 session_id）
-- 1. 先看有哪些会话
SELECT session_code, source, data_mode, channel_count, samples, saved_at
FROM sessions ORDER BY rowid;

-- 2. 某会话的通道清单
SELECT id, channel_index, name, unit, sample_rate_hz, min_value, max_value, mean_value
FROM channels WHERE session_id = ? ORDER BY channel_index;

-- 3. 某通道的时间序列（传 channels.id）
SELECT sample_index, time_s, value
FROM samples WHERE session_id = ? AND channel_id = ? ORDER BY sample_index;

-- 4. 上位机完成的数据清洗报告：质量分与拆包统计
SELECT quality_score, report_json FROM clean_reports WHERE session_id = ?;

-- 5. 取出 EVZ2 压缩波形（analyst_read.py 可解码）
SELECT id, format, stored_bytes, bytes FROM blobs WHERE id = ?;
"""

ANALYST_READ = r'''#!/usr/bin/env python3
"""分析员取数工具：只依赖 Python 标准库。

用法：
  python analyst_read.py --list
  python analyst_read.py --session STREAM-20261218-134408 --out ./out
"""

from __future__ import annotations

import argparse
import csv
import gzip
import json
import sqlite3
import struct
from pathlib import Path

MAGIC_V2 = 0x45565A32


def list_sessions(conn):
    for row in conn.execute(
        "SELECT session_code, id, channel_count, samples, saved_at FROM sessions ORDER BY rowid"
    ):
        print(f"{row[0]:<26} id={row[1]}  通道={row[2]}  采样={row[3]}  入库={row[4]}")


def decode_evz2(payload: bytes):
    raw = gzip.decompress(payload) if payload[:2] == b"\x1f\x8b" else payload
    magic, header_len = struct.unpack_from("<II", raw, 0)
    if magic != MAGIC_V2:
        raise RuntimeError(f"EVZ2 魔数错误：{magic:#x}")
    header = json.loads(raw[8:8 + header_len].decode("utf-8"))
    offset = 8 + header_len
    out = []
    for info in header["channels"]:
        n, _ = struct.unpack_from("<II", raw, offset)
        offset += 8
        if info.get("step"):
            times = [header["t0"] + info.get("start", 0) + i * info["step"] for i in range(n)]
        else:
            times = list(struct.unpack_from(f"<{n}d", raw, offset))
            offset += n * 8
        values = list(struct.unpack_from(f"<{n}f", raw, offset))
        offset += n * 4
        out.append({"name": info["name"], "unit": info.get("unit", ""), "time": times, "values": values})
    return out


def export_session(conn, code: str, out: Path):
    row = conn.execute("SELECT id, session_code FROM sessions WHERE session_code=? OR id=?", (code, code)).fetchone()
    if not row:
        raise SystemExit(f"找不到会话：{code}")
    sid, name = row
    out.mkdir(parents=True, exist_ok=True)

    channels = conn.execute(
        "SELECT id, name, unit FROM channels WHERE session_id=? ORDER BY channel_index", (sid,)
    ).fetchall()
    headers = ["time_s"] + [f"{c[1]}({c[2]})" if c[2] else c[1] for c in channels]
    series = []
    for cid, cname, unit in channels:
        rows = conn.execute(
            "SELECT sample_index, time_s, value FROM samples WHERE session_id=? AND channel_id=? ORDER BY sample_index",
            (sid, cid),
        ).fetchall()
        series.append(rows)

    csv_path = out / f"{name}_wide.csv"
    n = max((len(s) for s in series), default=0)
    with csv_path.open("w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(headers)
        for i in range(n):
            time = series[0][i][1] if series and i < len(series[0]) else i * 0.01
            w.writerow([f"{time:.6f}"] + [
                f"{s[i][2]:.6f}" if i < len(s) else "" for s in series
            ])

    blob = conn.execute("SELECT bytes FROM blobs WHERE id=?", (sid,)).fetchone()
    if blob:
        bin_path = out / f"{name}.bin"
        bin_path.write_bytes(blob[0])
        decoded = decode_evz2(blob[0])
        print(f"  bin：{bin_path.name}，解码 {len(decoded)} 通道 / {sum(len(c['values']) for c in decoded)} 点")

    report = conn.execute("SELECT quality_score, report_json FROM clean_reports WHERE session_id=?", (sid,)).fetchone()
    if report:
        (out / f"{name}_clean.json").write_text(report[1], encoding="utf-8")

    print(f"  宽表：{csv_path.name}（{n} 行 × {len(headers)} 列）")
    print(f"  通道：{', '.join(c[1] for c in channels)}")
    if report:
        print(f"  上位机质量分：{report[0]}")


def main():
    p = argparse.ArgumentParser(description="分析员取数工具")
    p.add_argument("--db", type=Path, default=Path(__file__).with_name("eesix.db"))
    p.add_argument("--list", action="store_true")
    p.add_argument("--session")
    p.add_argument("--out", type=Path, default=Path("analyst_out"))
    args = p.parse_args()
    conn = sqlite3.connect(args.db)
    if args.list or not args.session:
        list_sessions(conn)
        return
    export_session(conn, args.session, args.out)


if __name__ == "__main__":
    main()
'''
# 修正默认库名（保持与交接包一致）
ANALYST_READ = ANALYST_READ.replace('"eesix.db"', '"eesix.db"')


def main() -> None:
    parser = argparse.ArgumentParser(description="生成分析员交接包")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = parser.parse_args()

    if not args.db.is_file():
        parser.error(f"找不到数据库：{args.db}")
    args.out.mkdir(parents=True, exist_ok=True)

    # 用 backup API 做一致性快照，避免直接拷贝时正被写入
    snapshot = args.out / "eesix.db"
    src = sqlite3.connect(args.db)
    dst = sqlite3.connect(snapshot)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()

    (args.out / "data_dictionary.json").write_text(
        json.dumps(DATA_DICTIONARY, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (args.out / "sample_query.sql").write_text(SAMPLE_SQL, encoding="utf-8")
    (args.out / "analyst_read.py").write_text(ANALYST_READ, encoding="utf-8")

    # 云端 API 契约：只定义接口，不实现。当前状态明确写"规划中"。
    api_contract = {
        "状态": "规划中 / 接口预留（尚未实现，未申请到云端资源）",
        "说明": "本地 SQLite 交接包是当前可用的共享方式；以下接口为将来上云预留的契约。",
        "数据边界": "库内数据已由上位机（任务三）完成清洗，分析员（任务四）取到的是干净数据，直接分析出报告即可，不再重复清洗。",
        "认证": "Bearer Token（预留，未实现）",
        "接口": [
            {
                "方法": "POST",
                "路径": "/api/v1/sessions",
                "用途": "上位机上传统计信息（session_code/通道数/采样数/时间）",
                "状态": "未实现",
            },
            {
                "方法": "POST",
                "路径": "/api/v1/sessions/{id}/bin",
                "用途": "上传 EVZ2 压缩 bin + SHA256 + 清洗报告",
                "状态": "未实现",
            },
            {
                "方法": "GET",
                "路径": "/api/v1/sessions",
                "用途": "分析员拉取会话列表",
                "状态": "未实现",
            },
            {
                "方法": "GET",
                "路径": "/api/v1/sessions/{id}/channels",
                "用途": "分析员拉取通道定义",
                "状态": "未实现",
            },
            {
                "方法": "GET",
                "路径": "/api/v1/sessions/{id}/samples",
                "用途": "分析员按通道/时间范围拉取采样",
                "状态": "未实现",
            },
            {
                "方法": "POST",
                "路径": "/api/v1/sessions/{id}/report",
                "用途": "分析员回传报告，供上位机展示归档",
                "状态": "未实现",
            },
        ],
        "切换条件": "拿到云端数据库资源后，把本地 export_from_db.py / analyst_read.py 的数据源换成上述接口即可，业务逻辑不变。",
        "答辩表述": "云端同步是规划中、接口已预留；当前用本地库快照交接，不宣称已上云。",
    }
    (args.out / "api_contract.json").write_text(
        json.dumps(api_contract, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    conn = sqlite3.connect(snapshot)
    counts = {}
    for table in ("sessions", "channels", "samples", "blobs", "clean_reports", "reports", "report_sections"):
        counts[table] = conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
    sessions = conn.execute("SELECT session_code, id FROM sessions ORDER BY rowid").fetchall()
    conn.close()

    manifest = {
        "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "source_db": str(args.db),
        "snapshot": snapshot.name,
        "sha256": hashlib.sha256(snapshot.read_bytes()).hexdigest(),
        "bytes": snapshot.stat().st_size,
        "row_counts": counts,
        "sessions": [{"code": code, "id": sid} for code, sid in sessions],
        "note": "上位机只写；分析员读此快照。数据更新请重新生成本交接包。",
    }
    (args.out / "MANIFEST.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    print(f"交接包已生成：{args.out}")
    print(f"  快照 {snapshot.name}（{manifest['bytes']} B，SHA256 {manifest['sha256'][:16]}…）")
    for table, count in counts.items():
        print(f"  {table}: {count} 行")
    print("  文件：eesix.db / data_dictionary.json / sample_query.sql / analyst_read.py / api_contract.json / MANIFEST.json")
    print("  注：api_contract.json 为云端接口预留，状态=规划中，未实现")


if __name__ == "__main__":
    main()

/*
 * ePath-1.1 帧协议（接收端：EESIX ePath V1.1 上位机）
 *
 * 逆向自 EESIX.exe 内 eesix_kernel/epath.py：
 *   WIRE   = struct.Struct("<HBBII9hH4ifHH")     # 56 字节，小端
 *   SYNC   = b"U\xaa"                            # 0x55 0xAA
 *   帧类型 = 1
 *   CRC    = binascii.crc_hqx(raw[:-2], 0xFFFF)  # 覆盖前 54 字节，含 SYNC
 *            CRC 字段为 uint16 小端，位于最后 2 字节
 *
 * valid_flags（上位机按位判断通道是否有效/刷新）：
 *   bit0 IMU 有效      bit1 桥臂计数新值    bit2 位置新值
 *   bit3 桥臂有效      bit4 位置有效
 */
#pragma once

#include <stdint.h>
#include <stddef.h>

#define EPATH_FRAME_SIZE     56
#define EPATH_FRAME_TYPE     1
#define EPATH_SYNC0          0x55
#define EPATH_SYNC1          0xAA
#define EPATH_CRC_INIT       0xFFFF

/* valid_flags 位定义 */
#define EPATH_FLAG_IMU_VALID     0x01
#define EPATH_FLAG_BRIDGE_FRESH  0x02
#define EPATH_FLAG_POS_FRESH     0x04
#define EPATH_FLAG_BRIDGE_VALID  0x08
#define EPATH_FLAG_POS_VALID     0x10

/* 与 "<HBBII9hH4ifHH" 逐字节对应的结构体 */
typedef struct __attribute__((packed)) {
    uint16_t sync;          /* 0xAA55 -> 内存中 55 AA */
    uint8_t  type;          /* 1 */
    uint8_t  valid_flags;
    uint32_t seq;
    uint32_t timestamp_us;
    int16_t  acc_x;
    int16_t  acc_y;
    int16_t  acc_z;
    int16_t  gyro_x;
    int16_t  gyro_y;
    int16_t  gyro_z;
    int16_t  imu_temp_c_x100;
    int16_t  roll_x100;
    int16_t  pitch_x100;
    uint16_t sys_status;
    int32_t  yaw_x100;
    int32_t  bridge_raw;
    int32_t  bridge_net;
    int32_t  pos_raw;
    float    pos_ratio;
    uint16_t last_err;
    uint16_t crc16;
} epath_frame_t;

/* CRC-16/CCITT（poly 0x1021，不反射，无 final xor），与 binascii.crc_hqx 一致 */
uint16_t epath_crc16(const uint8_t *data, size_t len, uint16_t init);

/* 计算并写入 frame->crc16，返回该 CRC */
uint16_t epath_frame_seal(epath_frame_t *frame);

/* 帧是否合法（SYNC、type、CRC） */
int epath_frame_valid(const epath_frame_t *frame);

/* 自检：已知向量 CRC("123456789", init=0xFFFF) == 0x29B1，顺便校验 56 字节布局 */
int epath_protocol_selftest(void);

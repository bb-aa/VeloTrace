/**
 * ePath-1.1 帧协议（56 字节，小端）
 *
 * 该格式与上位机 EESIX ePath V1.1 的 eesix_kernel/epath.py 完全一致：
 *   struct "<HBBII9hH4ifHH"
 *   sync = 0xAA55（内存中 55 AA）、type = 1
 *   crc16 = binascii.crc_hqx(frame[0:54], 0xFFFF)，小端放最后两字节
 */
#ifndef __EPATH_H__
#define __EPATH_H__

#include <stdint.h>

#define EPATH_FRAME_SIZE      56u
#define EPATH_FRAME_TYPE      1u
#define EPATH_CRC_INIT        0xFFFFu

/* valid_flags 位定义（上位机按位判断通道有效性） */
#define EPATH_FLAG_IMU_VALID     0x01u
#define EPATH_FLAG_BRIDGE_FRESH  0x02u
#define EPATH_FLAG_POS_FRESH     0x04u
#define EPATH_FLAG_BRIDGE_VALID  0x08u
#define EPATH_FLAG_POS_VALID     0x10u

/* sys_status：bit3|bit4 置位时上位机显示 "Wi-Fi 正常" */
#define EPATH_SYS_WIFI_OK        0x0018u

typedef struct __attribute__((packed))
{
    uint16_t sync;          /* 0xAA55 -> 55 AA */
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
} EPATH_Frame_t;

/* CRC-16/CCITT（poly 0x1021，不反射，无 final xor） */
uint16_t EPATH_Crc16(const uint8_t *data, uint32_t len, uint16_t init);

/* 计算并填入 crc16 */
uint16_t EPATH_Seal(EPATH_Frame_t *frame);

/* 通过 USART3 发送一帧；返回 1 表示成功 */
uint8_t EPATH_Send(const EPATH_Frame_t *frame);

/* 自检：CRC 标准向量 + 帧头字节，返回 0 表示通过 */
int EPATH_SelfTest(void);

#endif /* __EPATH_H__ */

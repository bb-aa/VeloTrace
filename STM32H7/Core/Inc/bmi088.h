/**
 * BMI088 六轴惯性传感器驱动（SPI2，双片选）
 *
 * 硬件连接（见原理图 P1 / J3）：
 *   SCK  PB13 (SPI2_SCK, AF5)
 *   SDI  PB15 (SPI2_MOSI)
 *   SDO  PB14 (SPI2_MISO)
 *   CSA  PB12 (加速度计片选, 低有效)
 *   CSG  PD0  (陀螺仪片选, 低有效)
 *
 * 注意：BMI088 是两颗独立 die（加速度计 + 陀螺仪），各自有 CHIP_ID 和寄存器。
 *       SPI 读加速度计时，地址后必须多发 1 个 dummy 字节，否则数据错位。
 */
#ifndef __BMI088_H__
#define __BMI088_H__

#include <stdint.h>

/* 传感器原始数据（未换算） */
typedef struct
{
    int16_t acc[3];   /* XYZ 原始计数 */
    int16_t gyr[3];   /* XYZ 原始计数 */
    uint16_t temp_raw;/* 温度原始值（11 bit） */
} BMI088_Raw_t;

typedef enum
{
    BMI088_OK = 0,
    BMI088_ERR_SPI,
    BMI088_ERR_ID,
    BMI088_ERR_CONFIG,
} BMI088_Status_t;

/* 量程配置（改这里即可调整灵敏度） */
#define BMI088_ACC_RANGE_6G     /* ±6 g，灵敏度 6/32768 g/LSB */
#define BMI088_GYR_RANGE_500    /* ±500 dps，灵敏度 500/32768 dps/LSB */

/* 初始化：读 ID、软复位、配置量程/ODR/滤波、进入正常模式 */
BMI088_Status_t BMI088_Init(void);

/* 一次 burst 读：加速度 6 字节 + 陀螺 6 字节 + 温度 */
BMI088_Status_t BMI088_ReadRaw(BMI088_Raw_t *out);

/* 换算系数 */
float BMI088_AccLsbToG(void);
float BMI088_GyrLsbToDps(void);
float BMI088_TempToC(uint16_t raw);


/* 重新初始化加速度计（软复位 + 重新配置），用于通信/状态异常时自愈 */
BMI088_Status_t BMI088_ReinitAccel(void);

/* 读加速度计 CHIP_ID（正常应为 0x1E），用于周期性健康检查 */
BMI088_Status_t BMI088_CheckAccelID(uint8_t *id);
#endif /* __BMI088_H__ */

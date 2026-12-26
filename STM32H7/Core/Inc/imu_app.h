/**
 * IMU 应用层：100 Hz 采样 → 换算 → 零偏校准 → 互补滤波 → ePath 帧上报
 */
#ifndef __IMU_APP_H__
#define __IMU_APP_H__

#include <stdint.h>

typedef struct
{
    uint8_t  imu_ok;       /* BMI088 通信/自检是否正常 */
    uint8_t  calibrated;   /* 陀螺零偏是否校准成功 */
    uint32_t frames_sent;  /* 已发出的 ePath 帧数 */
    uint32_t spi_errors;   /* SPI 读失败次数 */
    uint32_t accel_recoveries; /* 加速度计自动恢复次数 */
    float    roll_deg;
    float    pitch_deg;
} IMU_AppInfo_t;

/* 初始化：协议自检、BMI088 初始化、陀螺零偏校准、微秒计时器 */
void IMU_ResetYaw(void);
void IMU_Tare(int32_t raw);
void IMU_Service(void);
void IMU_AppInit(void);

/* 每 1 ms 调用一次：读 BMI088、解算姿态（高采样率，不发帧） */
void IMU_AppFastStep(void);

/* 每 10 ms 调用一次：组装并发送 ePath 帧（用 FastStep 的最新结果） */
void IMU_AppStep(void);

const IMU_AppInfo_t *IMU_AppInfo(void);

#endif /* __IMU_APP_H__ */

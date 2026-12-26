/**
 * BMI088 驱动实现（SPI2 + 两个 GPIO 片选）
 * 参考 Bosch BMI088 数据手册寄存器定义。
 */
#include "bmi088.h"
#include "main.h"
#include "spi.h"

/* ---------------- 片选 ---------------- */
#define ACC_CS_LOW()   HAL_GPIO_WritePin(IMU_CS_ACC_GPIO_Port, IMU_CS_ACC_Pin, GPIO_PIN_RESET)
#define ACC_CS_HIGH()  HAL_GPIO_WritePin(IMU_CS_ACC_GPIO_Port, IMU_CS_ACC_Pin, GPIO_PIN_SET)
#define GYR_CS_LOW()   HAL_GPIO_WritePin(IMU_CS_GYR_GPIO_Port, IMU_CS_GYR_Pin, GPIO_PIN_RESET)
#define GYR_CS_HIGH()  HAL_GPIO_WritePin(IMU_CS_GYR_GPIO_Port, IMU_CS_GYR_Pin, GPIO_PIN_SET)

#define SPI_TIMEOUT_MS 10u

/* ---------------- 寄存器地址 ---------------- */
/* 加速度计 */
#define ACC_CHIP_ID        0x00u  /* 读出应为 0x1E */
#define ACC_DATA_START     0x12u  /* 0x12..0x17: X/Y/Z LSB/MSB */
#define ACC_TEMP_MSB       0x22u
#define ACC_CONF           0x40u
#define ACC_RANGE          0x41u
#define ACC_PWR_CONF       0x7Cu
#define ACC_PWR_CTRL       0x7Du
#define ACC_SOFTRESET      0x7Eu

/* 陀螺仪 */
#define GYR_CHIP_ID        0x00u  /* 读出应为 0x0F */
#define GYR_DATA_START     0x02u  /* 0x02..0x07: X/Y/Z LSB/MSB */
#define GYR_RANGE          0x0Fu
#define GYR_BANDWIDTH      0x10u
#define GYR_LPM1           0x11u
#define GYR_SOFTRESET      0x14u

#define SOFT_RESET_CMD     0xB6u

/* ---------------- 配置值 ---------------- */
/* ACC_CONF = BWP[7:4] | ODR[3:0]（BMI088 数据手册）
 * BWP: 0x8=OSR4, 0x9=OSR2, 0xA=normal
 * ODR: 0x5=12.5, 0x6=25, 0x7=50, 0x8=100, 0x9=200, 0xA=400, 0xB=800, 0xC=1600 Hz
 * 1 kHz 帧需要 1600 Hz ODR + normal BW -> 0xAC */
#define ACC_CONF_1600HZ_NORMAL 0xACu
#ifdef BMI088_ACC_RANGE_6G
#define ACC_RANGE_VAL          0x01u  /* ±6 g */
#define ACC_LSB_PER_G          (32768.0f / 6.0f)
#else
#define ACC_RANGE_VAL          0x00u  /* ±3 g */
#define ACC_LSB_PER_G          (32768.0f / 3.0f)
#endif

/* GYRO_RANGE: 0=2000, 1=1000, 2=500, 3=250, 4=125 dps */
#ifdef BMI088_GYR_RANGE_500
#define GYR_RANGE_VAL          0x02u
#define GYR_LSB_PER_DPS        (32768.0f / 500.0f)
#else
#define GYR_RANGE_VAL          0x00u
#define GYR_LSB_PER_DPS        (32768.0f / 2000.0f)
#endif

#define ACC_ENABLE 0x04u

/* ---------------- 底层 SPI ---------------- */

static void SPI_Select(uint8_t is_acc)
{
    if (is_acc)
    {
        GYR_CS_HIGH();
        ACC_CS_LOW();
    }
    else
    {
        ACC_CS_HIGH();
        GYR_CS_LOW();
    }
}

static void SPI_Deselect(uint8_t is_acc)
{
    if (is_acc)
    {
        ACC_CS_HIGH();
    }
    else
    {
        GYR_CS_HIGH();
    }
}

/* 写单寄存器 */
static HAL_StatusTypeDef BMI088_WriteReg(uint8_t is_acc, uint8_t reg, uint8_t val)
{
    uint8_t tx[2] = {reg & 0x7Fu, val}, rx[2];
    SPI_Select(is_acc);
    HAL_StatusTypeDef status = HAL_SPI_TransmitReceive(&hspi2, tx, rx, 2, SPI_TIMEOUT_MS);
    SPI_Deselect(is_acc);
    /* Writes are only issued during init/recovery in foreground. */
    HAL_Delay(2);
    return status;
}

/* A single full-duplex transaction keeps address, dummy and data together. */
static HAL_StatusTypeDef BMI088_ReadRegs(uint8_t is_acc, uint8_t reg, uint8_t *buf, uint16_t len)
{
    uint8_t tx[8] = {reg | 0x80u}, rx[8];
    uint16_t offset = is_acc ? 2u : 1u;
    if (!buf || !len || len > sizeof(tx)-offset) return HAL_ERROR;
    SPI_Select(is_acc);
    HAL_StatusTypeDef status = HAL_SPI_TransmitReceive(&hspi2, tx, rx, len+offset, SPI_TIMEOUT_MS);
    SPI_Deselect(is_acc);
    if (status == HAL_OK) {
        for (unsigned i=0; i<len; i++) buf[i]=rx[offset+i];
    }
    return status;
}

static uint8_t BMI088_ReadID(uint8_t is_acc)
{
    uint8_t id = 0x00u;
    if (BMI088_ReadRegs(is_acc, is_acc ? ACC_CHIP_ID : GYR_CHIP_ID, &id, 1) != HAL_OK)
    {
        return 0x00u;
    }
    return id;
}

/* ---------------- 对外接口 ---------------- */

BMI088_Status_t BMI088_Init(void)
{
    uint8_t id_acc = 0, id_gyr = 0;
    uint8_t attempt;

    /* 加速度计上电默认是 I2C 接口，CS 上的下降沿+上升沿之后才进入 SPI，
     * 所以第一次读可能是无效值，这里最多重试 3 次。 */
    for (attempt = 0; attempt < 3; attempt++)
    {
        id_acc = BMI088_ReadID(1);
        if (id_acc == 0x1Eu)
        {
            break;
        }
        HAL_Delay(2);
    }
    for (attempt = 0; attempt < 3; attempt++)
    {
        id_gyr = BMI088_ReadID(0);
        if (id_gyr == 0x0Fu)
        {
            break;
        }
        HAL_Delay(2);
    }
    if (id_acc != 0x1Eu || id_gyr != 0x0Fu)
    {
        return BMI088_ERR_ID;
    }

    BMI088_Status_t accel = BMI088_ReinitAccel();
    if (accel != BMI088_OK) return accel;

    if (BMI088_WriteReg(0, GYR_SOFTRESET, SOFT_RESET_CMD) != HAL_OK)
    {
        return BMI088_ERR_SPI;
    }
    HAL_Delay(20);

    /* Gyroscope runs independently at 2000 Hz. */
    if (BMI088_WriteReg(0, GYR_RANGE, GYR_RANGE_VAL) != HAL_OK)
    {
        return BMI088_ERR_SPI;
    }
    if (BMI088_WriteReg(0, GYR_BANDWIDTH, 0x01u) != HAL_OK)
    {
        return BMI088_ERR_SPI;
    }
    if (BMI088_WriteReg(0, GYR_LPM1, 0x00u) != HAL_OK)
    {
        return BMI088_ERR_SPI;
    }

    HAL_Delay(40); /* 等陀螺仪进入正常模式 */

    /* 2000 Hz ODR, 230 Hz bandwidth. Verify scale and filter before integration. */
    uint8_t range_bw[2];
    if (BMI088_ReadRegs(0, GYR_RANGE, range_bw, 2) != HAL_OK) return BMI088_ERR_SPI;
    if ((range_bw[0]&7u)!=GYR_RANGE_VAL || (range_bw[1]&7u)!=1u) return BMI088_ERR_CONFIG;

    /* 复核 ID，确认配置过程中通信正常 */
    if (BMI088_ReadID(1) != 0x1Eu || BMI088_ReadID(0) != 0x0Fu)
    {
        return BMI088_ERR_ID;
    }
    return BMI088_OK;
}

BMI088_Status_t BMI088_ReadRaw(BMI088_Raw_t *out)
{
    uint8_t buf[6];

    if (out == NULL)
    {
        return BMI088_ERR_SPI;
    }

    /* 加速度 6 字节 burst */
    if (BMI088_ReadRegs(1, ACC_DATA_START, buf, 6) != HAL_OK)
    {
        return BMI088_ERR_SPI;
    }
    out->acc[0] = (int16_t)(((uint16_t)buf[1] << 8) | buf[0]);
    out->acc[1] = (int16_t)(((uint16_t)buf[3] << 8) | buf[2]);
    out->acc[2] = (int16_t)(((uint16_t)buf[5] << 8) | buf[4]);

    /* 陀螺 6 字节 burst */
    if (BMI088_ReadRegs(0, GYR_DATA_START, buf, 6) != HAL_OK)
    {
        return BMI088_ERR_SPI;
    }
    out->gyr[0] = (int16_t)(((uint16_t)buf[1] << 8) | buf[0]);
    out->gyr[1] = (int16_t)(((uint16_t)buf[3] << 8) | buf[2]);
    out->gyr[2] = (int16_t)(((uint16_t)buf[5] << 8) | buf[4]);

    /* 温度 2 字节（11 bit：MSB 全 8 位 + LSB 高 3 位） */
    if (BMI088_ReadRegs(1, ACC_TEMP_MSB, buf, 2) != HAL_OK)
    {
        return BMI088_ERR_SPI;
    }
    out->temp_raw = (uint16_t)(((uint16_t)buf[0] << 3) | (buf[1] >> 5));

    return BMI088_OK;
}


BMI088_Status_t BMI088_CheckAccelID(uint8_t *id)
{
    if (BMI088_ReadRegs(1, ACC_CHIP_ID, id, 1) != HAL_OK) return BMI088_ERR_SPI;
    return *id == 0x1Eu ? BMI088_OK : BMI088_ERR_ID;
}

BMI088_Status_t BMI088_ReinitAccel(void)
{
    if (BMI088_WriteReg(1, ACC_SOFTRESET, SOFT_RESET_CMD) != HAL_OK)
    {
        return BMI088_ERR_SPI;
    }
    HAL_Delay(20);
    (void)BMI088_ReadID(1);          /* 重新触发 SPI 模式 */

    if (BMI088_WriteReg(1, ACC_PWR_CONF, 0x00u) != HAL_OK)
    {
        return BMI088_ERR_SPI;
    }
    HAL_Delay(5);
    if (BMI088_WriteReg(1, ACC_PWR_CTRL, ACC_ENABLE) != HAL_OK)
    {
        return BMI088_ERR_SPI;
    }
    HAL_Delay(20);
    if (BMI088_WriteReg(1, ACC_CONF, ACC_CONF_1600HZ_NORMAL) != HAL_OK)
    {
        return BMI088_ERR_SPI;
    }
    if (BMI088_WriteReg(1, ACC_RANGE, ACC_RANGE_VAL) != HAL_OK)
    {
        return BMI088_ERR_SPI;
    }
    uint8_t id, conf[2], power;
    BMI088_Status_t status = BMI088_CheckAccelID(&id);
    if (status != BMI088_OK) return status;
    if (BMI088_ReadRegs(1, ACC_CONF, conf, 2) != HAL_OK ||
        BMI088_ReadRegs(1, ACC_PWR_CTRL, &power, 1) != HAL_OK) return BMI088_ERR_SPI;
    if (conf[0] != ACC_CONF_1600HZ_NORMAL || (conf[1]&3u) != ACC_RANGE_VAL ||
        !(power & ACC_ENABLE)) return BMI088_ERR_CONFIG;
    return BMI088_OK;
}
float BMI088_AccLsbToG(void)
{
    return 1.0f / ACC_LSB_PER_G;
}

float BMI088_GyrLsbToDps(void)
{
    return 1.0f / GYR_LSB_PER_DPS;
}

float BMI088_TempToC(uint16_t raw)
{
    /* 温度是 11 位有符号数：不做符号扩展的话，0x7E0 这种负数会被当成 2016，
     * 算出来就是 275°C 这种离谱值。 */
    int16_t v = (int16_t)(raw & 0x07FFu);
    if ((v & 0x0400) != 0)
    {
        v = (int16_t)(v - 0x0800);
    }
    return (float)v * 0.125f + 23.0f;
}

/**
 * ePath-1.1 帧协议实现 + USART3 发送
 */
#include "epath.h"
#include "usart.h"
#include "main.h"

/* 编译期检查帧长度（ARMCC 5 不支持 _Static_assert，用负长度数组触发报错） */
typedef char EPATH_FrameSizeCheck[(sizeof(EPATH_Frame_t) == EPATH_FRAME_SIZE) ? 1 : -1];

uint16_t EPATH_Crc16(const uint8_t *data, uint32_t len, uint16_t init)
{
    uint16_t crc = init;
    uint32_t i;
    int bit;

    for (i = 0; i < len; i++)
    {
        crc ^= (uint16_t)((uint16_t)data[i] << 8);
        for (bit = 0; bit < 8; bit++)
        {
            if (crc & 0x8000u)
            {
                crc = (uint16_t)((crc << 1) ^ 0x1021u);
            }
            else
            {
                crc = (uint16_t)(crc << 1);
            }
        }
    }
    return crc;
}

uint16_t EPATH_Seal(EPATH_Frame_t *frame)
{
    frame->crc16 = EPATH_Crc16((const uint8_t *)frame, EPATH_FRAME_SIZE - 2u, EPATH_CRC_INIT);
    return frame->crc16;
}

uint8_t EPATH_Send(const EPATH_Frame_t *frame)
{
    /* 56 字节 @115200 约 4.9 ms，超时给 10 ms */
    return (HAL_UART_Transmit(&huart3, (uint8_t *)frame, EPATH_FRAME_SIZE, 10) == HAL_OK) ? 1u : 0u;
}

int EPATH_SelfTest(void)
{
    static const uint8_t vec[] = "123456789";
    EPATH_Frame_t f;
    const uint8_t expect_head[6] = {0x55u, 0xAAu, 0x01u, 0x01u, 0x00u, 0x00u};
    uint8_t i;

    /* CRC-16/CCITT-FALSE 校验值：init 0xFFFF 时 "123456789" -> 0x29B1 */
    if (EPATH_Crc16(vec, 9, EPATH_CRC_INIT) != 0x29B1u)
    {
        return -1;
    }

    /* 帧头与字段顺序检查：seq=0，flags=0x01 */
    for (i = 0; i < sizeof(f); i++)
    {
        ((uint8_t *)&f)[i] = 0;
    }
    f.sync = 0xAA55u;
    f.type = EPATH_FRAME_TYPE;
    f.valid_flags = EPATH_FLAG_IMU_VALID;
    for (i = 0; i < sizeof(expect_head); i++)
    {
        if (((const uint8_t *)&f)[i] != expect_head[i])
        {
            return -2;
        }
    }
    return 0;
}

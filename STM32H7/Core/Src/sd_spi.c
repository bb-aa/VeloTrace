/* PCB1_1 SPI1: PA4 CS, PA5 CLK, PA6 MISO, PA7 MOSI. */
#include "sd_spi.h"
#include "main.h"
#include <string.h>
static SPI_HandleTypeDef card;
static uint8_t scratch[512];
#define CS_LOW() (GPIOA->BSRR=GPIO_PIN_4<<16)
#define CS_HIGH() (GPIOA->BSRR=GPIO_PIN_4)
static uint8_t  s_ready;
static uint8_t  s_sdhc;
static uint8_t  s_mapping;
static uint32_t s_sectors;
static uint8_t  s_lasterr;


static int configure(uint32_t divider)
{
    __HAL_RCC_GPIOA_CLK_ENABLE();
    __HAL_RCC_SPI1_CLK_ENABLE();
    CS_HIGH();
    GPIO_InitTypeDef g={0};
    g.Pin=GPIO_PIN_4;
    g.Mode=GPIO_MODE_OUTPUT_PP;
    g.Speed=GPIO_SPEED_FREQ_VERY_HIGH;
    HAL_GPIO_Init(GPIOA,&g);
    g.Pin=GPIO_PIN_5|GPIO_PIN_6|GPIO_PIN_7;
    g.Mode=GPIO_MODE_AF_PP;
    g.Alternate=GPIO_AF5_SPI1;
    HAL_GPIO_Init(GPIOA,&g);
    card.Instance=SPI1;
    card.Init.Mode=SPI_MODE_MASTER;
    card.Init.Direction=SPI_DIRECTION_2LINES;
    card.Init.DataSize=SPI_DATASIZE_8BIT;
    card.Init.NSS=SPI_NSS_SOFT;
    card.Init.BaudRatePrescaler=divider;
    card.Init.FifoThreshold=SPI_FIFO_THRESHOLD_01DATA;
    card.Init.MasterKeepIOState=SPI_MASTER_KEEP_IO_STATE_ENABLE;
    card.Init.CRCPolynomial=7;
    return HAL_SPI_Init(&card)==HAL_OK ? 0:-1;
}
static uint8_t spi_byte(uint8_t b)
{
    uint8_t r=255;
    if(HAL_SPI_TransmitReceive(&card,&b,&r,1,5)!=HAL_OK){s_ready=0;return 255;}
    return r;
}
static void sd_cmd_send(uint8_t cmd, uint32_t arg, uint8_t crc)
{
    (void)spi_byte(0xFFu);
    (void)spi_byte((uint8_t)(0x40u | cmd));
    (void)spi_byte((uint8_t)(arg >> 24));
    (void)spi_byte((uint8_t)(arg >> 16));
    (void)spi_byte((uint8_t)(arg >> 8));
    (void)spi_byte((uint8_t)(arg & 0xFFu));
    (void)spi_byte(crc);
}

static uint8_t sd_wait_r1(void)
{
    uint8_t r = 0xFFu;
    int i;

    for (i = 0; i < 16; i++)
    {
        r = spi_byte(0xFFu);
        if ((r & 0x80u) == 0u)
        {
            return r;
        }
    }
    return 0xFFu;
}

static uint8_t sd_cmd_r1(uint8_t cmd, uint32_t arg, uint8_t crc)
{
    uint8_t r;

    CS_LOW();
    sd_cmd_send(cmd, arg, crc);
    r = sd_wait_r1();
    CS_HIGH();
    (void)spi_byte(0xFFu);
    return r;
}

static uint8_t sd_wait_token(void)
{
    uint16_t i;

    for (i = 0u; i < 10000u; i++)
    {
        uint8_t r = spi_byte(0xFFu);
        if (r == 0xFEu)
        {
            return 1u;
        }
        if (r != 0xFFu)
        {
            return 0u;   /* data error token */
        }
    }
    return 0u;
}

static void sd_calc_capacity(const uint8_t *csd)
{
    if ((csd[0] >> 6) == 1u)
    {
        /* CSD v2.0 (SDHC/SDXC): C_SIZE in 512 KB units */
        uint32_t csize = (((uint32_t)(csd[7] & 0x3Fu)) << 16) |
                         ((uint32_t)csd[8] << 8) |
                         (uint32_t)csd[9];
        s_sectors = (csize + 1u) * 1024u;
    }
    else
    {
        /* CSD v1.0 */
        uint32_t csize = (((uint32_t)(csd[6] & 0x03u)) << 10) |
                         ((uint32_t)csd[7] << 2) |
                         ((uint32_t)csd[8] >> 6);
        uint32_t mult = (((uint32_t)(csd[9] & 0x03u)) << 1) |
                        ((uint32_t)csd[10] >> 7);
        uint32_t bl_len = (uint32_t)(csd[5] & 0x0Fu);
        uint32_t blocks = (csize + 1u) << (mult + 2u);
        if (bl_len >= 9u)
        {
            blocks <<= (bl_len - 9u);
        }
        else
        {
            blocks >>= (9u - bl_len);
        }
        s_sectors = blocks;
    }
}

static int sd_try_init(void)
{
    uint8_t r;
    uint8_t buf[16];
    uint32_t t;
    uint32_t ocr;
    uint8_t v2 = 0u;
    int i;

    s_ready = 0u;
    s_sdhc = 0u;
    s_sectors = 0u;

    if(configure(SPI_BAUDRATEPRESCALER_256)) return -1;

    /* >= 74 clocks with CS high */
    for (i = 0; i < 12; i++)
    {
        (void)spi_byte(0xFFu);
    }

    /* CMD0: GO_IDLE_STATE */
    r = sd_cmd_r1(0u, 0u, 0x95u);
    if (r != 0x01u)
    {
        return -1;
    }

    /* CMD8: interface condition */
    CS_LOW();
    sd_cmd_send(8u, 0x000001AAu, 0x87u);
    r = sd_wait_r1();
    if (r == 0x01u)
    {
        for (i = 0; i < 4; i++)
        {
            buf[i] = spi_byte(0xFFu);
        }
        CS_HIGH();
        (void)spi_byte(0xFFu);
        if ((buf[2] != 0x01u) || (buf[3] != 0xAAu))
        {
            return -1;
        }
        v2 = 1u;
    }
    else if (r == 0x05u)
    {
        CS_HIGH();
        (void)spi_byte(0xFFu);
        v2 = 0u;
    }
    else
    {
        CS_HIGH();
        (void)spi_byte(0xFFu);
        return -1;
    }

    /* ACMD41 until ready */
    t = HAL_GetTick();
    for (;;)
    {
        r = sd_cmd_r1(55u, 0u, 0xFFu);
        if ((r != 0x01u) && (r != 0x00u))
        {
            return -1;
        }
        r = sd_cmd_r1(41u, v2 ? 0x40000000u : 0u, 0x77u);
        if (r == 0x00u)
        {
            break;
        }
        if (r != 0x01u)
        {
            return -1;
        }
        if ((HAL_GetTick() - t) > 1000u)
        {
            return -1;
        }
        HAL_Delay(1);
    }

    /* CMD58: read OCR, CCS bit -> SDHC */
    if (v2 != 0u)
    {
        CS_LOW();
        sd_cmd_send(58u, 0u, 0xFFu);
        r = sd_wait_r1();
        if (r != 0x00u)
        {
            CS_HIGH();
            (void)spi_byte(0xFFu);
            return -1;
        }
        for (i = 0; i < 4; i++)
        {
            buf[i] = spi_byte(0xFFu);
        }
        CS_HIGH();
        (void)spi_byte(0xFFu);
        ocr = ((uint32_t)buf[0] << 24) | ((uint32_t)buf[1] << 16) |
              ((uint32_t)buf[2] << 8) | (uint32_t)buf[3];
        s_sdhc = (uint8_t)(((ocr & 0x40000000u) != 0u) ? 1u : 0u);
    }

    /* CMD16: block length 512 */
    r = sd_cmd_r1(16u, 512u, 0xFFu);
    if (r != 0x00u)
    {
        return -1;
    }

    if(configure(SPI_BAUDRATEPRESCALER_4)) return -1;

    /* CMD9: read CSD for capacity */
    CS_LOW();
    sd_cmd_send(9u, 0u, 0xFFu);
    r = sd_wait_r1();
    if (r == 0x00u)
    {
        if (sd_wait_token() != 0u)
        {
            for (i = 0; i < 16; i++)
            {
                buf[i] = spi_byte(0xFFu);
            }
            (void)spi_byte(0xFFu);
            (void)spi_byte(0xFFu);
            sd_calc_capacity(buf);
        }
    }
    CS_HIGH();
    (void)spi_byte(0xFFu);

    s_ready = 1u;
    return 0;
}

int SDSPI_Init(void)
{
    s_ready = 0u;
    s_mapping = 0u;

    if (sd_try_init()==0)
    {
        s_mapping = 2u;
        return 0;
    }
    return -1;
}

uint8_t SDSPI_Ready(void)
{
    return s_ready;
}

uint8_t SDSPI_IsSdhc(void)
{
    return s_sdhc;
}

uint32_t SDSPI_SectorCount(void)
{
    return s_sectors;
}

uint8_t SDSPI_Mapping(void)
{
    return s_mapping;
}

uint8_t SDSPI_LastError(void)
{
    return s_lasterr;
}

int SDSPI_ReadBlock(uint32_t sector, uint8_t *buf)
{
    uint32_t addr;
    uint8_t r;

    if ((!s_ready) || (buf == NULL))
    {
        s_lasterr = 1u;
        return -1;
    }
    addr = (s_sdhc != 0u) ? sector : (sector * 512u);

    CS_LOW();
    sd_cmd_send(17u, addr, 0xFFu);
    r = sd_wait_r1();
    if (r != 0x00u)
    {
        s_lasterr = 2u;
        CS_HIGH();
        (void)spi_byte(0xFFu);
        return -1;
    }
    if (sd_wait_token() == 0u)
    {
        s_lasterr = 3u;
        CS_HIGH();
        (void)spi_byte(0xFFu);
        return -1;
    }
    memset(scratch,255,512);
    if(HAL_SPI_TransmitReceive(&card,scratch,buf,512,20)!=HAL_OK){CS_HIGH();s_ready=0;return -1;}
    (void)spi_byte(0xFFu);
    (void)spi_byte(0xFFu);
    CS_HIGH();
    (void)spi_byte(0xFFu);
    return 0;
}

static uint16_t sd_crc16(const uint8_t *buf, uint32_t len)
{
    uint16_t crc = 0u;
    uint32_t i;
    int b;

    for (i = 0u; i < len; i++)
    {
        crc ^= (uint16_t)((uint16_t)buf[i] << 8);
        for (b = 0; b < 8; b++)
        {
            if ((crc & 0x8000u) != 0u)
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

int SDSPI_WriteBlock(uint32_t sector, const uint8_t *buf)
{
    uint32_t addr;
    uint32_t t;
    uint8_t r;

    if ((!s_ready) || (buf == NULL))
    {
        s_lasterr = 1u;
        return -1;
    }
    addr = (s_sdhc != 0u) ? sector : (sector * 512u);

    CS_LOW();
    sd_cmd_send(24u, addr, 0xFFu);
    r = sd_wait_r1();
    if (r != 0x00u)
    {
        s_lasterr = 4u;
        CS_HIGH();
        (void)spi_byte(0xFFu);
        return -1;
    }
    (void)spi_byte(0xFFu);
    (void)spi_byte(0xFEu);
    if(HAL_SPI_TransmitReceive(&card,(uint8_t*)buf,scratch,512,20)!=HAL_OK){CS_HIGH();s_ready=0;return -1;}
    {
        uint16_t crc = sd_crc16(buf, 512u);
        (void)spi_byte((uint8_t)(crc >> 8));
        (void)spi_byte((uint8_t)(crc & 0xFFu));
    }
    r = spi_byte(0xFFu);
    if ((r & 0x1Fu) != 0x05u)
    {
        s_lasterr = 5u;
        CS_HIGH();
        (void)spi_byte(0xFFu);
        return -1;
    }
    /* wait until the card releases MISO (busy done): require 3 consecutive 0xFF
     * so a single glitched bit does not end the wait early and hit a busy card */
    t = HAL_GetTick();
    {
        int ready = 0;
        for (;;)
        {
            r = spi_byte(0xFFu);
            if (r == 0xFFu)
            {
                ready++;
                if (ready >= 3)
                {
                    break;
                }
            }
            else
            {
                ready = 0;
            }
            if ((HAL_GetTick() - t) > 1000u)
            {
                s_lasterr = 6u;
                CS_HIGH();
                (void)spi_byte(0xFFu);
                return -1;
            }
        }
    }
    CS_HIGH();
    (void)spi_byte(0xFFu);
    return 0;
}

void SDSPI_Reset(void){s_ready=0;}

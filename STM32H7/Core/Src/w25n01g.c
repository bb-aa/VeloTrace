/**
 * W25N01GVZEIG SPI NAND 驱动实现
 *
 * 指令集（Winbond SPI NAND 标准）：
 *   0xFF 复位            0x9F 读 JEDEC ID
 *   0x06 写使能          0x0F 读状态寄存器
 *   0x13 页读到缓存      0x03 从缓存读
 *   0x02 写缓存          0x10 页编程执行
 *   0xD8 块擦除
 */
#include "w25n01g.h"
#include "main.h"
#include "spi.h"
#include <string.h>

#define NAND_CS_LOW()   HAL_GPIO_WritePin(NAND_CS_GPIO_Port, NAND_CS_Pin, GPIO_PIN_RESET)
#define NAND_CS_HIGH()  HAL_GPIO_WritePin(NAND_CS_GPIO_Port, NAND_CS_Pin, GPIO_PIN_SET)

#define CMD_RESET      0xFFu
#define CMD_JEDEC      0x9Fu
#define CMD_WREN       0x06u
#define CMD_STATUS     0x0Fu
#define CMD_PAGE_READ  0x13u
#define CMD_READ_CACHE 0x03u
#define CMD_PROG_LOAD  0x02u
#define CMD_PROG_EXEC  0x10u
#define CMD_BLOCK_ERASE 0xD8u

#define SPI_TMO_MS     100u
#define TMO_RESET_MS   50u
#define TMO_READ_MS    50u
#define TMO_PROG_MS    100u
#define TMO_ERASE_MS   300u

static W25N_Id_t s_id;

static void spi_tx(const uint8_t *buf, uint16_t len)
{
    (void)HAL_SPI_Transmit(&hspi3, (uint8_t *)buf, len, SPI_TMO_MS);
}

static void spi_rx(uint8_t *buf, uint16_t len)
{
    (void)HAL_SPI_Receive(&hspi3, buf, len, SPI_TMO_MS);
}

static uint8_t feature(uint8_t addr)
{
    uint8_t cmd[]={CMD_STATUS,addr};
    uint8_t sr = 0xFFu;

    NAND_CS_LOW();
    spi_tx(cmd, 2);
    spi_rx(&sr, 1);
    NAND_CS_HIGH();
    return sr;
}

static uint8_t read_status(void){return feature(0xC0);}

static int wait_ready(uint32_t timeout_ms)
{
    uint32_t t0 = HAL_GetTick();

    while ((read_status() & 0x01u) != 0u)
    {
        if ((HAL_GetTick() - t0) > timeout_ms)
        {
            return W25N_ERR_TIMEOUT;
        }
    }
    return W25N_OK;
}

static void write_enable(void)
{
    uint8_t cmd = CMD_WREN;

    NAND_CS_LOW();
    spi_tx(&cmd, 1);
    NAND_CS_HIGH();
}

/* 把指定页加载到内部缓存 */
static int load_page(uint16_t page)
{
    uint8_t cmd[4];

    cmd[0] = CMD_PAGE_READ;
    cmd[1] = 0x00u;                    /* 列地址高字节（页读忽略） */
    cmd[2] = (uint8_t)(page >> 8);     /* 页地址 */
    cmd[3] = (uint8_t)(page & 0xFFu);

    NAND_CS_LOW();
    spi_tx(cmd, 4);
    NAND_CS_HIGH();

    return wait_ready(TMO_READ_MS);
}

/* 从缓存读，col 允许落在备用区（2048..2111） */
static int read_cache(uint16_t col, uint8_t *buf, uint16_t len)
{
    uint8_t cmd[4];

    cmd[0] = CMD_READ_CACHE;
    cmd[1] = (uint8_t)(col >> 8);
    cmd[2] = (uint8_t)(col & 0xFFu);
    cmd[3] = 0x00u;                    /* 1 字节 dummy */

    NAND_CS_LOW();
    spi_tx(cmd, 4);
    spi_rx(buf, len);
    NAND_CS_HIGH();

    return W25N_OK;
}

int W25N_Init(void)
{
    uint8_t cmd = CMD_RESET;
    uint8_t id[4] = {0};

    NAND_CS_HIGH();
    HAL_Delay(1);

    NAND_CS_LOW();
    spi_tx(&cmd, 1);
    NAND_CS_HIGH();
    HAL_Delay(10);

    if (wait_ready(TMO_RESET_MS) != W25N_OK)
    {
        return W25N_ERR_TIMEOUT;
    }

    cmd = CMD_JEDEC;
    NAND_CS_LOW();
    spi_tx(&cmd, 1);
    spi_rx(id, 1); /* dummy */
    spi_rx(id, 4);
    NAND_CS_HIGH();

    s_id.manufacturer = id[0];
    s_id.device       = id[1];
    s_id.id3          = id[2];
    s_id.id4          = id[3];

    /* W25N01GV: EF AA 21 xx */
    if ((id[0] != 0xEFu) || (id[1] != 0xAAu) || (id[2] != 0x21u))
    {
        return W25N_ERR_ID;
    }

    /* Select buffered read + ECC and clear volatile block protection. */
    uint8_t cfg[]={0x1F,0xB0,feature(0xB0)|0x18};
    NAND_CS_LOW(); spi_tx(cfg,3); NAND_CS_HIGH();
    cfg[1]=0xA0; cfg[2]=0;
    NAND_CS_LOW(); spi_tx(cfg,3); NAND_CS_HIGH();
    if(feature(0xA0)!=0 || (feature(0xB0)&0x18)!=0x18) return W25N_ERR_IO;
    return W25N_OK;
}

W25N_Id_t W25N_GetId(void)
{
    return s_id;
}

int W25N_BlockErase(uint16_t block)
{
    uint8_t cmd[4];
    uint16_t page;

    if (block >= W25N_BLOCK_COUNT)
    {
        return W25N_ERR_IO;
    }

    page = (uint16_t)(block * W25N_PAGES_PER_BLOCK);
    write_enable();

    cmd[0] = CMD_BLOCK_ERASE;
    cmd[1] = 0x00u;
    cmd[2] = (uint8_t)(page >> 8);
    cmd[3] = (uint8_t)(page & 0xFFu);

    NAND_CS_LOW();
    spi_tx(cmd, 4);
    NAND_CS_HIGH();

    if (wait_ready(TMO_ERASE_MS) != W25N_OK)
    {
        return W25N_ERR_TIMEOUT;
    }

    /* 状态位 2 (E_FAIL) 表示擦除失败 */
    if ((read_status() & 0x04u) != 0u)
    {
        return W25N_ERR_IO;
    }
    return W25N_OK;
}

int W25N_PageProgram(uint16_t page, const uint8_t *data, uint16_t len,
                     const uint8_t *spare, uint16_t spare_len)
{
    uint8_t cmd[3];
    uint8_t ex[4];

    if ((len > W25N_PAGE_SIZE) || (spare_len > W25N_SPARE_SIZE))
    {
        return W25N_ERR_IO;
    }

    write_enable();

    /* 写缓存：列地址从 0 开始 */
    cmd[0] = CMD_PROG_LOAD;
    cmd[1] = 0x00u;
    cmd[2] = 0x00u;

    NAND_CS_LOW();
    spi_tx(cmd, 3);
    spi_tx(data, len);
    if ((spare != NULL) && (spare_len > 0u))
    {
        spi_tx(spare, spare_len);
    }
    NAND_CS_HIGH();

    /* 页编程执行 */
    ex[0] = CMD_PROG_EXEC;
    ex[1] = 0x00u;
    ex[2] = (uint8_t)(page >> 8);
    ex[3] = (uint8_t)(page & 0xFFu);

    NAND_CS_LOW();
    spi_tx(ex, 4);
    NAND_CS_HIGH();

    if (wait_ready(TMO_PROG_MS) != W25N_OK)
    {
        return W25N_ERR_TIMEOUT;
    }

    /* 状态位 3 (P_FAIL) 表示编程失败 */
    if ((read_status() & 0x08u) != 0u)
    {
        return W25N_ERR_IO;
    }
    return W25N_OK;
}

int W25N_PageRead(uint16_t page, uint8_t *data, uint16_t len)
{
    int rc;

    if ((len > W25N_PAGE_SIZE))
    {
        return W25N_ERR_IO;
    }

    rc = load_page(page);
    if (rc != W25N_OK)
    {
        return rc;
    }
    if((read_status()&0x30)==0x20) return W25N_ERR_IO;
    return read_cache(0x0000u, data, len);
}

int W25N_ReadSpare(uint16_t page, uint8_t *spare, uint16_t len)
{
    int rc;

    if ((len > W25N_SPARE_SIZE))
    {
        return W25N_ERR_IO;
    }

    rc = load_page(page);
    if (rc != W25N_OK)
    {
        return rc;
    }
    return read_cache((uint16_t)W25N_PAGE_SIZE, spare, len);
}

int W25N_IsBadBlock(uint16_t block)
{
    uint8_t marker = 0xFFu;

    if (block >= W25N_BLOCK_COUNT)
    {
        return 1;
    }
    if (W25N_ReadSpare((uint16_t)(block * W25N_PAGES_PER_BLOCK), &marker, 1) != W25N_OK)
    {
        return 1;   /* 读不出来按坏块处理，避免写坏数据 */
    }
    return (marker != 0xFFu) ? 1 : 0;
}

int W25N_Footer(uint16_t page, uint32_t *words)
{
    if(load_page(page)!=W25N_OK || (read_status()&0x30)==0x20) return -1;
    return read_cache(2016,(uint8_t*)words,12);
}

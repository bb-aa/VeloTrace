/**
 * W25N01GVZEIG —— 1 Gbit (128 MB) SPI NAND Flash 驱动
 *
 * 板上接线（已由 PCB 网表确认）：
 *   SPI3: PC10=SCK, PC11=MISO, PC12=MOSI
 *   PD4 = CS# (NAND_CS)，低有效
 *   WP# / HOLD# 由板级上拉，保持不动作
 *
 * 容量结构：2048 字节/页 + 64 字节备用区，64 页/块，共 1024 块（65536 页）
 */
#ifndef __W25N01G_H
#define __W25N01G_H

#include <stdint.h>

#define W25N_PAGE_SIZE        2048u
#define W25N_SPARE_SIZE       64u
#define W25N_PAGES_PER_BLOCK  64u
#define W25N_BLOCK_COUNT      1024u
#define W25N_TOTAL_PAGES      (W25N_BLOCK_COUNT * W25N_PAGES_PER_BLOCK)

#define W25N_OK          0
#define W25N_ERR_IO     -1
#define W25N_ERR_ID     -2
#define W25N_ERR_TIMEOUT -3
#define W25N_ERR_BUSY   -4

typedef struct
{
    uint8_t  manufacturer;
    uint8_t  device;
    uint8_t  id3;
    uint8_t  id4;
} W25N_Id_t;

/* 复位 + 读 JEDEC ID 校验，返回 W25N_OK 表示芯片在位 */
int W25N_Footer(uint16_t page,uint32_t *words);
int      W25N_Init(void);
W25N_Id_t W25N_GetId(void);

/* 底层操作，均带超时 */
int      W25N_BlockErase(uint16_t block);
int      W25N_PageProgram(uint16_t page, const uint8_t *data, uint16_t len,
                          const uint8_t *spare, uint16_t spare_len);
int      W25N_PageRead(uint16_t page, uint8_t *data, uint16_t len);
int      W25N_ReadSpare(uint16_t page, uint8_t *spare, uint16_t len);

/* 坏块：读块首页备用区第 0 字节，非 0xFF 即坏块 */
int      W25N_IsBadBlock(uint16_t block);

#endif /* __W25N01G_H */

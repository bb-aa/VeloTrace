#ifndef __SD_SPI_H
#define __SD_SPI_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Returns 0 on success, -1 if no card / init failed. */
void SDSPI_Reset(void);
int SDSPI_Init(void);

uint8_t SDSPI_Ready(void);
uint8_t SDSPI_IsSdhc(void);
uint32_t SDSPI_SectorCount(void);
uint8_t SDSPI_Mapping(void);   /* 0=none, 1=direct(A), 2=name-matched(B) */
/* 最近一次失败的底层原因：0=无 1=init 2=读R1 3=读数据token 4=写R1 5=写数据响应 6=写忙超时 */
uint8_t SDSPI_LastError(void);

/* Single block (512 B) access. Return 0 on success. */
int SDSPI_ReadBlock(uint32_t sector, uint8_t *buf);
int SDSPI_WriteBlock(uint32_t sector, const uint8_t *buf);

#ifdef __cplusplus
}
#endif

#endif /* __SD_SPI_H */

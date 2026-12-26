/**
 * diskio.c - FatFs disk I/O glue for the SPI SD card (drive 0)
 */
#include "ff.h"
#include "diskio.h"
#include "sd_spi.h"
#include <stddef.h>

DSTATUS disk_initialize (BYTE pdrv)
{
    if (pdrv != 0u)
    {
        return STA_NOINIT;
    }
    if (SDSPI_Init() == 0)
    {
        return 0;
    }
    return STA_NOINIT;
}

DSTATUS disk_status (BYTE pdrv)
{
    if (pdrv != 0u)
    {
        return STA_NOINIT;
    }
    return (SDSPI_Ready() != 0u) ? 0 : STA_NOINIT;
}

DRESULT disk_read (BYTE pdrv, BYTE *buff, DWORD sector, UINT count)
{
    UINT i;

    if (pdrv != 0u)
    {
        return RES_PARERR;
    }
    if ((buff == NULL) || (count == 0u))
    {
        return RES_PARERR;
    }
    for (i = 0u; i < count; i++)
    {
        if (SDSPI_ReadBlock((uint32_t)sector + i, (uint8_t *)buff + i * 512u) != 0)
        {
            return RES_ERROR;
        }
    }
    return RES_OK;
}

DRESULT disk_write (BYTE pdrv, const BYTE *buff, DWORD sector, UINT count)
{
    UINT i;

    if (pdrv != 0u)
    {
        return RES_PARERR;
    }
    if ((buff == NULL) || (count == 0u))
    {
        return RES_PARERR;
    }
    for (i = 0u; i < count; i++)
    {
        if (SDSPI_WriteBlock((uint32_t)sector + i, (const uint8_t *)buff + i * 512u) != 0)
        {
            return RES_ERROR;
        }
    }
    return RES_OK;
}

DRESULT disk_ioctl (BYTE pdrv, BYTE cmd, void *buff)
{
    if (pdrv != 0u)
    {
        return RES_PARERR;
    }
    switch (cmd)
    {
    case CTRL_SYNC:
        return RES_OK;
    case GET_SECTOR_SIZE:
        *(WORD *)buff = 512;
        return RES_OK;
    case GET_SECTOR_COUNT:
        *(DWORD *)buff = (DWORD)SDSPI_SectorCount();
        return RES_OK;
    case GET_BLOCK_SIZE:
        *(DWORD *)buff = 1;
        return RES_OK;
    default:
        return RES_PARERR;
    }
}

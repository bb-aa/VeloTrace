/**
 * sd_log.c - buffered frame logger to FatFs on the SPI SD card.
 */
#include "sd_log.h"
#include "ff.h"
#include "bench.h"
static unsigned file_id,full;
#include "log_store.h"
#include "sd_spi.h"
#include "main.h"

#include <string.h>

#define SD_RING_SIZE       262144u
#define SD_RING_MASK       (SD_RING_SIZE - 1u)
#define SD_FLUSH_THRESHOLD 8192u
#define SD_FLUSH_BUDGET    4096u
#define SD_SYNC_BYTES      32768u

static uint8_t s_ring[SD_RING_SIZE] __attribute__((section(".ram_axi"), aligned(32)));

static volatile uint32_t s_head;
static volatile uint32_t s_tail;
static uint32_t s_drops;
static uint32_t s_written;
static volatile uint16_t s_status;
static uint32_t s_errors;
static uint32_t s_last_ms;
static uint32_t s_since_sync;
static uint8_t  s_mounted;
int SDLOG_HasMedia(void){return s_mounted && !full;}
static uint8_t  s_open;
static FATFS    s_fs;
static FIL      s_file;
static FILINFO  s_fno;
uint32_t sd_loop;
static unsigned free_mib,first_owned,limit;
unsigned SDLOG_FreeMiB(void){return free_mib;}
unsigned SDLOG_Pending(void){return s_head-s_tail;}
unsigned SDLOG_Full(void){return full||limit;}
static int space_check(void){
    DWORD clusters;
    FATFS *fs;
    if(f_getfree("0:",&clusters,&fs)!=FR_OK) return 0;
    free_mib=(unsigned)(((uint64_t)clusters*fs->csize)>>11);
    return 1;
}

static void make_name(uint32_t idx, char *out)
{
    static const uint16_t div[4] = {1000u, 100u, 10u, 1u};
    int i;

    out[0] = '0';
    out[1] = ':';
    out[2] = 'M';
    out[3] = 'T';
    for (i = 0; i < 4; i++)
    {
        out[4 + i] = (char)('0' + ((idx / div[i]) % 10u));
    }
    out[8] = '.';
    out[9] = 'B';
    out[10] = 'I';
    out[11] = 'N';
    out[12] = '\0';
}

static int sd_open_file(void)
{
    uint32_t idx;
    char name[16];
    FRESULT fr;

    for (idx = sd_loop && first_owned ? file_id+1 : 1u; idx < 10000u; idx++)
    {
        make_name(idx, name);
        fr=f_stat(name,&s_fno);
        if(fr!=FR_OK && fr!=FR_NO_FILE){s_status=0xE012u;return -1;}
        if (fr==FR_NO_FILE)
        {
            break;
        }
    }
    if (idx >= 10000u)
    {
        s_status=0xE012u; return -1;
    }
    make_name(idx, name);

    fr = f_open(&s_file, name, (BYTE)(FA_CREATE_NEW | FA_WRITE));
    if (fr != FR_OK)
    {
        s_errors++;
        s_status = 0xE012u;
        s_open = 0u;
        return -1;
    }
    /* Only contiguous segments created here in this boot can be reclaimed. */
    if(!sd_loop) first_owned=0;
    else if(!first_owned || idx!=file_id+1) first_owned=idx;
    file_id=idx;
    s_open = 1u;
    s_since_sync = 0u;
    s_status = 0u;
    return 0;
}

static int sd_mount(void)
{
    FRESULT fr;

    fr = f_mount(&s_fs, "0:", 1);
    if (fr != FR_OK)
    {
        s_status = 0xE011u;
        s_errors++;
        return -1;
    }
    first_owned=0;
    if(!space_check()){s_status=0xE011;s_errors++;return -1;}
    s_mounted = 1u;
    return 0;
}

int SDLOG_MountConfig(void){
    if(full) return 0;
    if(!s_mounted){
        if(!SDSPI_Ready() && SDSPI_Init()!=0) return 0;
        if(sd_mount()!=0) return 0;
        s_status=0;
        s_last_ms=HAL_GetTick()-500u;
    }
    return 1;
}

uint8_t SDLOG_Init(void)
{
    s_mounted = 0u;
    s_open = 0u;
    s_status = 0xE010u;
    s_head = 0u;
    s_tail = 0u;
    s_last_ms = HAL_GetTick();
    return 0u;
}

void SDLOG_Push(const void *data, uint16_t len)
{
    uint32_t idx;
    uint32_t first;
    const uint8_t *p = (const uint8_t *)data;

    if (!recording || (p == NULL) || (len == 0u))
    {
        return;
    }
    uint32_t mask=__get_PRIMASK();
    __disable_irq();
    if (((s_head - s_tail) + (uint32_t)len) > SD_RING_SIZE)
    {
        s_drops += len;
        __set_PRIMASK(mask);
        return;
    }
    idx = s_head & SD_RING_MASK;
    first = SD_RING_SIZE - idx;
    if (first > (uint32_t)len)
    {
        first = (uint32_t)len;
    }
    memcpy(&s_ring[idx], p, first);
    if ((uint32_t)len > first)
    {
        memcpy(&s_ring[0], p + first, (uint32_t)len - first);
    }
    __DMB();
    s_head += (uint32_t)len;
    __set_PRIMASK(mask);
}

static void sd_flush_once(uint32_t budget)
{
    uint32_t used;
    uint32_t idx;
    uint32_t chunk;
    UINT bw;
    FRESULT fr;

    while ((budget > 0u) && (s_open != 0u))
    {
        used = s_head - s_tail;
        if (used == 0u)
        {
            break;
        }
        idx = s_tail & SD_RING_MASK;
        /* Commit only whole records. After an I/O fault the next MT file
         * can resume at s_tail even if the old file ends mid-record. */
        static uint8_t batch[4096] __attribute__((aligned(32)));
        uint32_t limit=budget<sizeof batch?budget:sizeof batch;
        if(limit>used) limit=used;
        chunk=0;
        while(chunk+16<=limit){
            uint8_t tag=s_ring[(idx+chunk)&SD_RING_MASK];
            uint32_t size=tag=='R'?76u:tag=='I'?24u:16u;
            if(chunk+size>limit) break;
            chunk+=size;
        }
        if(!chunk) break;
        if(f_size(&s_file)>(sd_loop?0x01000000u:0xf0000000u)-chunk){
            if(f_close(&s_file)!=FR_OK){s_errors++;s_status=0xE030;s_mounted=0;}
            s_open=0;
            s_last_ms=HAL_GetTick()-500u;
            break;
        }
        uint32_t first=SD_RING_SIZE-idx;
        if(first>chunk) first=chunk;
        memcpy(batch,&s_ring[idx],first);
        if(first<chunk) memcpy(batch+first,s_ring,chunk-first);
        bw = 0u;
        fr = f_write(&s_file, batch, (UINT)chunk, &bw);
        if(fr==FR_OK && bw!=chunk){
            s_tail+=bw;
            s_written+=bw;
            s_errors++;
            s_status=0xE040;
            full=1; recording=0;
            f_close(&s_file);
            s_open=0;
            break;
        }
        if (fr != FR_OK)
        {
            s_errors++;
            /* 0xE031..: 写失败并附带 SD 底层原因(1=init 2=读R1 3=读token 4=写R1 5=写响应 6=写忙超时) */
            s_status = (uint16_t)(0xE030u + (uint16_t)SDSPI_LastError());
            (void)f_close(&s_file);
            s_open = s_mounted = 0u;
            break;
        }
        s_tail += chunk;
        s_written += chunk;
        s_since_sync += chunk;
        if (s_status == 0xE023u)
        {
            s_status = 0u;   /* 首个数据块写成功：SD 工作正常 */
        }
        budget -= chunk;
        if (s_since_sync >= SD_SYNC_BYTES)
        {
            fr = f_sync(&s_file);
            if (fr != FR_OK)
            {
                s_errors++;
                s_status = (uint16_t)(0xE030u + (uint16_t)SDSPI_LastError());
                (void)f_close(&s_file);
                s_open = s_mounted = 0u;
                break;
            }
            s_since_sync = 0u;
        }
    }
}

void SDLOG_Task(void)
{
    uint32_t now = HAL_GetTick();
    uint32_t used;

    if(full) return;
    static uint32_t checked;
    if(s_open && !limit && now-checked>=250u){
        checked=now;
        if(space_check() && free_mib<2){
            if(sd_loop && first_owned && first_owned<file_id){
                char name[16];
                make_name(first_owned,name);
                if(f_unlink(name)==FR_OK){first_owned++;space_check();}
            }
            if(free_mib<2){
                recording=0;
                limit=1;
                s_status=0xE040;
            }
        }
    }
    if(!limit && s_open && s_head-s_tail<SD_FLUSH_THRESHOLD && back_pending)
        Bench_Backfill(file_id);
    if(!recording && s_head==s_tail && (!back_pending || limit)){
        if(s_open){
            if(f_close(&s_file)!=FR_OK){s_errors++;s_status=0xE030;}
            s_open=0;
        }
        return;
    }
    if(s_mounted==0 && s_open==0 && s_errors && now-s_last_ms>=500u) SDSPI_Reset();
    if ((s_mounted == 0u) || (s_open == 0u))
    {
        if ((now - s_last_ms) >= 500u)
        {
            s_last_ms = now;
            if (s_mounted == 0u)
            {
                if (SDSPI_Ready() == 0u)
                {
                    s_status = 0xE020u;   /* 正在尝试初始化卡 */
                    if (SDSPI_Init() != 0)
                    {
                        s_status = 0xE010u;   /* SPI 无响应/引脚映射不对 */
                    }
                }
                if (SDSPI_Ready() != 0u)
                {
                    s_status = 0xE021u;       /* 卡初始化成功，开始挂载 */
                    if (sd_mount() == 0)
                    {
                        s_status = 0xE022u;   /* 挂载成功，开始建文件 */
                        if (sd_open_file() == 0)
                        {
                            s_status = 0xE023u;   /* 文件已建，等待首个数据块写入 */
                        }
                    }
                }
            }
            else if (s_open == 0u)
            {
                if (sd_open_file() != 0)
                {
                    /* 建文件也失败：整个重新来（卡重新初始化 + 重新挂载） */
                    s_mounted = 0u;
                }
            }
        }
    }
    if (s_open == 0u)
    {
        return;
    }

    used = s_head - s_tail;
    if (!recording || (used >= SD_FLUSH_THRESHOLD) || ((used > 0u) && ((now - s_last_ms) >= 100u)))
    {
        s_last_ms = now;
        sd_flush_once(SD_FLUSH_BUDGET);
        if ((s_head == s_tail) && (s_since_sync > 0u))
        {
            if(f_sync(&s_file)!=FR_OK){s_errors++;s_status=0xE030;s_open=s_mounted=0;}
            s_since_sync = 0u;
        }
    }
}

uint8_t SDLOG_IsReady(void)
{
    return (uint8_t)((s_mounted != 0u) && (s_open != 0u));
}

uint8_t SDLOG_Mapping(void)
{
    return SDSPI_Mapping();
}

uint32_t SDLOG_BytesWritten(void)
{
    return s_written;
}

uint32_t SDLOG_Drops(void)
{
    return s_drops;
}

uint32_t SDLOG_Errors(void)
{
    return s_errors;
}

uint16_t SDLOG_StatusCode(void)
{
    return s_status;
}



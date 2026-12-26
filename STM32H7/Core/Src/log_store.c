/**
 * 传感器帧循环记录器实现
 */
#include "log_store.h"
#include "bench.h"
#include "frame_queue.h"
#include "w25n01g.h"
#include "usart.h"
#include "fw_version.h"
#include "epath_tx.h"
#include "main.h"
#include <string.h>
#include "imu_app.h"
#include "ads1220.h"
#include "sd_log.h"
volatile uint32_t recording=1,record_hz=1000,stream_hz=1000;

#define DATA_START_PAGE   W25N_PAGES_PER_BLOCK          /* 从块 1 开始（块 0 留给会话头） */
#define PAGE_MAGIC        0x45504C47u                  /* 'EPLG' */
#define HDR_MAGIC         0x45504844u                  /* 'EPHD' */
#define HDR_VERSION       1u

static LogInfo_t s_info;
static uint8_t   s_page_buf[W25N_PAGE_SIZE];
static uint32_t generation;
static uint32_t s_last_append_ms;
static uint8_t s_started;

/* 前进到下一个块；若当前块坏或擦除失败则继续跳，直到找到可用块 */
static int enter_block(uint16_t block)
{
    uint16_t b = block;

    while (b < W25N_BLOCK_COUNT)
    {
        if (W25N_IsBadBlock(b))
        {
            s_info.bad_blocks++;
            b++;
            continue;
        }
        /* Leave unrecognized first pages intact, including legacy ePath logs. */
        uint32_t mark[3]={0};
        if(W25N_Footer(b*64u,mark)!=0 ||
           !((mark[0]==PAGE_MAGIC && mark[1]==~mark[2]) ||
             (mark[0]==0xffffffffu && mark[1]==0xffffffffu && mark[2]==0xffffffffu))){
            b++;
            continue;
        }
        if (W25N_BlockErase(b) != W25N_OK)
        {
            s_info.errors++;
            b++;
            continue;
        }
        s_info.block = b;
        return W25N_OK;
    }
    return W25N_ERR_IO;
}

int LOG_Init(void)
{
    memset(&s_info, 0, sizeof(s_info));
    memset(s_page_buf, 0xFF, sizeof(s_page_buf));
    s_info.page = DATA_START_PAGE;
    s_info.block = 0xFFFFu;
    s_info.buf_used = 0u;
    s_started = 0u;

    if (W25N_Init() != W25N_OK)
    {
        s_info.nand_ok = 0u;
        s_info.ready = 0u;
        return -1;
    }

    s_info.nand_ok = 1u;
    {
        W25N_Id_t id = W25N_GetId();
        s_info.mfr = id.manufacturer;
        s_info.dev = id.device;
    }

    /* First-page footer identifies the newest block without touching OOB. */
    uint16_t next=1;
    for(uint16_t b=1;b<W25N_BLOCK_COUNT;b++){
        uint32_t h[3]={0};
        if(W25N_Footer(b*64u,h)!=0) continue;
        if(h[0]==PAGE_MAGIC && h[2]==~h[1] && h[1]>generation){
            generation=h[1];
            next=b+1;
        }
    }
    if(next==W25N_BLOCK_COUNT) next=1;
    if (enter_block(next) != W25N_OK && enter_block(1u)!=W25N_OK)
    {
        s_info.ready = 0u;
        return -2;
    }
    s_info.page = (uint16_t)(s_info.block * W25N_PAGES_PER_BLOCK);

    s_started = 1u;
    s_info.ready = 1u;
    return 0;
}

void LOG_Flush(void)
{
    uint16_t frames;

    if (!s_started || (s_info.buf_used == 0u))
    {
        return;
    }

    frames = (uint16_t)(s_info.buf_used / LOG_FRAME_SIZE);
    uint32_t footer[]={PAGE_MAGIC, generation+1u, ~(generation+1u), frames};
    memcpy(s_page_buf+2016,footer,sizeof footer);
    if(W25N_PageProgram(s_info.page,s_page_buf,W25N_PAGE_SIZE,NULL,0)!=W25N_OK){
        s_info.errors++;
        s_info.ready=s_started=0;
        s_info.buf_used=0;
        return;
    }
    generation++;
    Bench_Page(s_info.page,generation);
    s_info.pages_written++;
    s_info.buf_used = 0u;
    memset(s_page_buf, 0xFF, sizeof(s_page_buf));

    /* 前进到下一页；跨块时先擦除新块 */
    if(++s_info.page==0) s_info.page=DATA_START_PAGE;
    if(s_info.page%W25N_PAGES_PER_BLOCK==0){
        if(enter_block(s_info.page/W25N_PAGES_PER_BLOCK)!=W25N_OK && enter_block(1)!=W25N_OK){
            s_info.ready=s_started=0;
            s_info.errors++;
            return;
        }
        s_info.page=s_info.block*W25N_PAGES_PER_BLOCK;
    }
}

void LOG_Append(const void *frame, uint16_t len)
{
    if (!s_started || (frame == NULL) || (len != LOG_FRAME_SIZE))
    {
        return;
    }

    if ((uint32_t)s_info.buf_used + len > (uint32_t)LOG_FRAMES_PER_PAGE * LOG_FRAME_SIZE)
    {
        LOG_Flush();
    }

    if(!s_started) return;
    memcpy(&s_page_buf[s_info.buf_used], frame, len);
    s_info.buf_used = (uint16_t)(s_info.buf_used + len);
    s_info.frames++;
    s_last_append_ms = HAL_GetTick();
}

void LOG_Tick(void)
{
    if (!s_started)
    {
        return;
    }
    if ((s_info.buf_used > 0u) && ((HAL_GetTick() - s_last_append_ms) > 1000u))
    {
        LOG_Flush();
    }
}

const LogInfo_t *LOG_Info(void)
{
    return &s_info;
}

/* ======================= 数据导出 ======================= */
/* PC 端命令：DUMP <起始页> <页数>\n
 * 输出格式：每页先发 4 字节头 {'P','G',页号高,页号低}，紧跟 2048 字节页数据。
 * PC 端把页数据按顺序拼起来就是一个 .tcp 文件（页间 0xFF 填充会被帧解析器自动跳过）。 */

#define DUMP_CHUNK   64u          /* 每次发送 64 字节，约 5.5 ms @115200，不打断 100 Hz 采样 */

extern UART_HandleTypeDef huart3;

static char     s_line[40];
static uint8_t  s_line_n;
static volatile uint8_t s_dump_active;
static volatile uint8_t pending;
static char request[40];
static uint8_t  s_dump_stage;      /* 0=发页头, 1=发页数据 */
static uint16_t s_dump_page;
static uint16_t s_dump_remain;
static uint16_t s_dump_off;
static uint8_t  s_dump_buf[W25N_PAGE_SIZE];

static void dump_start(uint16_t page, uint16_t count)
{
    if (count == 0u)
    {
        return;
    }
    /* 先把 RAM 里没落盘的尾巴写进 NAND，否则导出会缺最后不足一页的帧 */
    LOG_Flush();
    s_dump_page = page;
    s_dump_remain = count;
    s_dump_stage = 0u;
    s_dump_off = 0u;
    s_dump_active = 1u;
}

static int number(const char **p,unsigned *out){
    const char *s=*p;
    *out=0;
    while(**p>='0' && **p<='9'){
        *out=*out*10+*(*p)++-'0';
        if(*out>65535) return 0;
    }
    return *p!=s;
}
int LOG_Execute(const char *line){
    if(!strcmp(line,"STOPDUMP")){s_dump_active=0;return 1;}
    if(s_dump_active) return 0;
    if(!strcmp(line,"STOP")){
        recording=0;
        uint8_t frame[LOG_FRAME_SIZE];
        while(FRAME_Pop(frame,sizeof frame)) LOG_Append(frame,sizeof frame);
        LOG_Flush();
        return 1;
    }
    if(!strcmp(line,"START")){
        if(!recording){
            if(SDLOG_Full()) return 0;
            IMU_ResetYaw(); recording=1;
        }
        return 1;
    }
    if(!strncmp(line,"TX ",3)){
        const char *p=line+3;
        unsigned hz;
        if(!number(&p,&hz)||*p||hz>1000) return 0;
        stream_hz=hz;
        return 1;
    }
    if(!strncmp(line,"DUMP ",5)){
        const char *p=line+5;
        unsigned a,b;
        if(!number(&p,&a)||(*p!=' ' && *p!=',')) return 0;
        p++;
        if(!number(&p,&b)||*p||!b||a<DATA_START_PAGE||
           a+b>W25N_TOTAL_PAGES||!s_info.nand_ok||recording) return 0;
        dump_start(a,b);
        return 1;
    }
    return Bench_Control(line);
}

void LOG_RxByte(uint8_t c)
{
    static uint8_t discard;
    if ((c == '\n') || (c == '\r'))
    {
        if(discard){discard=s_line_n=0;return;}
        if (s_line_n > 0u)
        {
            s_line[s_line_n] = '\0';
            if(!pending){memcpy(request,s_line,sizeof request);__DMB();pending=1;}
            s_line_n = 0u;
        }
        return;
    }
    if(discard || c<32 || c>126){discard=1;return;}
    if (s_line_n < (uint8_t)(sizeof(s_line) - 1u))
    {
        s_line[s_line_n++] = (char)c;
    }
    else
    {
        discard=1;
    }
}

void LOG_DumpStep(void)
{
    if(pending && EPATH_TxSpace()>=768){
        __DMB();
        if(!s_dump_active || !strcmp(request,"STOPDUMP")){
            int ok=LOG_Execute(request);
            Bench_Reply(request,ok);
        }
        __DMB();
        pending=0;
    }
    if (!s_dump_active)
    {
        return;
    }

    if (s_dump_stage == 0u)
    {
        if(EPATH_TxSpace()<4) return;
        if (W25N_PageRead(s_dump_page, s_dump_buf, W25N_PAGE_SIZE) != W25N_OK){
            s_info.errors++;
            s_dump_active=0;
            Bench_Reply("READ",0);
            return;
        }
        uint8_t hdr[4];
        uint8_t ok;
        hdr[0] = (uint8_t)'P';
        hdr[1] = (uint8_t)'G';
        hdr[2] = (uint8_t)(s_dump_page >> 8);
        hdr[3] = (uint8_t)(s_dump_page & 0xFFu);
        /* 走 DMA 队列，和 1 kHz 实时流共用发送通道；环形缓冲满了下轮再试 */
        ok = (EPATH_TxPush(hdr, 4u) == 4u) ? 1u : 0u;
        if (ok != 0u)
        {
            s_dump_stage = 1u;
            s_dump_off = 0u;
        }
        return;
    }

    {
        uint16_t n = (uint16_t)(W25N_PAGE_SIZE - s_dump_off);
        if (n > DUMP_CHUNK)
        {
            n = DUMP_CHUNK;
        }
        if (EPATH_TxSpace() < n)
        {
            return;   /* 环形缓冲暂时不够，下个循环再试 */
        }
        if (EPATH_TxPush(&s_dump_buf[s_dump_off], n) != n)
        {
            return;   /* 下个循环再试 */
        }
        s_dump_off = (uint16_t)(s_dump_off + n);
    }

    if (s_dump_off >= W25N_PAGE_SIZE)
    {
        s_dump_page++;
        /* uint16_t wraps at the 65536-page device boundary. */
        s_dump_stage = 0u;
        s_dump_off = 0u;
        if (s_dump_remain > 0u)
        {
            s_dump_remain--;
        }
        if (s_dump_remain == 0u)
        {
            s_dump_active = 0u;
        }
    }
}

uint8_t LOG_IsDumping(void)
{
    return s_dump_active;
}

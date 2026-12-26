/* Block 0 reserved. Pages contain up to 36 ePath frames and a 32-byte footer. */
#ifndef __LOG_STORE_H
#define __LOG_STORE_H

#include <stdint.h>

#define LOG_FRAME_SIZE       56u
#define LOG_FRAMES_PER_PAGE  (2048u / LOG_FRAME_SIZE)   /* 36 */

typedef struct
{
    uint8_t  ready;          /* NAND 初始化成功且记录已启动 */
    uint8_t  nand_ok;        /* 芯片 ID 校验通过 */
    uint8_t  mfr;
    uint8_t  dev;
    uint16_t page;           /* 当前写入页号 */
    uint16_t block;          /* 当前写入块号 */
    uint16_t buf_used;       /* 页缓冲已用字节 */
    uint32_t frames;         /* 本次上电写入帧数 */
    uint32_t pages_written;
    uint32_t errors;
    uint32_t bad_blocks;     /* 扫描过程中跳过的坏块数 */
} LogInfo_t;

/* 初始化 NAND、扫描块序号、准备数据区 */
int  LOG_Init(void);

/* 追加一帧（56 字节）。缓冲区满时自动落页 */
void LOG_Append(const void *frame, uint16_t len);

/* 强制把页缓冲落盘（空闲时调用，避免最后一页数据滞留） */
void LOG_Flush(void);

/* 空闲超时自动落页：主循环里每周期调用 */
void LOG_Tick(void);

/* ---- 数据导出（PC 经 ESP32 发命令 DUMP <起始页> <页数>） ---- */
/* 串口收到的每个字节喂进来，内部按行解析命令 */
extern volatile uint32_t recording, record_hz, stream_hz;
int LOG_Execute(const char *line);
void LOG_RxByte(uint8_t c);

/* 导出状态机：主循环里每周期调用一次，每次最多发一小块，不阻塞采样 */
void LOG_DumpStep(void);

/* 是否正在导出：为 1 时组帧侧应暂停向 ESP32 发实时帧，避免导出流和帧流混包 */
uint8_t LOG_IsDumping(void);

const LogInfo_t *LOG_Info(void);

#endif /* __LOG_STORE_H */

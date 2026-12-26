#ifndef __SD_LOG_H
#define __SD_LOG_H

#include <stdint.h>

#ifndef EPATH_ENABLE_SD
#define EPATH_ENABLE_SD   1
#endif

#ifdef __cplusplus
extern "C" {
#endif

/* Mount card, create a new MTxxxx.BIN file. 1=ready */
unsigned SDLOG_Full(void);
unsigned SDLOG_FreeMiB(void);
unsigned SDLOG_Pending(void);
extern uint32_t sd_loop;
uint8_t SDLOG_Init(void);

/* Append raw bytes (ISR context). Safe if not ready (counts drop). */
void SDLOG_Push(const void *data, uint16_t len);

/* Drain ring to SD (call from main loop). */
void SDLOG_Task(void);

uint8_t SDLOG_IsReady(void);
uint8_t SDLOG_Mapping(void);
uint32_t SDLOG_BytesWritten(void);
uint32_t SDLOG_Drops(void);
uint32_t SDLOG_Errors(void);
/* 0 = 正常；非 0 为写进帧 last_err 的诊断码（0xE010 起） */
uint16_t SDLOG_StatusCode(void);

#ifdef __cplusplus
}
#endif

#endif /* __SD_LOG_H */

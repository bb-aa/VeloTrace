/**
 * frame_queue.h - 1 kHz frame queue between the sampling ISR and the main
 * loop (which writes to NAND and SD).
 */
#ifndef __FRAME_QUEUE_H
#define __FRAME_QUEUE_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define FRAME_QUEUE_SLOTS   1024u   /* ~1 s of 1 kHz frames */

void FRAME_Init(void);
uint8_t FRAME_Push(const void *frame, uint16_t len);  /* ISR context */
uint8_t FRAME_Pop(void *frame, uint16_t len);         /* main loop */
uint16_t FRAME_Count(void);
uint32_t FRAME_Drops(void);

#ifdef __cplusplus
}
#endif

#endif /* __FRAME_QUEUE_H */

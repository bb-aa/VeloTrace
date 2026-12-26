/**
 * epath_tx.h - non-blocking USART3 TX (DMA + ring buffer)
 *
 * Used by the 1 kHz frame builder (TIM6 ISR) and by the NAND dump state
 * machine (main loop). Both only enqueue bytes; the DMA engine drains the
 * ring in the background.
 */
#ifndef __EPATH_TX_H
#define __EPATH_TX_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Initialise the DMA channel for USART3 TX and link it to huart3. */
void EPATH_TxInit(void);

/* Enqueue bytes (ISR-safe). Returns the number of bytes accepted. */
uint16_t EPATH_TxPush(const uint8_t *data, uint16_t len);

/* Free space in the ring (bytes). */
uint16_t EPATH_TxSpace(void);

/* Bytes accepted since init (diagnostic). */
uint32_t EPATH_TxBytes(void);

/* Frames/bytes refused because the ring was full (diagnostic). */
uint32_t EPATH_TxDrops(void);

#ifdef __cplusplus
}
#endif

#endif /* __EPATH_TX_H */

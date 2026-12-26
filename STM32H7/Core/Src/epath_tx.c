/**
 * epath_tx.c - non-blocking USART3 TX: ring buffer + DMA1 Stream0
 *
 * The ring is placed in AXI SRAM (section .ram_dma) because DMA1 cannot
 * reach DTCM (0x20000000) on STM32H7.
 *
 * Concurrency: producers are the TIM6 ISR (frame stream), the EXTI2 ISR and
 * the main loop (dump chunks). All ring updates run with interrupts masked
 * for a few microseconds; DMA is kicked from the producer or from the
 * transfer-complete callback.
 */
#include "epath_tx.h"
#include "usart.h"
#include "main.h"

#include <string.h>

#define TX_RING_SIZE   4096u
#define TX_RING_MASK   (TX_RING_SIZE - 1u)

static uint8_t s_ring[TX_RING_SIZE] __attribute__((section(".ram_dma"), aligned(32)));

static volatile uint16_t s_head;      /* producer index */
static volatile uint16_t s_tail;      /* next byte to hand to DMA */
static volatile uint16_t s_inflight;  /* bytes currently in DMA */
static volatile uint32_t s_kick_ms;   /* 最近一次启动 DMA 的时刻 */
static volatile uint32_t s_bytes;
static volatile uint32_t s_drops;

static DMA_HandleTypeDef s_hdma_tx;

/* Begin a DMA transfer if the link is idle and the ring has data.
 * Must be called with interrupts masked. */
static void tx_kick_locked(void)
{
    uint16_t len;

    if (s_inflight != 0u)
    {
        /* 看门狗：DMA 超过 50 ms 还没完成，认为完成中断丢了 -> 强制复位发送通路 */
        if ((HAL_GetTick() - s_kick_ms) > 50u)
        {
            (void)HAL_UART_AbortTransmit(&huart3);
            s_tail = (uint16_t)((s_tail + s_inflight) & TX_RING_MASK);
            s_inflight = 0u;
        }
        else
        {
            return;
        }
    }
    if (s_head == s_tail)
    {
        return;
    }

    if (s_head > s_tail)
    {
        len = (uint16_t)(s_head - s_tail);
    }
    else
    {
        len = (uint16_t)(TX_RING_SIZE - s_tail);
    }

    s_inflight = len;
    s_kick_ms = HAL_GetTick();
    SCB_CleanDCache_by_Addr((uint32_t *)&s_ring[s_tail & ~31u], (int32_t)((len+(s_tail&31u)+31u)&~31u));
    if (HAL_UART_Transmit_DMA(&huart3, &s_ring[s_tail], len) != HAL_OK)
    {
        s_inflight = 0u;
    }
}

void EPATH_TxInit(void)
{
    __HAL_RCC_DMA1_CLK_ENABLE();

    memset(&s_hdma_tx, 0, sizeof(s_hdma_tx));
    s_hdma_tx.Instance = DMA1_Stream0;
    s_hdma_tx.Init.Request = DMA_REQUEST_USART3_TX;
    s_hdma_tx.Init.Direction = DMA_MEMORY_TO_PERIPH;
    s_hdma_tx.Init.PeriphInc = DMA_PINC_DISABLE;
    s_hdma_tx.Init.MemInc = DMA_MINC_ENABLE;
    s_hdma_tx.Init.PeriphDataAlignment = DMA_PDATAALIGN_BYTE;
    s_hdma_tx.Init.MemDataAlignment = DMA_MDATAALIGN_BYTE;
    s_hdma_tx.Init.Mode = DMA_NORMAL;
    s_hdma_tx.Init.Priority = DMA_PRIORITY_HIGH;
    s_hdma_tx.Init.FIFOMode = DMA_FIFOMODE_DISABLE;
    s_hdma_tx.Init.FIFOThreshold = DMA_FIFO_THRESHOLD_FULL;
    s_hdma_tx.Init.MemBurst = DMA_MBURST_SINGLE;
    s_hdma_tx.Init.PeriphBurst = DMA_PBURST_SINGLE;

    if (HAL_DMA_Init(&s_hdma_tx) != HAL_OK)
    {
        Error_Handler();
    }
    __HAL_LINKDMA(&huart3, hdmatx, s_hdma_tx);

    HAL_NVIC_SetPriority(DMA1_Stream0_IRQn, 5, 0);
    HAL_NVIC_EnableIRQ(DMA1_Stream0_IRQn);
}

uint16_t EPATH_TxPush(const uint8_t *data, uint16_t len)
{
    uint32_t primask;
    uint16_t head;
    uint16_t tail;
    uint16_t free_bytes;
    uint16_t first;
    uint16_t accepted;

    if ((data == NULL) || (len == 0u))
    {
        return 0u;
    }

    primask = __get_PRIMASK();
    __disable_irq();

    head = s_head;
    tail = s_tail;
    if (tail > head)
    {
        free_bytes = (uint16_t)(tail - head - 1u);
    }
    else
    {
        free_bytes = (uint16_t)(TX_RING_SIZE - head + tail - 1u);
    }

    accepted = (len > free_bytes) ? 0u : len;
    if (accepted > 0u)
    {
        first = (uint16_t)(TX_RING_SIZE - head);
        if (first > accepted)
        {
            first = accepted;
        }
        memcpy(&s_ring[head], data, first);
        if (accepted > first)
        {
            memcpy(&s_ring[0], data + first, (uint16_t)(accepted - first));
        }
        s_head = (uint16_t)((head + accepted) & TX_RING_MASK);
        s_bytes += accepted;
    }
    if (accepted < len)
    {
        s_drops += (uint32_t)(len - accepted);
    }
    /* 每次都尝试启动 DMA：即使本次没塞进新数据，也要给之前失败的启动一次重试机会 */
    tx_kick_locked();

    __set_PRIMASK(primask);
    return accepted;
}

uint16_t EPATH_TxSpace(void)
{
    uint32_t primask;
    uint16_t head;
    uint16_t tail;
    uint16_t free_bytes;

    primask = __get_PRIMASK();
    __disable_irq();
    head = s_head;
    tail = s_tail;
    if (tail > head)
    {
        free_bytes = (uint16_t)(tail - head - 1u);
    }
    else
    {
        free_bytes = (uint16_t)(TX_RING_SIZE - head + tail - 1u);
    }
    __set_PRIMASK(primask);
    return free_bytes;
}

uint32_t EPATH_TxBytes(void)
{
    return s_bytes;
}

uint32_t EPATH_TxDrops(void)
{
    return s_drops;
}

/* USART3 TC / DMA completion -> advance tail, start next chunk */
void HAL_UART_TxCpltCallback(UART_HandleTypeDef *huart)
{
    uint32_t primask;

    if (huart->Instance != USART3)
    {
        return;
    }

    primask = __get_PRIMASK();
    __disable_irq();
    s_tail = (uint16_t)((s_tail + s_inflight) & TX_RING_MASK);
    s_inflight = 0u;
    tx_kick_locked();
    __set_PRIMASK(primask);
}

/* DMA1 Stream0 IRQ: forward to HAL (needed for UART TX completion path) */
void DMA1_Stream0_IRQHandler(void)
{
    HAL_DMA_IRQHandler(&s_hdma_tx);
}


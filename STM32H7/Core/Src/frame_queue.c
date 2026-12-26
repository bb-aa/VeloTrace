/**
 * frame_queue.c - fixed-slot ring buffer (56-byte ePath frames).
 * Single producer (TIM6 ISR), single consumer (main loop).
 * Stored in AXI SRAM to keep DTCM free for the stack/fast data.
 */
#include "frame_queue.h"
#include "epath.h"

#include <string.h>

#define SLOT_SIZE   56u
#define SLOT_COUNT  FRAME_QUEUE_SLOTS
#define SLOT_MASK   (SLOT_COUNT - 1u)

typedef char FrameSlotSizeCheck[(EPATH_FRAME_SIZE == SLOT_SIZE) ? 1 : -1];

static uint8_t s_slots[SLOT_COUNT][SLOT_SIZE] __attribute__((section(".ram_axi"), aligned(32)));

static volatile uint16_t s_head;   /* producer */
static volatile uint16_t s_tail;   /* consumer */
static volatile uint32_t s_drops;

void FRAME_Init(void)
{
    s_head = 0u;
    s_tail = 0u;
    s_drops = 0u;
}

uint8_t FRAME_Push(const void *frame, uint16_t len)
{
    uint16_t next;

    if ((frame == NULL) || (len != SLOT_SIZE))
    {
        return 0u;
    }
    next = (uint16_t)((s_head + 1u) & SLOT_MASK);
    if (next == s_tail)
    {
        s_drops++;
        return 0u;
    }
    memcpy(s_slots[s_head], frame, SLOT_SIZE);
    s_head = next;
    return 1u;
}

uint8_t FRAME_Pop(void *frame, uint16_t len)
{
    if ((frame == NULL) || (len != SLOT_SIZE))
    {
        return 0u;
    }
    if (s_head == s_tail)
    {
        return 0u;
    }
    memcpy(frame, s_slots[s_tail], SLOT_SIZE);
    s_tail = (uint16_t)((s_tail + 1u) & SLOT_MASK);
    return 1u;
}

uint16_t FRAME_Count(void)
{
    return (uint16_t)((s_head - s_tail) & SLOT_MASK);
}

uint32_t FRAME_Drops(void)
{
    return s_drops;
}


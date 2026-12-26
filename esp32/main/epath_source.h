#pragma once

#include "epath_protocol.h"
#include "esp_err.h"

typedef enum {
    EPATH_SRC_NONE = 0,
    EPATH_SRC_STM32,

} epath_src_t;

esp_err_t epath_source_init(void);

/* 取下一帧（调用频率由发送节拍决定） */
epath_src_t epath_source_next(epath_frame_t *out);

/* 清空待转发队列（STREAM ON 时调用，丢掉离线期间堆积的旧帧） */
void epath_source_clear_queue(void);
uint32_t epath_source_queue_drops(void);

/* 统计：UART 上收到的合法帧数 / CRC 或格式错误计数 / 收到的原始字节数 */
uint32_t epath_source_uart_frames(void);
uint32_t epath_source_uart_errors(void);
uint32_t epath_source_uart_bytes(void);

void epath_source_stop(void);
int epath_source_live(void);

uint32_t epath_depth(void);
uint32_t epath_high_water(void);

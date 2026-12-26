#include "epath_source.h"

#include <string.h>
#include "stream_decoder.h"

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/queue.h"
#include "driver/uart.h"
#include "driver/gpio.h"
#include "esp_timer.h"
#include "esp_log.h"
#include "sdkconfig.h"

static const char *TAG = "epath_src";

/* 原理图 P2：ESP32-C3 SuperMini U4
 *   pin2 GPIO6 -> STM32 PD8 / USART3_TX   (本端 RX)
 *   pin3 GPIO7 -> STM32 PD9 / USART3_RX   (本端 TX)
 */
#define EPATH_UART_PORT     UART_NUM_1
#define EPATH_UART_TX_GPIO  GPIO_NUM_7
#define EPATH_UART_RX_GPIO  GPIO_NUM_6
#define EPATH_UART_RX_BUF   8192

/* 1 kHz 帧队列：UART 任务独立入队，TCP 任务逐帧取出转发。
 * 队列 1536 帧 ≈ 1536 ms 缓冲，防止 TCP 背压时丢帧。 */
#define EPATH_QUEUE_LEN     1536

static QueueHandle_t s_q;

static volatile uint32_t last_ms, s_uart_frames, s_uart_errors, s_uart_bytes, s_q_drops;
static volatile int subscribed;
static volatile uint32_t high_water;

static void uart_pump_once(void)
{
    static stream_decoder_t decoder;
    uint8_t tmp[256];
    int n;
    while((n=uart_read_bytes(EPATH_UART_PORT,tmp,sizeof tmp,0))>0){
        s_uart_bytes+=(uint32_t)n;
        for(int i=0;i<n;i++){
            epath_frame_t f;
            int result=stream_byte(&decoder,tmp[i],&f);
            if(result<0) s_uart_errors++;
            if(result!=1) continue;
            last_ms=(uint32_t)(esp_timer_get_time()/1000);
            s_uart_frames++;
            if(subscribed){
                if(xQueueSend(s_q,&f,0)!=pdTRUE) s_q_drops++;
                unsigned depth=uxQueueMessagesWaiting(s_q);
                if(depth>high_water) high_water=depth;
            }
        }
    }
}

/* 独立的高优先级 UART 任务：不受 TCP 发送阻塞影响 */
static void uart_task(void *arg)
{
    (void)arg;
    for (;;) {
        uart_pump_once();
        vTaskDelay(1);
    }
}

esp_err_t epath_source_init(void)
{
    const uart_config_t cfg = {
        .baud_rate  = CONFIG_EPATH_UART_BAUD,
        .data_bits  = UART_DATA_8_BITS,
        .parity     = UART_PARITY_DISABLE,
        .stop_bits  = UART_STOP_BITS_1,
        .flow_ctrl  = UART_HW_FLOWCTRL_DISABLE,
        .source_clk = UART_SCLK_DEFAULT,
    };

    esp_err_t err = uart_driver_install(EPATH_UART_PORT, EPATH_UART_RX_BUF, 0, 0, NULL, 0);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "uart_driver_install: %s", esp_err_to_name(err));
        return err;
    }
    ESP_ERROR_CHECK(uart_param_config(EPATH_UART_PORT, &cfg));
    ESP_ERROR_CHECK(uart_set_pin(EPATH_UART_PORT, EPATH_UART_TX_GPIO, EPATH_UART_RX_GPIO,
                                 UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE));



    s_q = xQueueCreate(EPATH_QUEUE_LEN, sizeof(epath_frame_t));
    if (s_q == NULL) {
        ESP_LOGE(TAG, "frame queue alloc failed");
        return ESP_ERR_NO_MEM;
    }
    if (xTaskCreate(uart_task, "epath_uart", 4096, NULL, 6, NULL) != pdPASS) {
        ESP_LOGE(TAG, "uart task create failed");
        return ESP_ERR_NO_MEM;
    }

    ESP_LOGI(TAG, "UART1 ready: tx=GPIO%d rx=GPIO%d %d 8N1 (dedicated task)",
             EPATH_UART_TX_GPIO, EPATH_UART_RX_GPIO, CONFIG_EPATH_UART_BAUD);
    return ESP_OK;
}

void epath_source_stop(void){subscribed=0;}
void epath_source_clear_queue(void){
    subscribed=0;
    xQueueReset(s_q);
    s_q_drops=high_water=0;
    subscribed=1;
}
epath_src_t epath_source_next(epath_frame_t *out){
    return xQueueReceive(s_q,out,0)==pdTRUE?EPATH_SRC_STM32:EPATH_SRC_NONE;
}
uint32_t epath_source_queue_drops(void){return s_q_drops;}
uint32_t epath_source_uart_frames(void){return s_uart_frames;}
uint32_t epath_source_uart_errors(void){return s_uart_errors;}
uint32_t epath_source_uart_bytes(void){return s_uart_bytes;}
int epath_source_live(void){
    return s_uart_frames && (uint32_t)(esp_timer_get_time()/1000)-last_ms<500u;
}

uint32_t epath_depth(void){return uxQueueMessagesWaiting(s_q);}
uint32_t epath_high_water(void){return high_water;}

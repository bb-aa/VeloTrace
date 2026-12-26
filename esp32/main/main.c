/*
 * ePath C3 网关
 *
 * 硬件（嘉立创 1111 板卡）：
 *   U4 = ESP32-C3 SuperMini
 *     pin16 5V   <- JP1 "WIFI 5V LINK"（闭合时由板卡 5V 供电）
 *     pin15 GND  <- 共地
 *     pin2  GPIO6 <- STM32 PD8 / USART3_TX   (UART1 RX)
 *     pin3  GPIO7 -> STM32 PD9 / USART3_RX   (UART1 TX)
 *
 * 软件：
 *   SoftAP "ESP32A" / "12345678"，本机 192.168.4.1
 *   TCP 8080 上按 ePath-1.1 帧协议上报 56 字节小端帧
 *   UART1 收到 STM32 的合法帧就转发，无有效帧时不生成数据
 */
#include <stdio.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs_flash.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "sdkconfig.h"

#include "epath_protocol.h"
#include "epath_source.h"
#include "epath_server.h"

static const char *TAG = "epath";

static void status_task(void *arg)
{
    (void)arg;
    for (;;) {
        ESP_LOGI(TAG, "client=%d frames_sent=%lu uart_frames=%lu uart_err=%lu",
                 epath_server_client_online(),
                 (unsigned long)epath_server_frames_sent(),
                 (unsigned long)epath_source_uart_frames(),
                 (unsigned long)epath_source_uart_errors());
        vTaskDelay(pdMS_TO_TICKS(10000));
    }
}

void app_main(void)
{
    ESP_ERROR_CHECK(nvs_flash_init());

    int st = epath_protocol_selftest();
    if (st != 0) {
        ESP_LOGE(TAG, "ePath protocol selftest failed: %d", st);
        return;
    }
    ESP_LOGI(TAG, "ePath-1.1 frame = %d bytes, crc16(0x%04X) selftest ok",
             EPATH_FRAME_SIZE, EPATH_CRC_INIT);

    ESP_ERROR_CHECK(epath_source_init());
    ESP_ERROR_CHECK(epath_server_start());

    xTaskCreate(status_task, "epath_stat", 3072, NULL, 2, NULL);

    ESP_LOGI(TAG, "ready: join \"%s\" then connect 192.168.4.1:%d",
             CONFIG_EPATH_WIFI_SSID, CONFIG_EPATH_TCP_PORT);
}

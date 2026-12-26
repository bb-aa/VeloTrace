/*
 * Wi-Fi SoftAP + ePath TCP 服务端。
 * 上位机（EESIX ePath V1.1）连到 ESP32A，再连 192.168.4.1:8080。
 * 连接后上位机会发 "STREAM ON\n" 开始取流，并每 5 秒发 "STATUS\n"。
 */
#pragma once

#include "esp_err.h"

esp_err_t epath_server_start(void);

/* 供状态打印：当前是否有上位机在线 */
int epath_server_client_online(void);

/* 已发送帧数 */
uint32_t epath_server_frames_sent(void);

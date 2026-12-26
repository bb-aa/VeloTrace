#include "epath_server.h"

#include <string.h>
#include <stdio.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <arpa/inet.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_wifi.h"
#include "esp_mac.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "sdkconfig.h"

#include "epath_protocol.h"
#include "epath_source.h"

static const char *TAG = "epath_srv";

#define EPATH_CMD_MAX           128
#define EPATH_TCP_TASK_STACK    12288

static volatile int s_client_online;
static volatile uint32_t s_frames_sent;

/* ------------------------------------------------------------------ Wi-Fi */

static void wifi_event_handler(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    (void)data;
    if (base != WIFI_EVENT) {
        return;
    }
    if (id == WIFI_EVENT_AP_STACONNECTED) {
        wifi_event_ap_staconnected_t *e = (wifi_event_ap_staconnected_t *)data;
        ESP_LOGI(TAG, "station joined " MACSTR, MAC2STR(e->mac));
    } else if (id == WIFI_EVENT_AP_STADISCONNECTED) {
        wifi_event_ap_stadisconnected_t *e = (wifi_event_ap_stadisconnected_t *)data;
        ESP_LOGI(TAG, "station left " MACSTR, MAC2STR(e->mac));
    }
}

static esp_err_t wifi_ap_start(void)
{
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());

    esp_netif_t *ap = esp_netif_create_default_wifi_ap();
    if (ap == NULL) {
        return ESP_FAIL;
    }

    wifi_init_config_t init_cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init_cfg));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID,
                                               &wifi_event_handler, NULL));

    wifi_config_t wifi_cfg;
    memset(&wifi_cfg, 0, sizeof(wifi_cfg));
    strlcpy((char *)wifi_cfg.ap.ssid, CONFIG_EPATH_WIFI_SSID, sizeof(wifi_cfg.ap.ssid));
    wifi_cfg.ap.ssid_len = (uint8_t)strlen(CONFIG_EPATH_WIFI_SSID);
    strlcpy((char *)wifi_cfg.ap.password, CONFIG_EPATH_WIFI_PASSWORD,
            sizeof(wifi_cfg.ap.password));
    wifi_cfg.ap.channel = 1;
    wifi_cfg.ap.max_connection = 4;
    wifi_cfg.ap.authmode = WIFI_AUTH_WPA2_PSK;
    wifi_cfg.ap.pmf_cfg.required = false;

    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_AP));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_AP, &wifi_cfg));
    /* Short-range bench: avoid HT40 and aggregation on busy 2.4 GHz. */
    ESP_ERROR_CHECK(esp_wifi_set_protocol(WIFI_IF_AP, WIFI_PROTOCOL_11B | WIFI_PROTOCOL_11G));
    ESP_ERROR_CHECK(esp_wifi_set_bandwidth(WIFI_IF_AP,WIFI_BW20));
    ESP_ERROR_CHECK(esp_wifi_start());
    ESP_ERROR_CHECK(esp_wifi_set_max_tx_power(34));
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));

    ESP_LOGI(TAG, "SoftAP \"%s\" up, ip 192.168.4.1, tcp port %d",
             CONFIG_EPATH_WIFI_SSID, CONFIG_EPATH_TCP_PORT);
    return ESP_OK;
}

/* ------------------------------------------------------------- 网络收发 */

static int send_all(int fd, const void *data, size_t len)
{
    const uint8_t *p = (const uint8_t *)data;
    size_t sent = 0;
    int64_t start=esp_timer_get_time();
    while (sent < len) {
        if(esp_timer_get_time()-start>3000000) return -1;
        int n = send(fd, p + sent, len - sent, 0);
        if (n > 0) {
            sent += (size_t)n;
            continue;
        }
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == ENOMEM || errno == ENOBUFS)) {
            vTaskDelay(1);
            continue;
        }
        return -1;
    }
    return 0;
}

static void send_status(int fd)
{
    char line[352];
    long up_s = (long)(esp_timer_get_time() / 1000000);

    int n = snprintf(line, sizeof(line),
                     "STATUS {\"ssid\":\"%s\",\"ip\":\"192.168.4.1\",\"port\":%d,"
                     "\"src\":\"%s\",\"frames\":%lu,\"uart_frames\":%lu,\"uart_bytes\":%lu,"
                     "\"q_drops\":%lu,"
                     "\"uart_err\":%lu,\"up_s\":%ld,\"queued\":%lu,\"peak\":%lu,\"batch\":8,\"ch\":1,\"bw\":20,\"tx_qdbm\":34}\n",
                     CONFIG_EPATH_WIFI_SSID, CONFIG_EPATH_TCP_PORT,
                     epath_source_live() ? "stm32" : "idle",
                     (unsigned long)s_frames_sent,
                     (unsigned long)epath_source_uart_frames(),
                     (unsigned long)epath_source_uart_bytes(),
                     (unsigned long)epath_source_queue_drops(),
                     (unsigned long)epath_source_uart_errors(),
                     up_s,(unsigned long)epath_depth(),(unsigned long)epath_high_water());
    if (n > 0) {
        send_all(fd, line, (size_t)((n < (int)sizeof(line)) ? n : (int)sizeof(line) - 1));
    }
}

/* --------------------------------------------------------------- 客户端 */

static void serve_client(int fd)
{
    uint8_t buf[256];
    char cmd[EPATH_CMD_MAX];
    size_t cmd_len = 0;
    int stream_on=0, discard=0;
    int64_t oldest=0;
    /* Also support clients that just connect and listen. */
    int autostart=1;
    int64_t deadline=esp_timer_get_time()+500000;

    struct sockaddr_in peer;
    socklen_t peer_len = sizeof(peer);

    /* 非阻塞读，靠 vTaskDelay 让出 CPU */
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0) {
        fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    }

    if (getpeername(fd, (struct sockaddr *)&peer, &peer_len) == 0) {
        ESP_LOGI(TAG, "client connected: %s:%d", inet_ntoa(peer.sin_addr), ntohs(peer.sin_port));
    }
    s_client_online = 1;

    send_status(fd);

    for (;;) {
        if(autostart && esp_timer_get_time()>=deadline){
            autostart=0;
            epath_source_clear_queue();
            stream_on=1;
        }
        int n = recv(fd, buf, sizeof(buf), 0);
        if (n > 0) {
            int i;
            for (i = 0; i < n; i++) {
                char c = (char)buf[i];
                if (c == '\r') {
                    continue;
                }
                if (c == '\n') {
                    if(discard){discard=0;cmd_len=0;continue;}
                    cmd[cmd_len] = '\0';
                    if (cmd_len > 0) {
                        if (strcmp(cmd, "STREAM ON") == 0) {
                            autostart=0;
                            if(!stream_on) epath_source_clear_queue();
                            stream_on=1;
                            ESP_LOGI(TAG, "stream ON");
                        } else if (strcmp(cmd, "STREAM OFF") == 0) {
                            oldest=0;
                            autostart=stream_on=0;
                            epath_source_stop();
                            ESP_LOGI(TAG, "stream OFF");
                        } else if (strcmp(cmd, "STATUS") == 0) {
                            send_status(fd);
                        }
                    }
                    cmd_len = 0;
                    continue;
                }
                if(!c) discard=1;
                if (cmd_len + 1 < sizeof(cmd)) {
                    cmd[cmd_len++] = c;
                } else {
                    discard=1;
                }
            }
            continue;
        }
        if (n == 0) {
            ESP_LOGI(TAG, "client closed");
            break;
        }
        if (errno != EAGAIN && errno != EWOULDBLOCK) {
            ESP_LOGW(TAG, "recv errno=%d", errno);
            break;
        }

        if (!stream_on) {

            vTaskDelay(1);
        } else {
            /* Wait for 8 samples or 8 ms, whichever comes first.
             * Catch up immediately after a stall, keeping writes below 512 bytes. */
            uint32_t queued=epath_depth();
            if(!queued){oldest=0;vTaskDelay(1);continue;}
            int64_t now=esp_timer_get_time();
            if(!oldest) oldest=now;
            if(queued<8 && now-oldest<8000){
                vTaskDelay(1);
                continue;
            }
            epath_frame_t batch[8];
            unsigned count=0;
            while(count<8 && epath_source_next(&batch[count])==EPATH_SRC_STM32) count++;
            oldest=0;
            if(count && send_all(fd,batch,count*sizeof(batch[0]))!=0) break;
            s_frames_sent+=count;
        }
    }

    epath_source_stop();
    s_client_online = 0;
    ESP_LOGI(TAG, "client disconnected");
}

/* --------------------------------------------------------------- 任务 */

static void server_task(void *arg)
{
    (void)arg;

    int srv = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (srv < 0) {
        ESP_LOGE(TAG, "socket: errno=%d", errno);
        vTaskDelete(NULL);
        return;
    }

    int opt = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons(CONFIG_EPATH_TCP_PORT);

    if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        ESP_LOGE(TAG, "bind: errno=%d", errno);
        close(srv);
        vTaskDelete(NULL);
        return;
    }
    if (listen(srv, 2) != 0) {
        ESP_LOGE(TAG, "listen: errno=%d", errno);
        close(srv);
        vTaskDelete(NULL);
        return;
    }
    ESP_LOGI(TAG, "TCP server listening on %d", CONFIG_EPATH_TCP_PORT);

    for (;;) {
        struct sockaddr_in peer;
        socklen_t len = sizeof(peer);
        int cli = accept(srv, (struct sockaddr *)&peer, &len);
        if (cli < 0) {
            ESP_LOGW(TAG, "accept: errno=%d", errno);
            vTaskDelay(pdMS_TO_TICKS(100));
            continue;
        }
        {
            int one = 1;
            setsockopt(cli, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
            int idle=5, interval=2, probes=3;
            setsockopt(cli,SOL_SOCKET,SO_KEEPALIVE,&one,sizeof(one));
            setsockopt(cli,IPPROTO_TCP,TCP_KEEPIDLE,&idle,sizeof(idle));
            setsockopt(cli,IPPROTO_TCP,TCP_KEEPINTVL,&interval,sizeof(interval));
            setsockopt(cli,IPPROTO_TCP,TCP_KEEPCNT,&probes,sizeof(probes));
            {
                int snd = 32768;
                setsockopt(cli, SOL_SOCKET, SO_SNDBUF, &snd, sizeof(snd));
            }
        }
        serve_client(cli);
        close(cli);
    }
}

esp_err_t epath_server_start(void)
{
    esp_err_t err = wifi_ap_start();
    if (err != ESP_OK) {
        return err;
    }

    BaseType_t ok = xTaskCreate(server_task, "epath_tcp", EPATH_TCP_TASK_STACK, NULL, 5, NULL);
    return ok == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}

int epath_server_client_online(void)
{
    return s_client_online;
}

uint32_t epath_server_frames_sent(void)
{
    return s_frames_sent;
}

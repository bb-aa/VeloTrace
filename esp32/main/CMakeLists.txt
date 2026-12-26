idf_component_register(
    SRCS
        "main.c"
        "epath_protocol.c"
        "epath_source.c"
        "epath_server.c"
    INCLUDE_DIRS "."
    REQUIRES
        esp_wifi
        esp_netif
        nvs_flash
        esp_event
        esp_driver_uart
        esp_driver_gpio
        esp_timer
        lwip
)

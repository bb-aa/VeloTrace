# MOTO 实时 Wi-Fi 网关 · ESP32-C3

本工程位于 damo1/esp32，基于现有 espdamo/epath_c3 单独开发，配套 STM32 2.1.2 和 EESIX ePath V1.1。只接收和转发实时数据。上位机停止录制不会停止 STM32 板载记录。这里没有模拟数据源、远程改参、NAND 或 SD 历史下载功能。

## 首次运行

1. 使用 U4 ESP32-C3 SuperMini（4 MB）。按 PCB 交接资料，使用模块自身 USB 供电前先断开 JP1，避免与主板 5 V 并供。确认模块与 STM32 共地，PD8（USART3 TX）接 GPIO6（UART1 RX）。GPIO7 对应 PD9，当前不下发控制命令。串口为 921600、8N1。ST-LINK 用于 STM32，C3 请使用自身 USB 数据口。
2. 本机已有构建产物。PowerShell 切换到本目录后，先用 [System.IO.Ports.SerialPort]::GetPortNames() 查看串口。核实 ESP32-C3 对应的端口，例如 COM7，执行 `.\flash.ps1 -Port COM7`。此操作会覆盖 ESP32 上的引导程序、分区表和应用。只有需要重新构建时才先执行 .\build.ps1。其他电脑可在 ESP-IDF 6.1 终端进入工程目录执行 idf.py build 和 idf.py -p COM7 flash。脚本不自动选择串口。
3. 电脑连接 ESP32A，台架默认口令 12345678。无需互联网。使用前可通过 idf.py menuconfig 在 ePath 网关配置中修改弱口令并重新编译烧录。服务为单客户端 TCP，地址 192.168.4.1，端口 8080。
4. 打开 EESIX.exe，进入「设备 → ePath Wi-Fi」，点击「连接并记录」，选择本机数据目录。看设备窗口的有效帧数和 Roll 曲线。启动默认模拟曲线不能作为实板证据。停止后用「打开记录」选择刚生成的 epath- 子目录回放或导出 CSV。
5. 建议先记录 10 秒静置，再缓慢倾斜板子并回正。STM32 的 TX 为 1000 时，10 秒约 1 万帧，检查 CRC、序号缺口和 q_drops。断开再连时会清掉旧队列。位移及应变未接时忽略对应读数，航向仍可能漂移。

## 协议与排查

- 连接时返回一行 STATUS JSON。收到 STREAM ON 换行后立即开始推送。只连接不发命令时约 500 ms 后自动推送，STREAM OFF 可暂停，STATUS 可查询。命令以 LF 或 CRLF 结束。
- 保留 STM32 的 56 字节小端帧、原序号和时间戳，头为 55 AA 01，前 54 字节做 CRC16，初值 FFFF，多项式 1021。每批最多 8 帧，队列 1536 帧。积压超出队列容量会计数，不保证无线零丢包。
- src 为 idle 表示近 500 ms 没有合法帧。uart_bytes 不增长时检查 GPIO6、共地和 STM32 TX 输出；字节增长但 uart_frames 不增长时检查波特率及协议。uart_err 统计无效候选帧，q_drops 是本次推流队列溢出，frames 是累计 TCP 发送帧数。
- 已通过 ESP-IDF 6.1 构建。运行 python tests/check.py 需要 GCC。7 份本地历史 TCP 文件中 7275 帧与独立解码结果逐字节相同，损坏帧和丢字节重同步测试通过。此项只覆盖解析逻辑，真实 Wi-Fi 速率及稳定性待实测。

## 固件布局

使用 build/flash_args 列出的三个文件。bootloader/bootloader.bin 写 0x0，partition_table/partition-table.bin 写 0x8000，moto_epath.bin 写 0x10000。请勿将应用单文件写到 0x0。


## 2.1.3 近距离台架配置

网关使用 2.4 GHz 信道 1、20 MHz、802.11b/g，发射功率上限参数为 34（单位 0.25 dBm）。为减小突发等待，每批最多 8 帧即 448 字节，收到第一帧后最多主动等待约 8 ms。无线传输、系统调度和上位机绘制还会增加延迟。限定功率后远距离性能需要另测。

- 在 ePath 中点击「设备 → ePath Wi-Fi → 连接并记录」，目录选 E:\desk\MOTO\damo1\ceshi。每次测试创建独立子目录。
- 设备状态 queued 是排队帧数，peak 是本次推流的最高排队帧数，q_drops 为队列溢出计数。配合上位机的序号缺口和 CRC 判断记录是否完整。
- 如需复测，先关闭上位机连接，在本工程目录中执行 python tests/wifi_stress.py 120。脚本独占一个客户端，写入 bench_日期_时间 目录，结束后自动释放。result.json 保存每秒接收量、间隔统计、序号缺口、设备状态。stream.tcp 是原始字节流。

# MOTO PCB1_1 台架固件 2.1.2

从 DAMO/STM32H743 的 HAL、FatFs 和 ePath 工程派生。以 test_41/test_4/pcb/PCB1_1.epcb2 的网络为准。Keil 工程位于 MDK-ARM/STM32H743.uvprojx。使用 ARM Compiler 6.16 和 moto.sct。用 PowerShell 执行 .\build.ps1 可重建，结果见 verify.log。请勿使用 DAMO 的旧 ioc 覆盖此工程。

## 首次验证

1. 仅用于台架。上电后自动记录，NAND 会按块循环擦写。先备份重要数据，使用已格式化的空 FAT32 卡。固件不自动格式化。未校准前保持板静止，电桥保持基准载荷。
2. 对照交接资料核实 J8 极性与电源，检查 3V3、VDD-MCU 和 3V3_ADC。P1 从 1 到 4 是 VTref、SWDIO、SWCLK、GND。用 SWD 下载前确认板内原固件已备份。PD2 正常每秒闪一次，PD3 记录且 SD 文件已打开时亮，SD 不可用且 NAND 就绪时快闪。灯效不能证明数据完整。
3. Keil 观察 tick_count、max_step_us、missed_deadlines、adc[0/1].count、s_info（各模块同名变量需按源文件区分）。目标是 TIM6 每秒约 1000 次，max_step_us 小于 1000，missed_deadlines 为零。检查 sd_log、epath_tx 和 frame_queue 的 s_drops。检查静止时竖直加速度接近零。时间在中断服务或读取时取得，含中断延迟。
4. 先记录 60 秒，发送 STOP 并等 SD 队列排空和文件关闭后再断电。将 MT0001.BIN 复制到电脑，执行 python audit.py MT0001.BIN --csv result.csv。检查各流计数、平均 Hz、序号缺口和最大间隔。IMU 未带序号，需检查间隔。序号缺口不能发现所有硬件漏中断。用逻辑分析仪同时测 PE2、PE15 对照数据文件。再做长时间、断网、拔卡及恢复测试。
5. python -B test_audit.py 仅验证合成数据解析和异常检测。未进行板上测试。

## 接口与负载

25 MHz HSE，系统 400 MHz，AHB 200 MHz，APB 100 MHz。TIM2 微秒时间戳约 71.58 分钟回绕，TIM6 每毫秒轮询 BMI088。SPI2 PB13/14/15，PB12、PD0 片选。SPI4 PE12/13/14，位移 PE11/PE2，电桥 PE10/PE15。SPI3 PC10/11/12，PD4 片选。SPI1 PA5/6/7，PA4 片选，初始 390.625 kHz，数据 25 MHz。

USART3 PD8/PD9，921600 8N1。实时沿用 56 字节 ePath 1.1，默认 56 kB/s。命令为大写 ASCII，每条以换行结束，带 @OK 或 @ERR 回执。逐条发送，避免命令队列繁忙时丢失。ESP32 需另有透传固件。

| 命令示例 | 含义 |
|---|---|
| STOP、START | 停止或恢复本地记录，恢复时重置相对航向，采样和实时发送继续 |
| TX 500 | 发送 0 至 1000 Hz，0 关闭实时流 |
| REC 500 | 统一记录 1 至 1000 Hz，不改变原始流 |
| POS 2000、BRG 1000 | 分别设置转换率，支持 20、40、45、90、175、180、330、350、600、660、1000、1200、2000 SPS |
| DUMP 64 1、STOPDUMP | 先 STOP，再按物理页导出 NAND 或停止。每页 PG 加大端页号和 2048 字节，导出时暂停实时流 |

## SD 二进制格式

各记录均为小端。默认理论 164000 B/s，256 KiB 环形缓存约 1.6 秒。文件按 MT0001.BIN 递增。遇到错误请保留原文件，检查短写和断电导致的残缺尾记录。

| 标签 | 字节 | Python struct 格式及含义 |
|---|---|---|
| POS1、BRG1 | 16 | <4sIIi 标签、微秒、序号、带符号 ADC 码 |
| IMU1 | 24 | <4sI7h2x 标签、微秒、三轴加速度、三轴角速度、温度原码及填充 |
| REC1 | 76 | <4sIIIf56s 标签、IMU/位移/电桥微秒、竖直加速度 m/s²、ePath 帧。读取前检查帧内通道有效位 |

NAND 只备份统一帧。保留块 0，块 1 至 1023 循环。每页最多 36 帧，偏移 2016 处四个小端 uint32 为魔数、序号、反码和帧数。启动扫描块首页，从最新块的下一块开始。旧版数据没有新版标记，不保证迁移或保留。断电可能损失未同步缓存。

## 尚待验证或实现

本版按 [STM32 逐项验收](STM32验收.md) 测试。默认 400 MHz。独立串口默认关闭，参数保存在 SD 卡，补写限本次上电期间的统一帧。

## Keil 台架调试

当前工程默认启用 Core/Inc/debug_data.h 中的 MOTO_DEBUG_ENABLE。设置为 0 并重新构建可移除 DebugData、快照和采样率统计。原有定时器诊断计数仍保留。

下载启用调试的固件，运行后在 Watch 1 展开 DebugData。旧调试会话需要退出并重新加载 AXF。若观察窗口为空，在 Enter expression 输入 DebugData。勾选 View → Periodic Window Update 可在运行时刷新。需要十进制时取消 Watch 右键菜单的 Hexadecimal Display。

主循环约每 100 ms 发布一次快照，采样率使用至少 1 秒的 TIM2 时间差和计数增量计算。Rate_Window_us 非零后再读频率。暂停或单步会影响统计，恢复全速后至少等待两个刷新周期（建议 3 秒）。

| 分组 | 如何判断 |
|---|---|
| System | CPU_MHz 为系统时钟配置值。Tick_Hz 目标 1000，Max_Time_us 目标小于 1000，Timeout_Count 目标 0。ADC_Errors 和 ADC_Saturated 是两路合计。 |
| ADS1220_POS、ADS1220_BRIDGE | Config_OK 表示配置回读和启动成功。Online 表示配置成功且近期有样本。Count 应增长，默认 Sample_Hz 接近 2000。Raw_Value 为带符号原码，输入悬空时无物理意义。 |
| BMI088 | Online 反映最近读取状态，Calibrated 表示零偏采样完成。Sample_Hz 指成功轮询频率。加速度单位 g，角速度为 °/s，姿态为 °，温度为 ℃，竖直加速度为 m/s²。 |
| Storage | NAND_OK 表示就绪，NAND_Pages 为成功编程页数，需另做读回验证。无卡时 SD_OK 为 0，RAM 写满后 SD_Drops 会增加，单位为字节。Queue_Drops 为 NAND 队列丢帧数。 |
| UART | TX_Bytes 为进入 DMA 发送队列的字节数，TX_Dropped_Bytes 为入队失败的字节数。 |

Online 和 Sample_Hz 只反映固件读数情况。判断输入准确度还需接入已知信号。主循环长时间阻塞时快照会延迟，先确认 Uptime_ms 正在增长。

## BMI088 自动恢复排查

旧版静止台架对照，TIM6 318599 次，BMI088 成功 318517 次，恢复 2 次，SPI 采样错误 0，超时 0。旧版未区分 ID 错误和连续全零。旧版静止航向仍有漂移，独立跟踪。

当前源代码需要退出旧调试会话、在 Keil 中 Rebuild 并下载，再进入 Debug。不要用旧 AXF 解析新固件，DebugData 结构已改变。BMI088_check.hex 是独立构建的排查版。无需 SD 卡。连续全速运行，启动后 10 秒、5 分钟和 15 分钟分别记录 DebugData.BMI088，调试时避免单步和反复暂停。

| 字段 | 判断 |
|---|---|
| ID_Mismatches / Last_Bad_ID | 成功传输但 ID 不等于 0x1E 的次数和最后异常值 |
| ID_SPI_Errors / SPI_Errors | ID 事务失败次数 / 原始样本事务失败次数 |
| ID_Retry_OK | 有短暂 ID 异常但在连续三次失败前恢复的事件数 |
| Zero_Run_Max | 读到三轴加速度同时为零的最长连续样本数 |
| Recoveries / Recovery_Failures | 已成功恢复次数 / 初始化重试失败次数 |
| Last_Reason | 0 未触发，1 三次 ID 检查失败，2 连续 50 次加速度全零，3 连续三次样本传输失败，4 初始配置失败 |
| Last_Status | 最近初始化或恢复结果。0 成功，1 SPI 错误，2 ID 不符，3 配置回读异常 |
| Last_Fault_ms / Recovering / Skipped_Ticks | 上次触发时间（开机毫秒）、当前是否恢复中、因未就绪跳过的调度次数 |

建议验收时 Online=1，Sample_Hz 约 1000，所有错误和恢复次数保持零。若 ID_Retry_OK 增长，请保留异常值，并用逻辑分析仪核对 PB12、PB13、PB14、PB15 与 PD0。恢复成功仅反映重新配置通过，不证明硬件无异常。静止时同时记录 Yaw 的起止值。

## 静止航向修订版

请退出旧调试会话后重新构建主工程并下载。heading_check.hex 与 BMI088_check.hex 均为历史版本。旧会话能读时先记录 Recoveries、Skipped_Ticks、Last_Reason、Uptime_ms 和 Yaw，复位会丢失累计数据。

启动时静置至少 3 秒。DebugData.BMI088.Calibrated 和 Stationary 应变成 1，Calib_Samples 达到 2000。校准完成前不累计航向。检查 Sample_Hz、Bias_Z_dps、Recoveries、Skipped_Ticks，记录静止第 10 秒和第 5 分钟的 Yaw。再缓慢旋转约 90°，检查 Stationary 退出、角度方向和幅度，停稳后应保持相对角度。START 从停录恢复时清零航向。

陀螺低通带宽调至 230 Hz，固件仍以 1 kHz 读取。静止判定使用 500 ms 的加速度及角速度统计，已经静止后，持续低于约 0.75 °/s 的旋转或很短的小角度动作可能被判为静止，慢动作显示可能延迟约半秒。无外部参考，输出仅表示相对航向。test_heading.c 为合成输入测试，无法代替硬件复测。




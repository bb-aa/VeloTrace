# STM32 2.1.2 逐项验收

本次只测 STM32。打开 MDK-ARM/STM32H743.uvprojx，用工程生成的固件。旧版 heading_check.hex 和 BMI088_check.hex 不含这些功能。默认开机即记录，NAND 循环写会覆盖旧数据，保留重要数据后再上电运行。

## 第一项  主控和调度

进 Debug 后按 F5，板子平放。Watch 1 添加 DebugData，展开 System，等 5 秒。读数用十进制。无需连接传感器、SD 卡或无线模块。

| 字段 | 预期 |
|---|---|
| CPU_MHz | 400 |
| Uptime_ms、Tick_Count | 持续增长 |
| Tick_Hz | 约 1000，建议先按 990 到 1010 判断 |
| Max_Time_us | 小于 1000 |
| Timeout_Count | 0 |

未插卡时 LOAD 快闪且 SD_Status 为 0xE010 可以预期。SD_Drops 会因 RAM 缓存装满而增长，原始样本不能完整保存。先确认本项再进行下一项。

## 后续顺序

| 项目 | 操作和判据 |
|---|---|
| 2 BMI088 静置 | 保持静止，BMI088.Online、Calibrated、Stationary 应为 1，Sample_Hz 约 1000。StaticTest 在开机至少 5 秒且校准静止后自动开始。State 0 等待、1 计时、2 结束、3 中途离线或运动。2 仅表示完成。记录 Change_deg、Peak_to_peak_deg、Samples，5 分钟约 30 万样本，Recoveries、Skipped、Timeouts、SPI_Errors 应为 0。另查 BMI088.Recovery_Failures。State 3 用命令 4 重测。 |
| 3 动态姿态 | 静置结束后旋转约 90°，检查 Yaw 变化与方向，再分别倾斜检查 Roll、Pitch。相对航向无绝对参考。 |
| 4 双 ADC | ADS1220_POS 和 ADS1220_BRIDGE 分别看 Online、Config_OK、Count、Sample_Hz。目标各约 2000 SPS。悬空只验证通信，不判定量值。 |
| 5 启停及 NAND | Storage.NAND_OK 为 1，NAND_Pages 增长，NAND_Errors 和 Queue_Drops 为 0。记下 Bench.NAND_Next_Page，等它递增后用命令 1 停录，命令 5 读刚才记下的已写页。Result 为 1 且 Verified_Frames 为 1 至 36，代表页尾和帧 CRC 通过。命令 2 恢复。 |
| 6 调速及 DMA | 命令 11 设 500，观察 UART.TX_Bytes 每秒约增加 28000，TX_Dropped_Bytes 不增长。恢复 1000。分别改变两路 ADC 速率并看实测值，再恢复 2000。 |
| 7 RTC | 命令 17 设置本地日期时间，查 Bench.RTC_Valid、Date_YYYYMMDD、Time_HHMMSS。内部 LSI 时钟，掉电走时待测。 |
| 8 SD 和保存 | 备好 FAT32 空卡后重启，查 Storage.SD_OK、SD_Bytes、SD_Errors、SD_Drops。停录等 SD_Closed=1、SD_Buffer_Bytes=0、Pending_Pages=0，确认无错误再断电。检查 MT 文件。命令 15 设待机再用 16 保存，带同一卡重启检查。复原自动启动并保存。 |
| 9 故障与容量 | 测试卡上验证短暂写故障后的 Pending_Pages 下降和 Lost_Pages。RB 文件仅含统一帧，可能与主文件重叠，补写索引只在本次上电有效。低于 2 MiB 时默认停录，短写报 E040，换卡后重启。循环模式只回收本次挂载中连续创建的已关闭 16 MiB 分段，不能释放时停录。 |
| 10 传感器 | 接好后再执行 20 至 23。Sensors 下检查有效位、Travel_mm 和 Force_N。两点线性换算只供调试，需用第三个已知位置或载荷复核，车架应变与后减震受力关系尚未验证。原始记录格式保持不变。 |

## Watch 1 控制

另加 DebugCmd，保持运行。按十进制写入 Value 和 Extra，最后写 Code。命令处理后 Code 自动清零。看 DebugData.Bench.Completed 增长、Last_Command 对应、Result 为 1 成功或 2 拒绝。调试快照约每 100 ms 更新一次。请勿直接写 DebugData。

| Code | 参数与作用 |
|---|---|
| 1 / 2 | 停录 / 恢复记录，恢复时相对航向清零。停录后实时流仍运行 |
| 3 / 4 | 航向清零 / 重新开始静置测试 |
| 5 | Value 为已写物理页号，停录后只读核验 |
| 10 / 11 / 12 | Value 分别为统一记录、实时输出、IMU 原始落盘 Hz，范围 1 至 1000，实时允许 0。姿态轮询固定 1000 Hz |
| 13 / 14 | 位移 / 电桥 SPS，可选 20、40、45、90、175、180、330、350、600、660、1000、1200、2000 |
| 15 / 16 | Value 0 待机或 1 自动记录 / 保存参数到卡上双份配置文件，无卡保存失败 |
| 17 | Value 填 YYYYMMDD，Extra 填 HHMMSS，按十进制 |
| 18 | 停录且文件关闭、缓存为空后设置。0 满卡停止，1 允许循环删除本次记录段。仅用专用测试卡 |
| 20 / 21 | 采集位移零点 / 采集已知行程点，21 的 Value 为行程微米 |
| 22 / 23 | 电桥空载去皮 / 采集参考载荷点，23 的 Value 为毫牛。两点操作取当前样本，保持稳定后执行 |

独立调试输出默认关闭。确认 J9 PD5 未被占用后可编译定义 MOTO_J9_DEBUG=1，USART2 TX 115200 8N1 每秒输出状态。实板测试详见同目录的 BMI088静置复测.md。

## 2.1.2 航向判定

已确认静止时，三轴角速度任一轴相对零偏超过 12 °/s，连续达到 3 个样本才快速退出并补回起始积分。孤立的 1 至 2 个越界样本不进入航向积分。若只有加速度幅值超出 0.9 至 1.1 g，最多暂时排除 100 个连续加速度样本，这段时间仍统计角速度。有效加速度样本不足半窗时退出静止。普通运动使用 500 个样本的统计，退出静止的均值门限为 0.75 °/s，重新进入需两个合格窗口，均值门限 0.40 °/s。零偏跟踪只在更严格的静止条件下进行。

Watch 中 DebugData.Motion_Exits 是运动触发退出次数，Rejected_Spikes 是暂时排除的越界样本数，Motion_Reason 保存最近一次退出依据。1 为角速度峰值，2 为加速度幅值，3 为角速度均值，4 为角速度方差，5 为加速度方差。采样中断或复位另查 Skipped_Ticks 与 Uptime_ms。

动态复测时先读初值，沿水平面旋转约 90°，记录方向和角度变化，静置 10 秒后转回，再测回零误差。另做慢转验证。静止保持相对角度，不能提供绝对方位，极慢或短促的动作可能漏检。


#pragma once
#include <stdint.h>
void Bench_Init(void);
void Bench_Task(void);
int Bench_Control(const char *cmd);
void Bench_Reply(const char *cmd,int ok);
void Bench_Page(uint16_t page,uint32_t generation);
void Bench_Backfill(unsigned file_id);
int SDLOG_HasMedia(void);
int SDLOG_MountConfig(void);
extern uint32_t back_pending, back_lost;
extern volatile uint32_t imu_log_hz;


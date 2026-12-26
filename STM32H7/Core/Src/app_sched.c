/**
 * app_sched.c - 1 kHz sampling scheduler.
 *
 * TIM6 (APB1 timer clock 200 MHz / 200 = 1 MHz, ARR 999) fires every 1 ms:
 *   IMU_AppFastStep() -> BMI088 read + attitude update
 *   IMU_AppStep()     -> build ePath frame, enqueue TX + storage
 *
 * ADS1220 conversions are driven by their own DRDY EXTI2 interrupt.
 */
#include "debug_data.h"
#include "app_sched.h"
#include "main.h"
#include "imu_app.h"
#include "ads1220.h"

static void tim6_init(void)
{
    __HAL_RCC_TIM6_CLK_ENABLE();

    TIM6->CR1 = 0u;
    TIM6->PSC = 199u;   /* 200 MHz / 200 = 1 MHz */
    TIM6->ARR = 999u;   /* 1000 counts -> 1 kHz update */
    TIM6->EGR = TIM_EGR_UG;   /* load PSC/ARR */
    TIM6->SR = 0u;
    TIM6->DIER = TIM_DIER_UIE;

    HAL_NVIC_SetPriority(TIM6_DAC_IRQn, 4, 0);
    HAL_NVIC_EnableIRQ(TIM6_DAC_IRQn);

    TIM6->CR1 = TIM_CR1_CEN;
}

void APP_SchedInit(void)
{
    ADS1220_EnableDrdyIrq();
    tim6_init();
}

/* 1 kHz sampling ISR */
volatile uint32_t tick_count, max_step_us, missed_deadlines;
void TIM6_DAC_IRQHandler(void)
{
    if ((TIM6->SR & TIM_SR_UIF) != 0u)
    {
        TIM6->SR = 0u;
        uint32_t begin=TIM2->CNT;
        tick_count++;
        IMU_AppFastStep();
        IMU_AppStep();
        uint32_t elapsed=TIM2->CNT-begin;
        if(elapsed>max_step_us) max_step_us=elapsed;
        if(TIM6->SR & TIM_SR_UIF) missed_deadlines++;
    }
}

#if MOTO_DEBUG_ENABLE
#include "log_store.h"
#include "frame_queue.h"
#include "sd_log.h"
#include "epath_tx.h"

/* Keep the debugger-visible object in SWD-accessible AXI SRAM. */
volatile DebugSnapshot DebugData __attribute__((section(".ram_axi"), aligned(32)));

static uint32_t rate_hz(uint32_t count, uint32_t previous, uint32_t window_us)
{
    return (uint32_t)(((uint64_t)(count-previous)*1000000u + window_us/2u)/window_us);
}

/* Called from the foreground. TIM2 and all counters use unsigned wraparound. */
void Debug_Update(void)
{
    static DebugSnapshot live;
    static uint32_t last_ms, start_us, base[4];
    static uint8_t started;
    uint32_t now = HAL_GetTick();
    if (started && now-last_ms < 100u) return;
    last_ms = now;
    uint32_t us = TIM2->CNT;
    live.System.Tick_Count = tick_count;
    Debug_ReadIMU(&live.BMI088);
    Debug_ReadADC(0, &live.ADS1220_POS);
    Debug_ReadADC(1, &live.ADS1220_BRIDGE);
    uint32_t dt = us-start_us;
    if (!started || dt >= 1000000u) {
        if (started) {
            live.System.Rate_Window_us = dt;
            live.System.Tick_Hz = rate_hz(live.System.Tick_Count,base[0],dt);
            live.BMI088.Sample_Hz = rate_hz(live.BMI088.Count,base[1],dt);
            live.ADS1220_POS.Sample_Hz = rate_hz(live.ADS1220_POS.Count,base[2],dt);
            live.ADS1220_BRIDGE.Sample_Hz = rate_hz(live.ADS1220_BRIDGE.Count,base[3],dt);
        }
        started = 1;
        start_us = us;
        base[0] = live.System.Tick_Count;
        base[1] = live.BMI088.Count;
        base[2] = live.ADS1220_POS.Count;
        base[3] = live.ADS1220_BRIDGE.Count;
    }
    live.System.CPU_MHz = SystemCoreClock/1000000u;
    live.System.Uptime_ms = now;
    live.System.Max_Time_us = max_step_us;
    live.System.Timeout_Count = missed_deadlines;
    live.System.Recording = recording;
    live.System.ADC_Errors = ADS1220_GetErrors();
    live.System.ADC_Saturated = ADS1220_GetSaturated();
    const LogInfo_t *nand = LOG_Info();
    live.Storage.NAND_OK = nand->nand_ok && nand->ready;
    live.Storage.NAND_Pages = nand->pages_written;
    live.Storage.NAND_Errors = nand->errors;
    live.Storage.Queue_Drops = FRAME_Drops();
    live.Storage.SD_OK = SDLOG_IsReady();
    live.Storage.SD_Status = SDLOG_StatusCode();
    live.Storage.SD_Bytes = SDLOG_BytesWritten();
    live.Storage.SD_Drops = SDLOG_Drops();
    live.Storage.SD_Errors = SDLOG_Errors();
    live.UART.TX_Bytes = EPATH_TxBytes();
    live.UART.TX_Dropped_Bytes = EPATH_TxDrops();
    extern void Debug_Motion(DebugSnapshot *);
    Debug_Motion(&live);
    Bench_Debug(&live);
    DebugData = live;
    SCB_CleanDCache_by_Addr((uint32_t *)&DebugData, (sizeof(DebugData)+31u)&~31u);
}
#endif

#ifndef MOTO_DEBUG_DATA_H
#define MOTO_DEBUG_DATA_H

#ifndef MOTO_DEBUG_ENABLE
#define MOTO_DEBUG_ENABLE 1
#endif

#if MOTO_DEBUG_ENABLE
#include <stdint.h>

typedef struct {
    uint32_t Online, Config_OK, Count, Sample_Hz;
    int32_t Raw_Value;
} DebugADC;

typedef struct {
    uint32_t Online, Calibrated, Count, Sample_Hz, SPI_Errors;
    float Acc_X, Acc_Y, Acc_Z;    /* g */
    float Gyro_X, Gyro_Y, Gyro_Z; /* deg/s, bias corrected */
    float Roll, Pitch, Yaw, Temp_C, Vertical_mps2;
    uint32_t ID_Mismatches, ID_SPI_Errors, ID_Retry_OK, Last_Bad_ID, Zero_Run_Max;
    uint32_t Recoveries, Recovery_Failures, Last_Reason, Last_Fault_ms;
    uint32_t Last_Status, Recovering, Skipped_Ticks;
    uint32_t Stationary, Calib_Samples;
    float Bias_Z_dps;
} DebugIMU;

typedef struct {
    struct {
        uint32_t CPU_MHz, Uptime_ms, Tick_Count, Tick_Hz, Max_Time_us;
        uint32_t Timeout_Count, Rate_Window_us, Recording, ADC_Errors, ADC_Saturated;
    } System;
    DebugIMU BMI088;
    DebugADC ADS1220_POS, ADS1220_BRIDGE;
    struct {
        uint32_t NAND_OK, NAND_Pages, NAND_Errors, Queue_Drops;
        uint32_t SD_OK, SD_Status, SD_Bytes, SD_Drops, SD_Errors;
    } Storage;
    struct {
        uint32_t TX_Bytes, TX_Dropped_Bytes;
    } UART;
    struct {
        uint32_t State, Elapsed_ms, Samples, Recoveries, Skipped, Timeouts, SPI_Errors;
        float Start_deg, End_deg, Change_deg, Peak_to_peak_deg;
    } StaticTest;
    struct {
        uint32_t Boot_Record, Record_Hz, TX_Hz, IMU_Log_Hz, POS_SPS, Bridge_SPS;
        uint32_t Config_Revision, RTC_Valid, Date_YYYYMMDD, Time_HHMMSS;
        uint32_t Loop_Mode, SD_Free_MiB, SD_Buffer_Bytes, SD_Closed, SD_Full;
        uint32_t Pending_Pages, Lost_Pages, NAND_Next_Page, Last_Command, Result, Completed;
        uint32_t Last_Verified_Page, Verified_Frames;
    } Bench;
    struct {
        int32_t Position_Zero, Position_End, Bridge_Zero, Bridge_Load;
        uint32_t Stroke_um, Reference_mN, Position_Valid, Force_Valid;
        float Travel_mm, Force_N;
    } Sensors;
    uint32_t Motion_Exits, Rejected_Spikes, Motion_Reason;
} DebugSnapshot;

typedef struct {
    uint32_t Code, Value, Extra, Spare[5];
} DebugCommand;
extern volatile DebugCommand DebugCmd;
extern volatile DebugSnapshot DebugData;
void Bench_Debug(DebugSnapshot *out);
void Bench_RestartTest(void);
void Debug_ReadIMU(DebugIMU *out);
void Debug_ReadADC(unsigned channel, DebugADC *out);
void Debug_Update(void);
#else
#define Debug_Update() ((void)0)
#endif
#endif

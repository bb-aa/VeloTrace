/**
 * IMU 应用层实现
 *
 * 数据流：BMI088 原始值 → 物理量 → 减零偏 → 互补滤波 → ePath 帧 → USART3
 */
#include "debug_data.h"
#include "imu_app.h"
#include "bench.h"
#include "imu_health.h"
#include "heading.h"
#include "bmi088.h"
#include "epath.h"
#include "epath_tx.h"
#include "frame_queue.h"
#include "sd_log.h"
#include "ads1220.h"
#include "log_store.h"
#include "main.h"
#include <math.h>
#include <string.h>

/* 1 kHz 全速出帧：TIM6 每 1 ms 中断里依次调 IMU_AppFastStep + IMU_AppStep。
 * 串口 921600 bps，DMA 发送，帧经 ring 交给主循环落盘（NAND/SD）。 */
#define IMU_SAMPLE_DT      0.001f     /* 1000 Hz 采样 */
/* 1 kHz 解算，重力修正时间常数约 0.5 s。原始通道保持不变。 */
#define IMU_FILTER_ALPHA   0.998f
#define IMU_ACC_LP_GAIN    0.0310f /* 约 5 Hz 一阶低通 */

#define RAD_TO_DEG         57.2957795f

static IMU_AppInfo_t s_info;

static Heading heading;
static float s_roll, s_pitch, vertical;
static float s_acc_lp[3];
void IMU_ResetYaw(void)
{
    uint32_t mask=__get_PRIMASK();
    __disable_irq();
    heading_zero(&heading);
#if MOTO_DEBUG_ENABLE
    Bench_RestartTest();
#endif
    __set_PRIMASK(mask);
}
static uint32_t imu_us;
static uint8_t s_attitude_ready;
static float    s_bridge_sum;
static float    s_bridge_tare;
static uint8_t  s_bridge_tare_n;
void IMU_Tare(int32_t raw){
    uint32_t mask=__get_PRIMASK();
    __disable_irq();
    s_bridge_tare=(float)raw;
    s_bridge_tare_n=20;
    __set_PRIMASK(mask);
}
static float    s_bridge_f;
static float    s_pos_f;
static uint8_t  s_ads_f_init;
static uint8_t  s_ads_valid;
/* 3 帧中值滤波，用来压制 SPI 偶发位错误造成的单点尖峰 */
static int16_t s_gyr_ring[3][3];
static uint8_t s_gyr_ring_idx;
static uint8_t s_gyr_ring_n;

static int16_t IMU_Median3(int16_t a, int16_t b, int16_t c)
{
    int16_t t;
    if (a > b) { t = a; a = b; b = t; }
    if (b > c) { b = c; }
    if (a > b) { t = a; a = b; b = t; }
    return b;
}
static ImuHealth health = {.next_probe=1000};
static volatile uint8_t recover;
static uint32_t failures, retry_after;
#if MOTO_DEBUG_ENABLE
static uint32_t last_reason, last_fault_ms, skipped_ticks, last_status;
#endif

static void request_recovery(unsigned reason)
{
    if (!reason) return;
#if MOTO_DEBUG_ENABLE
    last_reason=reason;
    last_fault_ms=HAL_GetTick();
#endif
    retry_after=HAL_GetTick();
    recover=(uint8_t)reason;
}

/* Only the foreground resets the device. TIM6 skips SPI2 until verified. */
void IMU_Service(void)
{
    if (!recover || (int32_t)(HAL_GetTick()-retry_after)<0) return;
    BMI088_Status_t rc = (recover==IMU_STARTUP || recover==IMU_BUS_FAULT)
                         ? BMI088_Init() : BMI088_ReinitAccel();
#if MOTO_DEBUG_ENABLE
    last_status=rc;
#endif
    if (rc!=BMI088_OK) {
        failures++;
        retry_after=HAL_GetTick()+1000u;
        return;
    }
    health.zero_run=health.read_failures=health.id_streak=0;
    health.next_probe=1000;
    s_info.accel_recoveries++;
    s_info.imu_ok=1;
    s_gyr_ring_n=s_gyr_ring_idx=0;
    __DMB();
    recover=0;
}

/* ---------------- 微秒计时（TIM2 自由运行） ---------------- */

static void IMU_TimerInit(void)
{
    __HAL_RCC_TIM2_CLK_ENABLE();

    /* TIM2 内核时钟 200 MHz，PSC=199 -> 1 MHz 计数 */
    TIM2->CR1 = 0;
    TIM2->PSC = 199u;
    TIM2->ARR = 0xFFFFFFFFu;
    TIM2->EGR = TIM_EGR_UG;
    TIM2->CR1 = TIM_CR1_CEN;
}

static uint32_t IMU_NowUs(void)
{
    return TIM2->CNT;
}

/* ---------------- 初始化 ---------------- */

void IMU_AppInit(void)
{
    memset(&s_info, 0, sizeof(s_info));

    IMU_TimerInit();

    if (EPATH_SelfTest() != 0)
    {
        /* 协议自检失败理论上不会发生，保持 imu_ok=0 以提示异常 */
        s_info.imu_ok = 0u;
        return;
    }

    BMI088_Status_t rc=BMI088_Init();
    if (rc!=BMI088_OK)
    {
#if MOTO_DEBUG_ENABLE
        last_status=rc;
#endif
        request_recovery(IMU_STARTUP);
        s_info.imu_ok = 0u;
        return;
    }
    s_info.imu_ok = 1u;

    /* First stationary 2 s window initializes the gyro bias. */
}

/* ---------------- 单次采样 ---------------- */

static void IMU_UpdateAttitude(const BMI088_Raw_t *raw)
{
    float acc_lsb = BMI088_AccLsbToG();
    float gyr_lsb = BMI088_GyrLsbToDps();

    float ax = (float)raw->acc[0] * acc_lsb;
    float ay = (float)raw->acc[1] * acc_lsb;
    float az = (float)raw->acc[2] * acc_lsb;

    const float gyro[3]={raw->gyr[0]*gyr_lsb, raw->gyr[1]*gyr_lsb, raw->gyr[2]*gyr_lsb};
    const float acc[3]={ax,ay,az};
    heading_step(&heading,gyro,acc);
    s_info.calibrated=(uint8_t)heading.calibrated;
    float gx=gyro[0]-heading.bias[0];
    float gy=gyro[1]-heading.bias[1];

    if (!s_attitude_ready) {
        s_acc_lp[0]=ax; s_acc_lp[1]=ay; s_acc_lp[2]=az;
    } else {
        s_acc_lp[0]+=IMU_ACC_LP_GAIN*(ax-s_acc_lp[0]);
        s_acc_lp[1]+=IMU_ACC_LP_GAIN*(ay-s_acc_lp[1]);
        s_acc_lp[2]+=IMU_ACC_LP_GAIN*(az-s_acc_lp[2]);
    }
    float roll_acc = atan2f(s_acc_lp[1], s_acc_lp[2]) * RAD_TO_DEG;
    float pitch_acc = atan2f(-s_acc_lp[0], sqrtf(s_acc_lp[1]*s_acc_lp[1] + s_acc_lp[2]*s_acc_lp[2])) * RAD_TO_DEG;

    if (!s_attitude_ready)
    {
        s_roll = roll_acc;
        s_pitch = pitch_acc;

        s_attitude_ready = 1u;
        return;
    }

    float roll_error=roll_acc-s_roll;
    if (roll_error>180.f) roll_error-=360.f;
    if (roll_error< -180.f) roll_error+=360.f;
    s_roll += IMU_FILTER_ALPHA*gx*IMU_SAMPLE_DT+(1.0f-IMU_FILTER_ALPHA)*roll_error;
    if (s_roll>180.f) s_roll-=360.f;
    if (s_roll< -180.f) s_roll+=360.f;
    s_pitch = IMU_FILTER_ALPHA * (s_pitch + gy * IMU_SAMPLE_DT) + (1.0f - IMU_FILTER_ALPHA) * pitch_acc;

}

static int16_t IMU_Clamp16(int32_t v)
{
    if (v > 32767)
    {
        return 32767;
    }
    if (v < -32768)
    {
        return -32768;
    }
    return (int16_t)v;
}

/* ---------------- 1 ms 高速采样：只读 IMU + 解算，不发帧 ---------------- */

#if MOTO_DEBUG_ENABLE
static volatile uint32_t imu_reads;
#endif
static BMI088_Raw_t s_last_raw;
static uint8_t      s_last_raw_ok;
static float        s_last_temp;

void IMU_AppFastStep(void)
{
    BMI088_Raw_t raw;

    s_last_raw_ok=0;
    if (recover || !s_info.imu_ok)
    {
#if MOTO_DEBUG_ENABLE
        skipped_ticks++;
#endif
        return;
    }

    if (BMI088_ReadRaw(&raw) != BMI088_OK)
    {
        s_info.spi_errors++;
        request_recovery(imu_sample_result(&health,1,0));
        return;
    }

    uint32_t current_us=IMU_NowUs();
    if(current_us-imu_us>2500u) heading_gap(&heading);
    imu_us=current_us;
    struct { uint32_t tag,us; int16_t a[3],g[3],temp,pad; } event={0x31554D49,imu_us,{0},{0},raw.temp_raw,0};
    memcpy(event.a,raw.acc,6);
    memcpy(event.g,raw.gyr,6);
    static unsigned phase;
    phase+=imu_log_hz;
    if(phase>=1000){phase-=1000; SDLOG_Push(&event,sizeof event);}


    /* 陀螺 3 帧中值滤波：偶发尖峰直接剔除，避免姿态被带飞 */
    {
        int k;
        for (k = 0; k < 3; k++)
        {
            s_gyr_ring[k][s_gyr_ring_idx] = raw.gyr[k];
        }
        s_gyr_ring_idx = (uint8_t)((s_gyr_ring_idx + 1u) % 3u);
        if (s_gyr_ring_n < 3u)
        {
            s_gyr_ring_n++;
        }
        if (s_gyr_ring_n == 3u)
        {
            for (k = 0; k < 3; k++)
            {
                raw.gyr[k] = IMU_Median3(s_gyr_ring[k][0], s_gyr_ring[k][1], s_gyr_ring[k][2]);
            }
        }
    }

    IMU_UpdateAttitude(&raw);

    float r=s_roll/RAD_TO_DEG, p=s_pitch/RAD_TO_DEG;
    vertical=9.80665f*(BMI088_AccLsbToG()*(-raw.acc[0]*sinf(p)+cosf(p)*(raw.acc[1]*sinf(r)+raw.acc[2]*cosf(r)))-1.0f);
#if MOTO_DEBUG_ENABLE
    imu_reads++;
#endif
    s_last_raw = raw;
    s_last_raw_ok = 1u;
    s_last_temp = BMI088_TempToC(raw.temp_raw);

    unsigned reason=imu_sample_result(&health,0,
        raw.acc[0]==0 && raw.acc[1]==0 && raw.acc[2]==0);
    if (!reason && --health.next_probe==0) {
        uint8_t id=0;
        BMI088_Status_t rc=BMI088_CheckAccelID(&id);
        reason=imu_probe_result(&health,rc==BMI088_ERR_SPI,id);
    }
    request_recovery(reason);
}

void IMU_AppStep(void)
{
    static uint32_t seq = 0, tx_seq=0;
    BMI088_Raw_t raw;
    EPATH_Frame_t frame;
    uint32_t now_us = IMU_NowUs();

    memset(&frame, 0, sizeof(frame));
    frame.sync = 0xAA55u;
    frame.type = EPATH_FRAME_TYPE;
    frame.seq = seq;
    frame.timestamp_us = now_us;
    frame.sys_status = 0;
    frame.last_err = 0u;

    if (s_info.imu_ok)
    {
        if (s_last_raw_ok)
        {
            raw = s_last_raw;

            frame.valid_flags = EPATH_FLAG_IMU_VALID;
            frame.acc_x = raw.acc[0];
            frame.acc_y = raw.acc[1];
            frame.acc_z = raw.acc[2];
            frame.gyro_x = raw.gyr[0];
            frame.gyro_y = raw.gyr[1];
            frame.gyro_z = raw.gyr[2];
            frame.imu_temp_c_x100 = IMU_Clamp16((int32_t)(s_last_temp * 100.0f));
            frame.roll_x100 = IMU_Clamp16((int32_t)(s_roll * 100.0f));
            frame.pitch_x100 = IMU_Clamp16((int32_t)(s_pitch * 100.0f));
            frame.yaw_x100 = (int32_t)(heading.yaw * 100.0f);

            s_info.roll_deg = s_roll;
            s_info.pitch_deg = s_pitch;
        }
        else
        {
            /* 高速采样还没成功过：本帧标记为无效，让上位机显示"无效" */
            frame.valid_flags = 0u;
        }
    }

    /* ADS1220：位置（AIN2）与电桥（AIN0-AIN1） */
    {
        int32_t pos = 0;
        int32_t br = 0;
        uint8_t pf = 0;
        uint8_t bf = 0;

        (void)ADS1220_Fetch(&pos, &br, &pf, &bf);

        if (!s_ads_f_init && (pf || bf))
        {
            s_bridge_f = (float)br;
            s_pos_f = (float)pos;
            s_ads_f_init = 1u;
        }

        /* 1 kHz 帧：直接输出 ADS 最新原始码，不做软件低通/平均，
         * 保留 ADC 采样点的完整带宽（需要平滑时在上位机做）。 */
        if (bf)
        {
            s_bridge_f = (float)br;
        }
        if (pf)
        {
            s_pos_f = (float)pos;
        }

        /* 首次收到的样本用于电桥去皮 */
        if (bf && (s_bridge_tare_n < 20u))
        {
            s_bridge_sum += s_bridge_f;
            s_bridge_tare_n++;
            if (s_bridge_tare_n == 20u)
            {
                s_bridge_tare = s_bridge_sum / 20.0f;
            }
        }

        if (bf)
        {
            s_ads_valid |= EPATH_FLAG_BRIDGE_VALID;
        }
        if (pf)
        {
            s_ads_valid |= EPATH_FLAG_POS_VALID;
        }

        /* 每帧填最新值，超时清除有效位。
         * 只在对应通道真正更新时才置“新值位”。
         * 否则两通道交替刷新会让 UI 一半时间显示 0 / 无效，看起来就是“乱跳”。 */
        frame.bridge_raw = (int32_t)s_bridge_f;
        frame.bridge_net = (int32_t)(s_bridge_f - s_bridge_tare);
        frame.pos_raw = (int32_t)s_pos_f;
        frame.pos_ratio = s_pos_f / 8388608.0f;
        frame.timestamp_us=IMU_NowUs();
        for(unsigned i=0;i<2;i++)
            if(!(adc_valid&(1u<<i)))
                s_ads_valid &= ~(i ? EPATH_FLAG_BRIDGE_VALID : EPATH_FLAG_POS_VALID);
        frame.valid_flags |= s_ads_valid;
        if(bf) frame.valid_flags |= EPATH_FLAG_BRIDGE_FRESH;
        if(pf) frame.valid_flags |= EPATH_FLAG_POS_FRESH;
    }

    /* 用 last_err 上报存储状态，方便在没有调试串口时确认 NAND 是否工作：
     *   0x0000 = 正常（NAND 在位、无写错误）
     *   0xE001 = NAND 未识别（SPI3 / CS / 芯片 ID 读不到）
     *   0xE002 = 发生过写/擦除错误
     * 必须在 EPATH_Seal() 之前赋值，否则 CRC 不覆盖它。 */
    {
        const LogInfo_t *li = LOG_Info();
        uint16_t sd = 0u;
#if EPATH_ENABLE_SD
        sd = SDLOG_StatusCode();
#endif
        if (sd != 0u)
        {
            frame.last_err = sd;       /* SD 状态优先：0xE010~0xE016 */
        }
        else if (!li->nand_ok)
        {
            frame.last_err = 0xE001u;
        }
        else if (li->errors != 0u)
        {
            frame.last_err = 0xE002u;
        }
        else
        {
            frame.last_err = 0u;
        }
    }

    static unsigned rec_phase,tx_phase;
    rec_phase+=record_hz;
    tx_phase+=stream_hz;
    int store=rec_phase>=1000;
    int send=tx_phase>=1000;
    if(store) rec_phase-=1000;
    if(send) tx_phase-=1000;
    if(!store && !send) return;
    if(store && recording) frame.seq=seq++;
    EPATH_Seal(&frame);
    struct { uint32_t tag,imu,pos,bridge; float z; EPATH_Frame_t frame; } record=
        {0x31434552,imu_us,adc_time[0],adc_time[1],vertical,frame};
    if(store) SDLOG_Push(&record,sizeof record);

    /* 帧交给队列：主循环负责写 NAND + SD，中断里绝不阻塞 */
    if(store && recording) (void)FRAME_Push(&frame, (uint16_t)sizeof(frame));

    /* 导出期间暂停实时发帧：串口上只跑导出数据，避免两种流混包。
     * 数据仍在落盘，导出结束后实时流自动恢复。 */
    if (send && !LOG_IsDumping())
    {
        if(frame.seq!=tx_seq){frame.seq=tx_seq; EPATH_Seal(&frame);}
        tx_seq++;
        if (EPATH_TxPush((const uint8_t *)&frame, (uint16_t)sizeof(frame)) == (uint16_t)sizeof(frame))
        {
            s_info.frames_sent++;
        }
    }
}

const IMU_AppInfo_t *IMU_AppInfo(void)
{
    return &s_info;
}

#if MOTO_DEBUG_ENABLE
void Debug_Motion(DebugSnapshot *d){
    d->Motion_Exits=heading.exits;
    d->Rejected_Spikes=heading.rejected;
    d->Motion_Reason=heading.reason;
}
void Debug_ReadIMU(DebugIMU *out)
{
    uint32_t mask = __get_PRIMASK();
    __disable_irq();
    BMI088_Raw_t raw = s_last_raw;
    float bias[3] = {heading.bias[0], heading.bias[1], heading.bias[2]};
    out->Online = s_info.imu_ok && s_last_raw_ok && !recover && TIM2->CNT-imu_us < 10000u;
    out->Calibrated = s_info.calibrated;
    out->Count = imu_reads;
    out->SPI_Errors = s_info.spi_errors;
    out->ID_Mismatches = health.id_bad;
    out->ID_SPI_Errors = health.id_spi;
    out->ID_Retry_OK = health.id_retries;
    out->Last_Bad_ID = health.last_bad_id;
    out->Zero_Run_Max = health.zero_peak;
    out->Recoveries = s_info.accel_recoveries;
    out->Recovery_Failures = failures;
    out->Last_Reason = last_reason;
    out->Last_Fault_ms = last_fault_ms;
    out->Last_Status = last_status;
    out->Recovering = recover != 0;
    out->Skipped_Ticks = skipped_ticks;
    out->Roll = s_roll;
    out->Pitch = s_pitch;
    out->Yaw = heading.yaw;
    out->Stationary = heading.still;
    out->Bias_Z_dps = heading.bias[2];
    out->Calib_Samples = heading.calibrated ? 2000u : heading.window.n;
    out->Temp_C = s_last_temp;
    out->Vertical_mps2 = vertical;
    __set_PRIMASK(mask);

    const float a = BMI088_AccLsbToG(), g = BMI088_GyrLsbToDps();
    out->Acc_X = raw.acc[0]*a;
    out->Acc_Y = raw.acc[1]*a;
    out->Acc_Z = raw.acc[2]*a;
    out->Gyro_X = raw.gyr[0]*g-bias[0];
    out->Gyro_Y = raw.gyr[1]*g-bias[1];
    out->Gyro_Z = raw.gyr[2]*g-bias[2];
}
#endif

/* Main-loop services. No filesystem or calendar operations in acquisition ISRs. */
#include "bench.h"
#include "debug_data.h"
#include "main.h"
#include "usart.h"
#include "ff.h"
#include "epath.h"
#include "epath_tx.h"
#include "log_store.h"
#include "sd_log.h"
#include "ads1220.h"
#include "imu_app.h"
#include "frame_queue.h"
#include "w25n01g.h"
#include <stdio.h>
#include <string.h>

volatile uint32_t imu_log_hz=1000;
static uint32_t boot=1,pos=2000,brg=2000,config_seq;
static FIL aux;
static uint8_t rtc;
static unsigned dec(unsigned b){return 10*(b>>4)+(b&15);}
static unsigned bcd(unsigned x){return (x/10)*16+x%10;}
static void clock_init(void){
    HAL_PWR_EnableBkUpAccess();
    __HAL_RCC_RTC_CLK_ENABLE();
    uint32_t source=RCC->BDCR & RCC_BDCR_RTCSEL;
    if(source && source!=RCC_BDCR_RTCSEL_1) return; /* preserve other clocks */
    RCC->CSR |= RCC_CSR_LSION;
    uint32_t start=HAL_GetTick();
    while(!(RCC->CSR & RCC_CSR_LSIRDY)) if(HAL_GetTick()-start>50) return;
    RCC->BDCR |= RCC_BDCR_RTCSEL_1 | RCC_BDCR_RTCEN;
    rtc=1;
}
static int set_clock(const char *p){
    /* YYYYMMDDhhmmss plus ISO weekday. */
    if(!rtc || strlen(p)!=15) return 0;
    for(int i=0;i<15;i++) if(p[i]<'0'||p[i]>'9') return 0;
    unsigned v[7]={0};
    for(int i=0;i<7;i++) v[i]=(p[2*i]-'0')*10+p[2*i+1]-'0';
    unsigned w=p[14]-'0';
    static const uint8_t days[]={0,31,28,31,30,31,30,31,31,30,31,30,31};
    if(v[0]!=20 || !v[2] || v[2]>12 || !v[3] ||
       v[3]>days[v[2]]+(v[2]==2 && v[1]%4==0) ||
       v[4]>23 || v[5]>59 || v[6]>59 || !w || w>7) return 0;
    RTC->WPR=0xca;
    RTC->WPR=0x53;
    RTC->ISR |= RTC_ISR_INIT;
    uint32_t start=HAL_GetTick();
    while(!(RTC->ISR & RTC_ISR_INITF)){
        if(HAL_GetTick()-start>50){
            RTC->ISR &= ~RTC_ISR_INIT;
            RTC->WPR=0xff;
            return 0;
        }
    }
    RTC->CR &= ~RTC_CR_FMT;
    RTC->PRER=(127u<<16)|249u;
    RTC->DR=(bcd(v[1])<<16)|(w<<13)|(bcd(v[2])<<8)|bcd(v[3]);
    RTC->TR=(bcd(v[4])<<16)|(bcd(v[5])<<8)|bcd(v[6]);
    RTC->ISR &= ~RTC_ISR_INIT;
    RTC->WPR=0xff;
    RTC->BKP0R=0x4D4F544F;
    return 1;
}
static DWORD calendar(void){
    if(!rtc || RTC->BKP0R!=0x4D4F544F) return 0;
    unsigned t=RTC->TR,d=RTC->DR;
    if(!(d&63)) return 0;
    return ((20+dec(d>>16))<<25)|(dec((d>>8)&31)<<21)|(dec(d&63)<<16)|
        (dec(t>>16)<<11)|(dec((t>>8)&127)<<5)|(dec(t&127)/2);
}
DWORD get_fattime(void){
    DWORD d=calendar();
    return d?d:0x00210000u; /* FAT epoch until explicitly set */
}
typedef struct {int32_t p0,p1,b0,b1; uint32_t um,mn,flags;} Calibration;
static Calibration cal;
typedef struct { uint32_t magic,seq,auto_rec,rec,tx,imu,a,b,loop; Calibration scale; uint32_t crc; } Settings;
static const char *slots[]={"0:MCFG0.DAT","0:MCFG1.DAT"};
static uint32_t checksum(Settings *s){
    return EPATH_Crc16((const uint8_t*)s,sizeof(*s)-4,0xffff);
}
static int save(void){
    if(!SDLOG_MountConfig()) return 0;
    Settings s={0x32474643,config_seq+1,boot,record_hz,stream_hz,imu_log_hz,pos,brg,sd_loop,cal,0};
    s.crc=checksum(&s);
    UINT n=0;
    if(f_open(&aux,slots[s.seq&1],FA_CREATE_ALWAYS|FA_WRITE)!=FR_OK) return 0;
    int ok=f_write(&aux,&s,sizeof s,&n)==FR_OK && n==sizeof s;
    if(f_close(&aux)!=FR_OK || !ok) return 0;
    config_seq=s.seq;
    return 1;
}
void Bench_Init(void){
#if MOTO_DEBUG_ENABLE
    memset((void*)&DebugCmd,0,sizeof DebugCmd);
    SCB_CleanDCache_by_Addr((uint32_t *)&DebugCmd,32);
#endif
    clock_init();
    if(SDLOG_MountConfig()){
        for(unsigned i=0;i<2;i++){
            Settings s;
            UINT n=0;
            if(f_open(&aux,slots[i],FA_READ)!=FR_OK) continue;
            int ok=f_read(&aux,&s,sizeof s,&n)==FR_OK && n==sizeof s;
            f_close(&aux);
            if(!ok || s.magic!=0x32474643 || s.crc!=checksum(&s) ||
               s.seq<=config_seq || s.auto_rec>1 || !s.rec || s.rec>1000 ||
               s.tx>1000 || !s.imu || s.imu>1000) continue;
            config_seq=s.seq;
            recording=boot=s.auto_rec;
            record_hz=s.rec;
            stream_hz=s.tx;
            imu_log_hz=s.imu;
            pos=s.a;
            brg=s.b;
            cal=s.scale;
            sd_loop=s.loop==1;
        }
        if(cal.flags&4) IMU_Tare(cal.b0);
        if(pos!=2000) ADS1220_Rate(0,pos);
        if(brg!=2000) ADS1220_Rate(1,brg);
    }
}

int Bench_Control(const char *cmd){
    if(!strcmp(cmd,"INFO")) return 1;
    if(!strcmp(cmd,"SAVE")) return save();
    if(!strcmp(cmd,"AUTO 0")||!strcmp(cmd,"AUTO 1")){boot=cmd[5]-'0'; return 1;}
    if(!strncmp(cmd,"CLOCK ",6)) return set_clock(cmd+6);
    if(strlen(cmd)<=4 || (strncmp(cmd,"POS ",4)&&strncmp(cmd,"BRG ",4)&&
       strncmp(cmd,"IMU ",4)&&strncmp(cmd,"REC ",4))) return 0;
    unsigned hz=0;
    for(const char *p=cmd+4;*p;p++){
        if(*p<'0'||*p>'9') return 0;
        hz=hz*10+(*p-'0');
        if(hz>2000) return 0;
    }
    if(!hz) return 0;
    if(cmd[0]=='I' || cmd[0]=='R'){
        if(hz>1000) return 0;
        if(cmd[0]=='I') imu_log_hz=hz;
        else record_hz=hz;
        return 1;
    }
    int ch=cmd[0]=='B';
    if(!ADS1220_Rate(ch,hz)) return 0;
    if(ch) brg=hz;
    else pos=hz;
    return 1;
}

static int status(char *buf,int size,const char *cmd,int ok){
    const LogInfo_t *l=LOG_Info();
    const IMU_AppInfo_t *i=IMU_AppInfo();
    int n=snprintf(buf,size,"@%s %s run=%u auto=%u rec=%u tx=%u imu=%u pos=%u brg=%u cfg=%u fat=%08X bmi=%u cal=%u recover=%u adc=%u sd=%04X open=%u drops=%u nand=%u page=%u queue=%u missed=%u back=%u lost=%u ms=%u",
        ok?"OK":"ERR",cmd,recording,boot,record_hz,stream_hz,imu_log_hz,pos,brg,config_seq,
        (unsigned)calendar(),i->imu_ok,i->calibrated,i->accel_recoveries,ADS1220_IsOk(),
        SDLOG_StatusCode(),SDLOG_IsReady(),SDLOG_Drops(),l->ready,l->page,
        FRAME_Count(),FRAME_Drops(),back_pending,back_lost,HAL_GetTick());
#if MOTO_DEBUG_ENABLE
    if(n>0 && n<size)
        n+=snprintf(buf+n,size-n," tick=%u hz=%u phz=%u bhz=%u max=%u over=%u skip=%u still=%u spi=%u nerr=%u txdrop=%u",
            DebugData.System.Tick_Hz,DebugData.BMI088.Sample_Hz,
            DebugData.ADS1220_POS.Sample_Hz,DebugData.ADS1220_BRIDGE.Sample_Hz,
            DebugData.System.Max_Time_us,DebugData.System.Timeout_Count,
            DebugData.BMI088.Skipped_Ticks,DebugData.BMI088.Stationary,
            DebugData.BMI088.SPI_Errors,l->errors,EPATH_TxDrops());
#endif
    if(n>0 && n<size-1){buf[n++]='\n';buf[n]=0;}
    else return 0;
    return n;
}
void Bench_Reply(const char *cmd,int ok){
    static char buf[640];
    int n=status(buf,sizeof buf,cmd,ok);
    if(n>0 && n<sizeof buf) EPATH_TxPush((uint8_t*)buf,n);
}

/* J9 PD5 TX only. Disconnect GPS before using this port.
 * CSV: roll,pitch,yaw (deg), ax,ay,az (g, including gravity), MCU die (C). */
#ifndef MOTO_J9_DEBUG
#define MOTO_J9_DEBUG MOTO_DEBUG_ENABLE
#endif
#if MOTO_J9_DEBUG && MOTO_DEBUG_ENABLE
static UART_HandleTypeDef port;
/* ADC3 is dedicated to internal channels. Run only in foreground. */
static ADC_HandleTypeDef die_adc;
static char die_text[32]="MCU=NA";
static int die_read(uint32_t channel, uint32_t *value){
    ADC_ChannelConfTypeDef c={0};
    c.Channel=channel;
    c.Rank=ADC_REGULAR_RANK_1;
    c.SamplingTime=ADC_SAMPLETIME_810CYCLES_5;
    c.SingleDiff=ADC_SINGLE_ENDED;
    if(HAL_ADC_ConfigChannel(&die_adc,&c)!=HAL_OK ||
       HAL_ADC_Start(&die_adc)!=HAL_OK) return 0;
    int ok=HAL_ADC_PollForConversion(&die_adc,2)==HAL_OK;
    if(ok) *value=HAL_ADC_GetValue(&die_adc);
    return HAL_ADC_Stop(&die_adc)==HAL_OK && ok;
}
static void die_update(uint32_t now){
    static uint32_t last;
    static int started,ready;
    if(started && now-last<250u) return;
    last=now;
    if(!started){
        started=1;
        __HAL_RCC_ADC3_CLK_ENABLE();
        die_adc.Instance=ADC3;
        die_adc.Init.ClockPrescaler=ADC_CLOCK_SYNC_PCLK_DIV4;
        die_adc.Init.Resolution=ADC_RESOLUTION_16B;
        die_adc.Init.ScanConvMode=ADC_SCAN_DISABLE;
        die_adc.Init.EOCSelection=ADC_EOC_SINGLE_CONV;
        die_adc.Init.NbrOfConversion=1;
        die_adc.Init.ExternalTrigConv=ADC_SOFTWARE_START;
        die_adc.Init.ConversionDataManagement=ADC_CONVERSIONDATA_DR;
        ready=HAL_ADC_Init(&die_adc)==HAL_OK &&
            HAL_ADCEx_Calibration_Start(&die_adc,ADC_CALIB_OFFSET_LINEARITY,ADC_SINGLE_ENDED)==HAL_OK;
    }
    strcpy(die_text,"MCU=ADC_ERR");
    if(!ready) return;
    uint32_t ref=0,ts=0,x=0,y=0;
    for(unsigned i=0;i<9;i++){
        if(!die_read(ADC_CHANNEL_VREFINT,&x) || !die_read(ADC_CHANNEL_TEMPSENSOR,&y)) return;
        if(i){ref+=x;ts+=y;}
    }
    int lo=*TEMPSENSOR_CAL1_ADDR,hi=*TEMPSENSOR_CAL2_ADDR,vr=*VREFINT_CAL_ADDR;
    if(!ref || !ts || lo==hi || !lo || !hi || !vr || lo==65535 || hi==65535 || vr==65535) return;
    float raw=(float)ts*vr/ref;
    float temp=TEMPSENSOR_CAL1_TEMP+(raw-lo)*(TEMPSENSOR_CAL2_TEMP-TEMPSENSOR_CAL1_TEMP)/(hi-lo);
    if(temp < -60.f || temp > 180.f){strcpy(die_text,"MCU=RANGE_ERR");return;}
    snprintf(die_text,sizeof die_text,"MCU=%.1f C",temp);
}
void USART2_IRQHandler(void) { HAL_UART_IRQHandler(&port); }
#endif
void Bench_Task(void){
#if MOTO_J9_DEBUG && MOTO_DEBUG_ENABLE
    static char line[112];
    static uint32_t last;
    if(!port.Instance){
        __HAL_RCC_USART2_CLK_ENABLE();
        GPIO_InitTypeDef pin={GPIO_PIN_5,GPIO_MODE_AF_PP,GPIO_NOPULL,GPIO_SPEED_FREQ_LOW,GPIO_AF7_USART2};
        HAL_GPIO_Init(GPIOD,&pin);
        port.Instance=USART2;
        port.Init=huart3.Init;
        port.Init.Mode=UART_MODE_TX;
        port.Init.BaudRate=115200;
        if(HAL_UART_Init(&port)!=HAL_OK){ port.Instance=NULL; return; }
        HAL_NVIC_SetPriority(USART2_IRQn,10,0);
        HAL_NVIC_EnableIRQ(USART2_IRQn);
    }
    uint32_t now=HAL_GetTick();
    if(now-last<20u || port.gState!=HAL_UART_STATE_READY) return;
    last=now;
    DebugIMU sample={0};
    Debug_ReadIMU(&sample);
    die_update(now);
    if(!sample.Online || !sample.Calibrated){
        int bytes=snprintf(line,sizeof line,"NA,NA,NA,NA,NA,NA,%s\r\n",die_text);
        if(bytes>0 && (unsigned)bytes<sizeof line)
            (void)HAL_UART_Transmit_IT(&port,(uint8_t*)line,(uint16_t)bytes);
        return;
    }
    int len=snprintf(line,sizeof line,"%.2f deg,%.2f deg,%.2f deg,%.4f g,%.4f g,%.4f g,%s\r\n",
        sample.Roll,sample.Pitch,sample.Yaw,sample.Acc_X,sample.Acc_Y,sample.Acc_Z,die_text);
    if(len>0 && (unsigned)len<sizeof line)
        (void)HAL_UART_Transmit_IT(&port,(uint8_t *)line,(uint16_t)len);
#endif
}

#if MOTO_DEBUG_ENABLE
/* Own one complete cache line. SWD writes parameters first and Code last. */
volatile DebugCommand DebugCmd __attribute__((section(".ram_axi"),aligned(32)));
static unsigned restart_test=1;
void Bench_RestartTest(void){restart_test=1;}
static void static_test(DebugSnapshot *d){
    static uint32_t start,count,recover,skip,timeout,spi;
    static float low,high;
    DebugIMU *imu=&d->BMI088;
    uint32_t now=d->System.Uptime_ms;
    if(restart_test){
        restart_test=0;
        memset(&d->StaticTest,0,sizeof d->StaticTest);
    }
    if(d->StaticTest.State==0){
        if(now<5000 || !imu->Online || !imu->Calibrated || !imu->Stationary) return;
        start=now; count=imu->Count; recover=imu->Recoveries;
        skip=imu->Skipped_Ticks; timeout=d->System.Timeout_Count; spi=imu->SPI_Errors;
        low=high=d->StaticTest.Start_deg=imu->Yaw;
        d->StaticTest.State=1;
    }
    if(d->StaticTest.State!=1) return;
    if(imu->Yaw<low) low=imu->Yaw;
    if(imu->Yaw>high) high=imu->Yaw;
    d->StaticTest.Elapsed_ms=now-start;
    d->StaticTest.Samples=imu->Count-count;
    d->StaticTest.Recoveries=imu->Recoveries-recover;
    d->StaticTest.Skipped=imu->Skipped_Ticks-skip;
    d->StaticTest.Timeouts=d->System.Timeout_Count-timeout;
    d->StaticTest.SPI_Errors=imu->SPI_Errors-spi;
    d->StaticTest.End_deg=imu->Yaw;
    d->StaticTest.Change_deg=imu->Yaw-d->StaticTest.Start_deg;
    d->StaticTest.Peak_to_peak_deg=high-low;
    if(!imu->Online || !imu->Stationary || !imu->Calibrated) d->StaticTest.State=3;
    else if(now-start>=300000u) d->StaticTest.State=2;
}

static int verify_page(unsigned page,DebugSnapshot *d){
    static uint8_t buf[2048];
    uint32_t h[4];
    d->Bench.Verified_Frames=0;
    if(recording || page<64 || page>65535 || !LOG_Info()->nand_ok ||
        W25N_PageRead(page,buf,sizeof buf)!=W25N_OK) return 0;
    memcpy(h,buf+2016,sizeof h);
    if(h[0]!=0x45504c47 || h[1]!=~h[2] || !h[3] || h[3]>36) return 0;
    for(unsigned i=0;i<h[3];i++){
        uint8_t *p=buf+i*56;
        if(p[0]!=0x55 || p[1]!=0xaa || p[2]!=1 ||
           EPATH_Crc16(p,54,65535)!=(p[54]+256*p[55])) return 0;
    }
    d->Bench.Last_Verified_Page=page;
    d->Bench.Verified_Frames=h[3];
    return 1;
}
static int local_command(DebugSnapshot *d,unsigned code,unsigned v,unsigned extra){
    char line[40];
    static const char *rates[]={"REC","TX","IMU","POS","BRG","AUTO"};
    if(LOG_IsDumping()) return 0;
    if(code>=10 && code<=15){
        snprintf(line,sizeof line,"%s %u",rates[code-10],v);
        return LOG_Execute(line);
    }
    int32_t p=d->ADS1220_POS.Raw_Value,b=d->ADS1220_BRIDGE.Raw_Value;
    switch(code){
    case 1:return LOG_Execute("STOP");
    case 2:return LOG_Execute("START");
    case 3:IMU_ResetYaw();return 1;
    case 4:Bench_RestartTest();return 1;
    case 5:return verify_page(v,d);
    case 16:return save();
    case 17:{
        if(v<20000101 || v>20991231 || extra>235959) return 0;
        unsigned y=v/10000,m=(v/100)%100,day=v%100;
        if(m<1 || m>12) return 0;
        static const unsigned offsets[]={0,3,2,5,0,3,5,1,4,6,2,4};
        if(m<3)y--;
        unsigned w=(y+y/4-y/100+y/400+offsets[m-1]+day)%7;
        snprintf(line,sizeof line,"%08u%06u%u",v,extra,w?w:7);
        return set_clock(line);
    }
    case 18:
        if(recording || SDLOG_IsReady() || v>1 || SDLOG_Pending())return 0;
        sd_loop=v;return 1;
    case 20:
        if(!d->ADS1220_POS.Online || p<=-8388608 || p>=8388607)return 0;
        cal.p0=p;cal.um=0;cal.flags|=1;return 1;
    case 21:
        if(!(cal.flags&1) || !v || !d->ADS1220_POS.Online || p==cal.p0 || p<=-8388608 || p>=8388607)return 0;
        cal.p1=p;cal.um=v;return 1;
    case 22:
        if(!d->ADS1220_BRIDGE.Online || b<=-8388608 || b>=8388607)return 0;
        cal.b0=b;cal.mn=0;cal.flags|=4;IMU_Tare(b);return 1;
    case 23:
        if(!(cal.flags&4) || !v || !d->ADS1220_BRIDGE.Online || b==cal.b0 || b<=-8388608 || b>=8388607)return 0;
        cal.b1=b;cal.mn=v;return 1;
    default:return 0;
    }
}
void Bench_Debug(DebugSnapshot *d){
    SCB_InvalidateDCache_by_Addr((uint32_t *)&DebugCmd,32);
    uint32_t code=DebugCmd.Code;
    if(code){
        uint32_t v=DebugCmd.Value,e=DebugCmd.Extra;
        d->Bench.Last_Command=code;
        d->Bench.Result=local_command(d,code,v,e)?1:2;
        d->Bench.Completed++;
        DebugCmd.Code=0;
        SCB_CleanDCache_by_Addr((uint32_t *)&DebugCmd,32);
    }
    d->Bench.Boot_Record=boot;
    d->Bench.Record_Hz=record_hz; d->Bench.TX_Hz=stream_hz;
    d->Bench.IMU_Log_Hz=imu_log_hz; d->Bench.POS_SPS=pos; d->Bench.Bridge_SPS=brg;
    d->Bench.Config_Revision=config_seq;
    d->Bench.RTC_Valid=calendar()!=0;
    if(d->Bench.RTC_Valid){
        unsigned t=RTC->TR,r=RTC->DR;
        d->Bench.Date_YYYYMMDD=(2000+dec(r>>16))*10000+dec((r>>8)&31)*100+dec(r&63);
        d->Bench.Time_HHMMSS=dec(t>>16)*10000+dec((t>>8)&127)*100+dec(t&127);
    }
    d->Bench.Loop_Mode=sd_loop;
    d->Bench.SD_Free_MiB=SDLOG_FreeMiB();
    d->Bench.SD_Buffer_Bytes=SDLOG_Pending();
    d->Bench.SD_Closed=!SDLOG_IsReady(); d->Bench.SD_Full=SDLOG_Full();
    d->Bench.Pending_Pages=back_pending; d->Bench.Lost_Pages=back_lost;
    d->Bench.NAND_Next_Page=LOG_Info()->page;
    d->Sensors.Position_Zero=cal.p0;d->Sensors.Position_End=cal.p1;
    d->Sensors.Bridge_Zero=cal.b0;d->Sensors.Bridge_Load=cal.b1;
    d->Sensors.Stroke_um=cal.um;d->Sensors.Reference_mN=cal.mn;
    int32_t p=d->ADS1220_POS.Raw_Value,b=d->ADS1220_BRIDGE.Raw_Value;
    d->Sensors.Position_Valid=d->ADS1220_POS.Online && cal.um && cal.p1!=cal.p0 && p>-8388608 && p<8388607;
    d->Sensors.Force_Valid=d->ADS1220_BRIDGE.Online && cal.mn && cal.b1!=cal.b0 && b>-8388608 && b<8388607;
    d->Sensors.Travel_mm=d->Sensors.Position_Valid?(p-(float)cal.p0)*cal.um/(cal.p1-(float)cal.p0)*0.001f:0;
    d->Sensors.Force_N=d->Sensors.Force_Valid?(b-(float)cal.b0)*cal.mn/(cal.b1-(float)cal.b0)*0.001f:0;
    static_test(d);
}
#endif

#include "debug_data.h"
#include "ads1220.h"
#include "spi.h"
#include "sd_log.h"
#include <string.h>

/* Both EXTI handlers share preemption priority and therefore serialize SPI4. */
typedef struct {
    uint16_t cs, drdy;
    IRQn_Type irq;
    uint8_t reg[4];
    volatile uint32_t count, us, seen, retry_ms;
    uint32_t timeout_us;
    volatile int32_t value;
    volatile uint8_t ok;
} Channel;
static Channel adc[2] = {
    {GPIO_PIN_11, GPIO_PIN_2, EXTI2_IRQn, {0xA1, POS_RATE, 0xC0, 0}},
    {GPIO_PIN_10, GPIO_PIN_15, EXTI15_10_IRQn, {0x0E, BR_RATE, 0, 0}}
};
static volatile uint32_t errors, saturated;
static int transfer(Channel *c, uint8_t *tx, uint8_t *rx, uint16_t size)
{
    HAL_GPIO_WritePin(GPIOE,c->cs,GPIO_PIN_RESET);
    HAL_StatusTypeDef rc=HAL_SPI_TransmitReceive(&hspi4,tx,rx,size,2);
    HAL_GPIO_WritePin(GPIOE,c->cs,GPIO_PIN_SET);
    return rc==HAL_OK;
}

static void sample(Channel *c)
{
    uint32_t us=TIM2->CNT;
    uint8_t tx[4]={0x10,0,0,0}, rx[4];
    if(!c->ok || !transfer(c,tx,rx,4)){
        errors++;
        return;
    }
    uint32_t bits=((uint32_t)rx[1]<<16)|((uint32_t)rx[2]<<8)|rx[3];
    int32_t v=(int32_t)(bits^0x800000u)-0x800000;
    if(v==8388607 || v==-8388608) saturated++;
    c->value=v;
    c->us=us;
    c->count++;
    c->retry_ms=HAL_GetTick();
    uint32_t event[4]={c==adc?0x31534F50u:0x31475242u,us,c->count,(uint32_t)v};
    SDLOG_Push(event,sizeof event);
}
void EXTI2_IRQHandler(void)
{
    __HAL_GPIO_EXTI_CLEAR_IT(GPIO_PIN_2);
    sample(&adc[0]);
}
void EXTI15_10_IRQHandler(void)
{
    __HAL_GPIO_EXTI_CLEAR_IT(GPIO_PIN_15);
    sample(&adc[1]);
}

/* Only issue commands with both DRDY sources masked, never delay in ISR. */
static int command(Channel *c,uint8_t *tx,uint8_t *rx,uint16_t n)
{
    HAL_NVIC_DisableIRQ(EXTI2_IRQn);
    HAL_NVIC_DisableIRQ(EXTI15_10_IRQn);
    int ok=transfer(c,tx,rx,n);
    for(unsigned i=0;i<2;i++) if(adc[i].ok) HAL_NVIC_EnableIRQ(adc[i].irq);
    return ok;
}
static void start(Channel *c)
{
    HAL_NVIC_DisableIRQ(c->irq);
    c->ok=0;
    c->seen=c->count;
    c->retry_ms=HAL_GetTick();
    uint8_t tx[5]={6},rx[5];
    if(!command(c,tx,rx,1)) goto fail;
    HAL_Delay(2);
    tx[0]=0x43;
    memcpy(tx+1,c->reg,4);
    if(!command(c,tx,rx,5)) goto fail;
    memset(tx,0,5);
    tx[0]=0x23;
    if(!command(c,tx,rx,5)||memcmp(rx+1,c->reg,4)) goto fail;
    tx[0]=8;
    __HAL_GPIO_EXTI_CLEAR_IT(c->drdy);
    HAL_NVIC_ClearPendingIRQ(c->irq);
    if(!command(c,tx,rx,1)) goto fail;
    c->timeout_us=(c->reg[1]>>5)<3 ? 160000u : 20000u;
    c->ok=1;
    HAL_NVIC_EnableIRQ(c->irq);
    return;
fail:
    errors++;
}
ADS1220_Status_t ADS1220_Init(void)
{
    for(unsigned i=0;i<2;i++) HAL_NVIC_SetPriority(adc[i].irq,2,0);
    return ADS1220_OK;
}
void ADS1220_EnableDrdyIrq(void){ start(adc); start(adc+1); }
void ADS1220_Task(void)
{
    for(unsigned i=0;i<2;i++){
        uint32_t t=adc[i].retry_ms;
        if(HAL_GetTick()-t>500) start(adc+i);
    }
}
uint32_t adc_time[2];
uint8_t adc_valid;
uint8_t ADS1220_Fetch(int32_t *pos,int32_t *bridge,uint8_t *pf,uint8_t *bf)
{
    uint32_t mask=__get_PRIMASK();
    __disable_irq();
    adc_valid=0;
    *pos=adc[0].value; *bridge=adc[1].value;
    *pf=adc[0].count!=adc[0].seen;
    *bf=adc[1].count!=adc[1].seen;
    for(unsigned i=0;i<2;i++){
        if(adc[i].ok && adc[i].count && TIM2->CNT-adc[i].us<adc[i].timeout_us) adc_valid|=1u<<i;
        adc_time[i]=adc[i].us;
        adc[i].seen=adc[i].count;
    }
    __set_PRIMASK(mask);
    return *pf||*bf;
}
uint8_t ADS1220_IsOk(void){return adc[0].ok&&adc[1].ok;}
uint32_t ADS1220_GetErrors(void){return errors;}
uint32_t ADS1220_GetSaturated(void){return saturated;}
uint32_t ADS1220_GetConversions(void){return adc[0].count+adc[1].count;}

/* Each channel has its own conversion clock. Preserve the previous rate
 * on invalid requests. Configuration is verified by register readback. */
int ADS1220_Rate(unsigned ch,unsigned hz)
{
    static const uint16_t rates[]={20,45,90,175,330,600,1000,40,90,180,350,660,1200,2000};
    if(ch>=2) return 0;
    for(unsigned i=0;i<14;i++){
        if(hz!=rates[i]) continue;
        uint8_t old=adc[ch].reg[1];
        adc[ch].reg[1]=(uint8_t)(((i%7)<<5)|4|(i>=7?16:0));
        start(&adc[ch]);
        if(adc[ch].ok) return 1;
        adc[ch].reg[1]=old;
        start(&adc[ch]);
        return 0;
    }
    return 0;
}

#if MOTO_DEBUG_ENABLE
/* Passive read only. Do not consume the frame builder's freshness flags. */
void Debug_ReadADC(unsigned channel, DebugADC *out)
{
    const Channel *c = &adc[channel];
    uint32_t mask = __get_PRIMASK();
    __disable_irq();
    out->Count = c->count;
    out->Raw_Value = c->value;
    out->Config_OK = c->ok;
    out->Online = c->ok && c->count && (TIM2->CNT - c->us < c->timeout_us);
    __set_PRIMASK(mask);
}
#endif

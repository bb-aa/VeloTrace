/* U30 PE11/PE2 position, U32 PE10/PE15 bridge. SPI4 mode 1. */
#define POS_RATE 0xD4u
#define BR_RATE 0xD4u
#ifndef __ADS1220_H__
#define __ADS1220_H__

#include <stdint.h>

extern uint8_t adc_valid;
int ADS1220_Rate(unsigned ch,unsigned hz);
extern uint32_t adc_time[2];

typedef enum
{
    ADS1220_OK = 0,
    ADS1220_ERR_SPI,
    ADS1220_ERR_TIMEOUT,
    ADS1220_ERR_CONFIG,
} ADS1220_Status_t;

typedef enum
{
    ADS1220_CH_POS = 0,     /* AIN2 single-ended position */
    ADS1220_CH_BRIDGE = 1,  /* AIN0-AIN1 differential bridge */
    ADS1220_CH_NUM
} ADS1220_Channel_t;



ADS1220_Status_t ADS1220_Init(void);

/* Arm EXTI2 (PE2) and start the first conversion. Call once after Init. */
void ADS1220_EnableDrdyIrq(void);

/* Main-loop watchdog: retry init, restart conversion if DRDY silent. */
void ADS1220_Task(void);

/* Latest value; returns 1 if at least one channel has fresh data. */
uint8_t ADS1220_Fetch(int32_t *pos, int32_t *bridge,
                      uint8_t *pos_fresh, uint8_t *bridge_fresh);

uint8_t ADS1220_IsOk(void);
uint32_t ADS1220_GetErrors(void);
uint32_t ADS1220_GetSaturated(void);
uint32_t ADS1220_GetConversions(void);

#endif /* __ADS1220_H__ */

/**
 * app_sched.h - 1 kHz sampling scheduler (TIM6) + ADC DRDY EXTI setup.
 */
#ifndef __APP_SCHED_H
#define __APP_SCHED_H

#ifdef __cplusplus
extern "C" {
#endif

/* Arm ADS1220 DRDY EXTI2 and start the 1 kHz TIM6 tick. */
void APP_SchedInit(void);

#ifdef __cplusplus
}
#endif

#endif /* __APP_SCHED_H */

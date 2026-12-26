#ifndef IMU_HEALTH_H
#define IMU_HEALTH_H
#include <stdint.h>

enum { IMU_NONE, IMU_BAD_ID, IMU_ZERO_RUN, IMU_BUS_FAULT, IMU_STARTUP };
typedef struct {
    uint32_t id_bad, id_spi, id_retries, last_bad_id, zero_peak;
    uint32_t zero_run, read_failures, id_streak, next_probe;
} ImuHealth;

/* The first suspect ID is checked again on subsequent samples, never
 * in a busy loop inside the 1 kHz ISR. */
static inline unsigned imu_probe_result(ImuHealth *h, unsigned bus_error, uint8_t id)
{
    if (!bus_error && id==0x1e) {
        if (h->id_streak) h->id_retries++;
        h->id_streak=0;
        h->next_probe=1000;
        return IMU_NONE;
    }
    if (bus_error) h->id_spi++;
    else { h->id_bad++; h->last_bad_id=id; }
    h->next_probe=1;
    return ++h->id_streak >= 3 ? IMU_BAD_ID : IMU_NONE;
}

static inline unsigned imu_sample_result(ImuHealth *h, unsigned bus_error, unsigned zero)
{
    if (bus_error) {
        h->zero_run=0;
        return ++h->read_failures >= 3 ? IMU_BUS_FAULT : IMU_NONE;
    }
    h->read_failures=0;
    h->zero_run=zero ? h->zero_run+1 : 0;
    if (h->zero_run>h->zero_peak) h->zero_peak=h->zero_run;
    return h->zero_run>=50 ? IMU_ZERO_RUN : IMU_NONE;
}
#endif
